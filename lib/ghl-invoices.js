// Standalone invoice creation against GHL's Invoices API. Reuses ghlRequest for auth/base URL.
// Used for both the deposit invoice (at booking) and the balance-due invoice (at Check Out).
//
// Every function takes the calling client's own decrypted GHL token — no shared/global
// token anymore, since each business now connects their own GHL account.
//
// We deliberately don't use GHL's "Partial Payment"/"Payment Plans" invoice features —
// those are built for splitting one larger invoice and GHL only auto-drafts (doesn't
// auto-send) the remainder, which is more machinery than we need. Instead each charge
// (deposit, then balance) is its own standalone invoice for a fixed amount.
import { ghlRequest } from './ghl.js';

// Sending an invoice requires attributing it to a staff user. There's no configured
// "system" sender, so we use the location's first active user. Cached per location.
const staffUserIdCache = new Map();

async function getDefaultStaffUserId(locationId, token) {
  if (staffUserIdCache.has(locationId)) return staffUserIdCache.get(locationId);

  const result = await ghlRequest('GET', '/users/', { params: { locationId }, token });
  if (!result.ok) {
    throw new Error(`CX users lookup failed: ${result.status} ${JSON.stringify(result.data)}`);
  }
  const user = (result.data.users ?? [])[0];
  if (!user) throw new Error(`No staff users found for location ${locationId}`);

  staffUserIdCache.set(locationId, user.id);
  return user.id;
}

// Creates and sends an invoice for a fixed amount, returning its ID and the hosted
// payment URL. The URL is only available in the send notification body — GHL doesn't
// expose it as a stable field on the invoice record itself (confirmed via their own
// docs: {{invoice.url}} only works in the initial notification) — so we extract it
// from the notification text rather than a clean structured field.
//
// Pass `items` ([{ name, description, amount }]) for a multi-line invoice — a
// family booking bills one line per dog. Without it, the invoice is the
// single line built from description/itemDescription/amount, as before.
export async function createAndSendInvoice({ locationId, contact, description, itemDescription, amount, items, token }) {
  const today = new Date().toISOString().slice(0, 10);

  const contactDetails = {
    id: contact.id,
    name: `${contact.firstName ?? ''} ${contact.lastName ?? ''}`.trim() || 'Customer',
    phoneNo: contact.phone ?? '',
    email: contact.email ?? '',
    additionalEmails: [],
    address: { countryCode: contact.country ?? 'US' },
    customFields: [],
  };

  const locationResult = await ghlRequest('GET', `/locations/${locationId}`, { token });
  const loc = locationResult.data?.location;
  const businessDetails = {
    name: loc?.business?.name ?? loc?.name ?? 'Business',
    phoneNo: loc?.phone ?? '',
    address: {
      addressLine1: loc?.address ?? '',
      city: loc?.city ?? '',
      state: loc?.state ?? '',
      countryCode: loc?.country ?? 'US',
      postalCode: loc?.postalCode ?? '',
    },
  };

  const createResult = await ghlRequest('POST', '/invoices/', {
    body: {
      altId: locationId,
      altType: 'location',
      name: description,
      currency: 'USD',
      issueDate: today,
      // Due upon receipt — without this, GHL falls back to the location's
      // own default payment terms (e.g. Net 14), which reads as "not due yet"
      // to owners even though we want it paid right away.
      dueDate: today,
      contactDetails,
      businessDetails,
      // itemDescription spells out the total/deposit/remainder breakdown so
      // the amount on this invoice doesn't look like a surprise duplicate of
      // the other one — clients were paying the deposit, then disputing the
      // balance invoice as "already paid" since both showed a bare dollar
      // figure with no context tying them together.
      items: (items ?? [{ name: description, description: itemDescription, amount }]).map((item) => ({
        name: item.name,
        description: item.description ?? '',
        qty: 1,
        amount: item.amount,
        currency: 'USD',
        taxes: [],
        taxInclusive: false,
      })),
    },
    token,
  });
  if (!createResult.ok) {
    throw new Error(`CX invoice create failed: ${createResult.status} ${JSON.stringify(createResult.data)}`);
  }
  const invoiceId = createResult.data?.invoice?.id ?? createResult.data?._id ?? createResult.data?.id;

  const userId = await getDefaultStaffUserId(locationId, token);
  const sendResult = await ghlRequest('POST', `/invoices/${invoiceId}/send`, {
    // 'sms_and_email' sends both — owners were only getting the email before,
    // which is easy to miss if they're not actively checking that inbox.
    body: { altId: locationId, altType: 'location', action: 'sms_and_email', liveMode: true, userId },
    token,
  });
  if (!sendResult.ok) {
    throw new Error(`CX invoice send failed: ${sendResult.status} ${JSON.stringify(sendResult.data)}`);
  }

  const notificationBody = sendResult.data?.emailData?.message?.body ?? '';
  const urlMatch = notificationBody.match(/https?:\/\/\S+/);
  const paymentUrl = urlMatch ? urlMatch[0].replace(/[\]\)]+$/, '') : null;

  return { invoiceId, paymentUrl };
}

// Checks live payment status — never cached, since this gates booking creation.
export async function getInvoiceStatus(invoiceId, locationId, token) {
  const result = await ghlRequest('GET', `/invoices/${invoiceId}`, {
    params: { altId: locationId, altType: 'location' },
    token,
  });
  if (!result.ok) {
    throw new Error(`CX invoice status check failed: ${result.status} ${JSON.stringify(result.data)}`);
  }
  const invoice = result.data;
  return {
    status: invoice.status,
    amountDue: invoice.amountDue,
    amountPaid: invoice.amountPaid,
    paid: invoice.status === 'paid' || invoice.amountDue <= 0,
  };
}

// Voids a still-unpaid deposit invoice once its amount has already been
// folded into the balance/remainder invoice instead (see routes/bookings.js's
// sendRemainderInvoice) — otherwise it's left sitting open in GHL forever,
// reading as money still owed on top of the balance that already covers it.
export async function voidInvoice(invoiceId, locationId, token) {
  const result = await ghlRequest('POST', `/invoices/${invoiceId}/void`, {
    body: { altId: locationId, altType: 'location' },
    token,
  });
  if (!result.ok) {
    throw new Error(`CX invoice void failed: ${result.status} ${JSON.stringify(result.data)}`);
  }
}

// Finds the Stripe Customer ID behind a paid invoice's transaction — needed
// to auto-charge the same customer again later for the final balance (see
// routes/bookings.js's ensureStripeCustomerId). Only ever called after
// confirming the invoice is actually paid; returns null if no matching
// transaction or Stripe customer reference is found (e.g. paid a different
// way, or GHL hasn't recorded it yet).
export async function getStripeCustomerIdForInvoice(invoiceId, locationId, token) {
  const result = await ghlRequest('GET', '/payments/transactions', {
    params: { altId: locationId, altType: 'location', limit: 100 },
    token,
  });
  if (!result.ok) return null;
  const transactions = result.data?.data ?? [];
  const tx = transactions.find((t) => t.entityId === invoiceId);
  return tx?.chargeSnapshot?.charges?.data?.[0]?.customer ?? null;
}
