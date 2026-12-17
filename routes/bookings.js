// Booking request + review routes.
// GET /availability, POST /contacts, POST /dogs, POST /, and POST /group are public (no login) —
// used by the client-facing request.html form. GET /, PUT /:id/confirm,
// PUT /:id/deny, PUT /:id/cancel, and PUT /:id/undo-check-out are staff-only, called from the GHL-embedded requests.html queue.

import { Router } from 'express';
import db from '../lib/db.js';
import { asyncHandler } from '../lib/async-handler.js';
import { decrypt } from '../lib/crypto.js';
import { checkPoolAvailability, datesInRange } from '../lib/availability.js';
import { computeStayTotalFromBooking, computeDepositFromBooking, countUnits } from '../lib/quote.js';
import { createAndSendInvoice, getInvoiceStatus, getStripeCustomerIdForInvoice, voidInvoice } from '../lib/ghl-invoices.js';
import { notifyStaff, notifyContactDirect } from '../lib/ghl-notifications.js';
import {
  upsertContact,
  findDogsForContact,
  createDogRecord,
  updateDogFields,
  getDogRecord,
  getContact,
  getVaccineStatus,
  vaccineStatusFromRecord,
  dogSummaryFromRecord,
  buildDogFieldMap,
} from '../lib/ghl-contacts.js';
import { syncBookingToGoogleCalendar, removeBookingFromGoogleCalendar, updateBookingOnGoogleCalendar } from '../lib/google-calendar-sync.js';

const router = Router();

// Bookings store pure calendar dates (UTC midnight, no time-of-day meaning) —
// used to stamp the real check-in/check-out date as "today" in that same
// convention, so it lines up with startDate/endDate for billing purposes.
function todayUTC() {
  const now = new Date();
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
}

// Guards Check In/Check Out against a staff member double/triple-tapping the
// button while the request is still in flight (it calls out to GHL to create
// and send an invoice, which can take a few seconds) — without this, each tap
// read the booking as still CONFIRMED/ACTIVE and independently created its own
// invoice, so a single check-out could send the client two or three identical
// balance invoices. Released in a `finally` even on failure, so a genuine
// error (e.g. GHL down) still leaves the booking retryable afterward.
const bookingActionsInFlight = new Set();

function withBookingLock(bookingId, fn) {
  if (bookingActionsInFlight.has(bookingId)) return null;
  bookingActionsInFlight.add(bookingId);
  return fn().finally(() => bookingActionsInFlight.delete(bookingId));
}

async function getClient(ghlLocationId) {
  return db.client.findUnique({
    where: { ghlLocationId },
    include: {
      services: { include: { capacityPool: true } },
      addOns: true,
      capacityPools: { include: { units: true } },
    },
  });
}

// Every GHL call needs this client's own decrypted token (see lib/crypto.js) —
// there's no shared/global token anymore, each business connects their own account.
function requireGhlToken(client) {
  if (!client.ghlApiTokenEncrypted) {
    const err = new Error('Connect your ConnectXperts (CX) account in Settings first');
    err.statusCode = 400;
    throw err;
  }
  return decrypt(client.ghlApiTokenEncrypted);
}

// Every business's Dog object has different field keys (see lib/ghl-contacts.js) —
// this is required specifically where an unmapped call would silently write to a
// bogus field key or make dog lookup meaninglessly always-empty.
function requireDogMapping(client) {
  if (!client.dogObjectKey || !client.dogNameFieldKey) {
    const err = new Error('Configure your Dog object mapping in Settings first');
    err.statusCode = 400;
    throw err;
  }
  return buildDogFieldMap(client);
}

// Captures the Stripe Customer ID behind the (already paid) deposit invoice,
// so the final balance can be auto-charged at Check Out without the client
// clicking anything — see lib/ghl-invoices.js's getStripeCustomerIdForInvoice.
// Best-effort and idempotent: called at both Check In and Check Out (deposit
// may not be paid yet at Check In), does nothing once already captured, and
// never throws — a business without balanceAutoChargeWebhookUrl configured
// doesn't need this at all, and a failure here shouldn't block check-in/out.
async function ensureStripeCustomerId(booking, locationId, token) {
  if (booking.stripeCustomerId || !booking.ghlInvoiceId) return booking.stripeCustomerId ?? null;
  try {
    const invoiceStatus = await getInvoiceStatus(booking.ghlInvoiceId, locationId, token);
    if (!invoiceStatus.paid) return null;

    const stripeCustomerId = await getStripeCustomerIdForInvoice(booking.ghlInvoiceId, locationId, token);
    if (!stripeCustomerId) return null;

    await db.booking.update({ where: { id: booking.id }, data: { stripeCustomerId } });
    return stripeCustomerId;
  } catch (err) {
    console.warn(`ensureStripeCustomerId failed for booking ${booking.id}: ${err.message}`);
    return null;
  }
}

// Fires one of this business's own GHL Workflows (Inbound Webhook trigger —
// used for both balance auto-charge and booking-denial notifications) with
// a JSON payload. Plain webhook POST, not a GHL REST call — no bearer token
// involved. Returns whether GHL *accepted* the request, not whether whatever
// the workflow does (charge a card, send an email/text) actually succeeded —
// GHL workflows run asynchronously with no synchronous result to report.
async function postToWebhook(webhookUrl, payload) {
  try {
    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    return res.ok;
  } catch (err) {
    console.warn(`Webhook POST to ${webhookUrl} failed: ${err.message}`);
    return false;
  }
}

// Shared by Check In and Check Out — which one calls this depends on the
// client's finalInvoiceTiming setting (see PUT /:id/check-in and
// PUT /:id/check-out). Computes what's left to collect from the booking's own
// locked-in rate/add-ons snapshot, and if there's a balance, creates the
// invoice and attempts auto-charge if configured. Bills from whatever
// start/end the passed-in booking object already carries — at Check In time
// (finalInvoiceTiming 'at_checkin') that's still the originally booked dates,
// since actualEndDate isn't known yet; the Check Out caller stamps
// actualEndDate onto the booking object before calling this, so it bills the
// real stay instead.
async function sendRemainderInvoice({ client, booking, service, locationId, token }) {
  const stayTotal = computeStayTotalFromBooking(booking, service);

  let depositPaid = 0;
  if (booking.ghlInvoiceId) {
    const depositStatus = await getInvoiceStatus(booking.ghlInvoiceId, locationId, token);
    depositPaid = depositStatus.amountPaid ?? 0;
  }

  const remainder = Math.round((stayTotal - depositPaid) * 100) / 100;
  if (remainder <= 0) return { ok: true, remainder, remainderInvoiceId: null, autoChargeAttempted: false };

  const contact = await getContact(booking.ghlOwnerContactId, token);
  if (!contact) return { ok: false, status: 404, error: 'Owner contact not found' };

  const start = booking.actualStartDate ?? booking.startDate;
  const end = booking.actualEndDate ?? booking.endDate;
  const dateRange = `${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)}`;
  const description = `Balance Due — ${SERVICE_LABELS[booking.serviceType] || booking.serviceType} (${dateRange})`;
  // Spells out where this number comes from, so it doesn't read as a repeat
  // of the deposit invoice — see createAndSendInvoice's itemDescription.
  const itemDescription = `Total: $${stayTotal.toFixed(2)}  —  Deposit Paid: -$${depositPaid.toFixed(2)}  —  Total Due Now: $${remainder.toFixed(2)}`;

  // The invoice is still created either way — it's the business's own record
  // of what's owed, and the fallback if auto-charge isn't set up or doesn't
  // have a usable Stripe customer yet.
  const created = await createAndSendInvoice({ locationId, contact, description, itemDescription, amount: remainder, token });
  const remainderInvoiceId = created.invoiceId;

  // The deposit invoice never got paid, so its full amount is already folded
  // into the balance invoice above — void it instead of leaving it sitting
  // open in GHL, which would otherwise look like it's still owed on top of
  // the balance that already covers it. Best-effort: a failure here shouldn't
  // block the balance invoice that already went out.
  if (booking.ghlInvoiceId && depositPaid === 0) {
    try {
      await voidInvoice(booking.ghlInvoiceId, locationId, token);
    } catch (err) {
      console.warn(`Failed to void stale deposit invoice ${booking.ghlInvoiceId}: ${err.message}`);
    }
  }

  let autoChargeAttempted = false;
  if (client.balanceAutoChargeWebhookUrl) {
    const stripeCustomerId = await ensureStripeCustomerId(booking, locationId, token);
    if (stripeCustomerId) {
      autoChargeAttempted = await postToWebhook(client.balanceAutoChargeWebhookUrl, {
        stripeCustomerId,
        // Stripe's API wants an integer amount in cents, not dollars.
        amountCents: Math.round(remainder * 100),
        description,
      });
    }
  }

  return { ok: true, remainder, remainderInvoiceId, autoChargeAttempted };
}

// ---- Family bookings (BookingGroup) ----
// Dogs requested together share one deposit invoice and one balance invoice,
// both stored on the group. Every action that can send or void one of those
// locks the whole family, not just one dog — otherwise checking out the last
// two dogs at the same moment could each see the other still ACTIVE (no
// balance sent at all) or each see the other done (two balance invoices).
function lockKeyFor(booking) {
  return booking.groupId ? `group:${booking.groupId}` : booking.id;
}

async function dogNameFor(booking, dogFieldMap, token) {
  if (!dogFieldMap.objectKey) return 'Dog';
  const record = await getDogRecord(booking.ghlDogObjectId, dogFieldMap.objectKey, token).catch(() => null);
  return (record && dogSummaryFromRecord(record, dogFieldMap).name) || 'Dog';
}

function roundCents(value) {
  return Math.round(value * 100) / 100;
}

function bookedDateRange(booking) {
  return `${booking.startDate.toISOString().slice(0, 10)} to ${booking.endDate.toISOString().slice(0, 10)}`;
}

// Sends the family's one combined deposit invoice the first time any dog in
// the group is confirmed, with a line per dog still awaiting review. Every
// dog on it gets depositAmount stamped (0 when its service takes no deposit),
// which is also how later confirms know the deposit was already handled and
// must not send another one.
async function sendGroupDepositIfNeeded({ client, groupId, locationId, token }) {
  const group = await db.bookingGroup.findUnique({ where: { id: groupId }, include: { bookings: true } });
  if (group.bookings.some((b) => b.depositAmount !== null)) return { ok: true, sent: false };

  const dogFieldMap = buildDogFieldMap(client);
  const included = group.bookings.filter((b) => b.status === 'REQUESTED');
  const lines = [];
  for (const booking of included) {
    const service = client.services.find((s) => s.serviceType === booking.serviceType);
    if (!service) return { ok: false, status: 400, error: `${booking.serviceType} is no longer configured for this client` };
    const stayTotal = computeStayTotalFromBooking(booking, service);
    const deposit = computeDepositFromBooking(booking, service);
    lines.push({ booking, stayTotal, deposit });
  }

  const totalDeposit = roundCents(lines.reduce((sum, line) => sum + line.deposit, 0));
  let ghlInvoiceId = null;
  if (totalDeposit > 0) {
    const contact = await getContact(group.ghlOwnerContactId, token);
    if (!contact) return { ok: false, status: 404, error: 'Owner contact not found' };

    const items = [];
    for (const line of lines.filter((l) => l.deposit > 0)) {
      const dogName = await dogNameFor(line.booking, dogFieldMap, token);
      const estimatedRemainder = roundCents(line.stayTotal - line.deposit);
      items.push({
        name: `${dogName} — Deposit — ${SERVICE_LABELS[line.booking.serviceType] || line.booking.serviceType} (${bookedDateRange(line.booking)})`,
        // Same breakdown as the single-dog deposit (see PUT /:id/confirm).
        description: `Total Due: $${line.stayTotal.toFixed(2)}  —  Deposit Due Now: $${line.deposit.toFixed(2)}  —  Estimated Remainder Due at Pick-Up: $${estimatedRemainder.toFixed(2)}`,
        amount: line.deposit,
      });
    }
    const created = await createAndSendInvoice({
      locationId,
      contact,
      description: `Deposit — Family Booking (${items.length} dogs)`,
      items,
      token,
    });
    ghlInvoiceId = created.invoiceId;
  }

  await db.$transaction([
    db.bookingGroup.update({ where: { id: group.id }, data: { ghlInvoiceId } }),
    ...lines.map((line) => db.booking.update({ where: { id: line.booking.id }, data: { depositAmount: line.deposit } })),
  ]);
  return { ok: true, sent: totalDeposit > 0, totalDeposit, invoiceId: ghlInvoiceId };
}

// Which statuses still have to move before the family's balance can go out,
// and which dogs get billed on it — depends on whether this business bills
// at Check In or at Check Out (see Client.finalInvoiceTiming). REQUESTED
// counts as outstanding: a dog confirmed after the balance went out would
// otherwise never be billed.
const GROUP_OUTSTANDING_STATUSES = {
  at_checkout: ['REQUESTED', 'CONFIRMED', 'ACTIVE'],
  at_checkin: ['REQUESTED', 'CONFIRMED'],
};
const GROUP_BILLED_STATUSES = {
  at_checkout: ['COMPLETED'],
  at_checkin: ['ACTIVE', 'COMPLETED'],
};

// The family's one balance invoice, with a line per dog — sent once the last
// dog is done (checked out, or checked in under 'at_checkin'), never before
// and never twice. `current` is the dog mid-transition, with its new status
// (and actual dates) already applied but not yet saved, or null.
// Same deposit handling as sendRemainderInvoice: an unpaid deposit is voided
// since its amount is folded into this invoice instead.
async function sendGroupRemainderIfReady({ client, groupId, current, locationId, token }) {
  const group = await db.bookingGroup.findUnique({ where: { id: groupId }, include: { bookings: true } });
  if (group.ghlRemainderInvoiceId) return { ok: true, sent: false, alreadySent: true };

  const timing = client.finalInvoiceTiming === 'at_checkin' ? 'at_checkin' : 'at_checkout';
  const members = group.bookings.map((b) => (current && b.id === current.id ? { ...b, ...current } : b));
  if (members.some((b) => GROUP_OUTSTANDING_STATUSES[timing].includes(b.status))) {
    return { ok: true, sent: false, pending: true };
  }
  const billed = members.filter((b) => GROUP_BILLED_STATUSES[timing].includes(b.status));
  if (!billed.length) return { ok: true, sent: false };

  const dogFieldMap = buildDogFieldMap(client);
  const lines = [];
  for (const booking of billed) {
    const service = client.services.find((s) => s.serviceType === booking.serviceType);
    if (!service) return { ok: false, status: 400, error: `${booking.serviceType} is no longer configured for this client` };
    lines.push({ booking, stayTotal: computeStayTotalFromBooking(booking, service), credit: 0 });
  }

  let depositPaid = 0;
  if (group.ghlInvoiceId) {
    const depositStatus = await getInvoiceStatus(group.ghlInvoiceId, locationId, token);
    depositPaid = depositStatus.amountPaid ?? 0;
  }

  // Only the deposit lines of the dogs billed here are credited. Anything
  // paid toward a dog that was later cancelled or denied stays with staff's
  // decision on that cancellation (refund, forfeit, credit) instead of being
  // silently applied here as well.
  const billedDeposits = roundCents(lines.reduce((sum, l) => sum + (l.booking.depositAmount ?? 0), 0));
  const credit = roundCents(Math.min(depositPaid, billedDeposits));
  // Each dog's line gets its own share of the credit so the invoice reads
  // per dog. Two passes: proportional shares first (capped so no line goes
  // negative, e.g. an early pickup under a flat deposit), then any cents left
  // from rounding or capping go to whichever lines still have a balance.
  let creditLeft = credit;
  for (const line of lines) {
    const share = billedDeposits ? roundCents(credit * (line.booking.depositAmount ?? 0) / billedDeposits) : 0;
    line.credit = roundCents(Math.min(share, line.stayTotal, creditLeft));
    creditLeft = roundCents(creditLeft - line.credit);
  }
  for (const line of lines) {
    if (creditLeft <= 0) break;
    const extra = roundCents(Math.min(creditLeft, line.stayTotal - line.credit));
    line.credit = roundCents(line.credit + extra);
    creditLeft = roundCents(creditLeft - extra);
  }

  const remainder = roundCents(lines.reduce((sum, l) => sum + l.stayTotal - l.credit, 0));
  if (remainder <= 0) return { ok: true, sent: false, remainder, remainderInvoiceId: null, autoChargeAttempted: false };

  const contact = await getContact(group.ghlOwnerContactId, token);
  if (!contact) return { ok: false, status: 404, error: 'Owner contact not found' };

  const items = [];
  for (const line of lines) {
    const due = roundCents(line.stayTotal - line.credit);
    if (due <= 0) continue;
    const start = line.booking.actualStartDate ?? line.booking.startDate;
    const end = line.booking.actualEndDate ?? line.booking.endDate;
    const dogName = await dogNameFor(line.booking, dogFieldMap, token);
    items.push({
      name: `${dogName} — Balance Due — ${SERVICE_LABELS[line.booking.serviceType] || line.booking.serviceType} (${start.toISOString().slice(0, 10)} to ${end.toISOString().slice(0, 10)})`,
      description: `Total: $${line.stayTotal.toFixed(2)}  —  Deposit Paid: -$${line.credit.toFixed(2)}  —  Total Due Now: $${due.toFixed(2)}`,
      amount: due,
    });
  }
  const description = `Balance Due — Family Booking (${lines.length} dogs)`;
  const created = await createAndSendInvoice({ locationId, contact, description, items, token });
  const remainderInvoiceId = created.invoiceId;
  await db.bookingGroup.update({ where: { id: group.id }, data: { ghlRemainderInvoiceId: remainderInvoiceId } });

  if (group.ghlInvoiceId && depositPaid === 0) {
    try {
      await voidInvoice(group.ghlInvoiceId, locationId, token);
    } catch (err) {
      console.warn(`Failed to void stale group deposit invoice ${group.ghlInvoiceId}: ${err.message}`);
    }
  }

  let autoChargeAttempted = false;
  if (client.balanceAutoChargeWebhookUrl) {
    const chargeBooking = current ?? billed[0];
    const stripeCustomerId = await ensureStripeCustomerId({
      id: chargeBooking.id,
      ghlInvoiceId: group.ghlInvoiceId,
      stripeCustomerId: billed.find((b) => b.stripeCustomerId)?.stripeCustomerId ?? null,
    }, locationId, token);
    if (stripeCustomerId) {
      autoChargeAttempted = await postToWebhook(client.balanceAutoChargeWebhookUrl, {
        stripeCustomerId,
        amountCents: Math.round(remainder * 100),
        description,
      });
    }
  }

  return { ok: true, sent: true, remainder, remainderInvoiceId, autoChargeAttempted, dogCount: lines.length };
}

// Shared dog/owner/vaccine/unit enrichment — used by both the staff queue and
// the calendar view, which need the same live-resolved GHL + unit info per booking.
// Degrades gracefully (dog: null) if the mapping isn't configured yet, rather than
// failing the whole dashboard — staff should still see requests either way.
async function enrichBooking(booking, dogFieldMap, locationId, token) {
  // A family booking's deposit lives on its group, not on the booking itself.
  const group = booking.groupId ? await db.bookingGroup.findUnique({ where: { id: booking.groupId } }) : null;
  const depositInvoiceId = booking.ghlInvoiceId ?? group?.ghlInvoiceId ?? null;
  const [dogRecord, contact, unit, depositStatus] = await Promise.all([
    dogFieldMap.objectKey ? getDogRecord(booking.ghlDogObjectId, dogFieldMap.objectKey, token) : null,
    getContact(booking.ghlOwnerContactId, token),
    booking.unitId ? db.unit.findUnique({ where: { id: booking.unitId } }) : null,
    // null here means "no deposit was required for this booking", not "unknown" —
    // ghlInvoiceId only ever gets set at Confirm time when a deposit applies.
    depositInvoiceId ? getInvoiceStatus(depositInvoiceId, locationId, token).catch(() => null) : null,
  ]);
  return {
    ...booking,
    addOnsSelected: JSON.parse(booking.addOnsSelected),
    dog: dogRecord ? dogSummaryFromRecord(dogRecord, dogFieldMap) : null,
    owner: contact ? { name: `${contact.firstName ?? ''} ${contact.lastName ?? ''}`.trim(), phone: contact.phone, email: contact.email } : null,
    vaccine: dogRecord ? vaccineStatusFromRecord(dogRecord, dogFieldMap.vaccineKeys) : { tracked: false, current: false, missing: false, expirationDate: null },
    unit: unit ? { id: unit.id, name: unit.name } : null,
    deposit: depositInvoiceId ? { required: true, paid: depositStatus?.paid ?? null } : { required: false, paid: null },
  };
}

const SERVICE_LABELS = { BOARDING: 'Boarding', DAY_CARE: 'Day Care', DAY_TRAINING: 'Board and Train' };

// Used to build a tap-to-open link in the staff notification text.
const APP_BASE_URL = process.env.APP_BASE_URL || `http://localhost:${process.env.PORT || 3000}`;

// Best-effort — a failed notification never fails or delays the booking itself.
async function notifyBookingRequest({ client, booking, dogFieldMap, vaccineCheck, locationId, token }) {
  const dogRecord = dogFieldMap.objectKey
    ? await getDogRecord(booking.ghlDogObjectId, dogFieldMap.objectKey, token).catch(() => null)
    : null;
  const dogName = dogRecord ? dogSummaryFromRecord(dogRecord, dogFieldMap).name : 'a dog';
  const dateRange = `${booking.startDate.toISOString().slice(0, 10)} to ${booking.endDate.toISOString().slice(0, 10)}`;
  const vaccineDetails = vaccineCheck?.details;
  const vaccineFlag = vaccineDetails?.tracked && (vaccineDetails.missing || !vaccineDetails.current)
    ? ' ⚠️ Vaccine records needed.'
    : '';
  const message = `New booking request: ${SERVICE_LABELS[booking.serviceType] || booking.serviceType} for ${dogName}, ${dateRange}.${vaccineFlag} Review: ${APP_BASE_URL}/requests.html?location_id=${locationId}`;

  await notifyStaff({
    locationId,
    staffName: client.staffNotifyName || 'Staff',
    staffPhone: client.staffNotifyPhone,
    message,
    token,
  });
}

// Best-effort — a failed notification never fails or delays the deny action
// itself. If this business has set up their own GHL Workflow for it (Inbound
// Webhook -> Find Contact -> Send Email + Send SMS), that's used instead of
// the plain single-channel SMS fallback, since a business can track delivery
// there and isn't limited to one channel that might silently not reach someone.
async function notifyClientOfDenial({ client, booking, locationId, token }) {
  const dogFieldMap = buildDogFieldMap(client);
  const dogRecord = dogFieldMap.objectKey
    ? await getDogRecord(booking.ghlDogObjectId, dogFieldMap.objectKey, token).catch(() => null)
    : null;
  const dogName = dogRecord ? dogSummaryFromRecord(dogRecord, dogFieldMap).name : 'your dog';
  const dateRange = `${booking.startDate.toISOString().slice(0, 10)} to ${booking.endDate.toISOString().slice(0, 10)}`;

  if (client.denialNotificationWebhookUrl) {
    await postToWebhook(client.denialNotificationWebhookUrl, {
      contactId: booking.ghlOwnerContactId,
      dogName,
      serviceType: SERVICE_LABELS[booking.serviceType] || booking.serviceType,
      dateRange,
      denialReason: booking.denialReason || '',
    });
    return;
  }

  const reasonText = booking.denialReason ? ` Reason: ${booking.denialReason}` : '';
  const message = `Your booking request for ${dogName} (${SERVICE_LABELS[booking.serviceType] || booking.serviceType}, ${dateRange}) could not be accepted.${reasonText}`;
  await notifyContactDirect({ contactId: booking.ghlOwnerContactId, message, token });
}

// Shared validation for both invoice creation and booking creation — availability
// can change between the two steps, so both need to check it independently.
async function validateBookingRequest({ client, serviceType, startDate, endDate, addOnsSelected }) {
  const service = client.services.find((s) => s.serviceType === serviceType);
  if (!service) {
    const err = new Error(`${serviceType} is not enabled for this client`);
    err.statusCode = 400;
    throw err;
  }

  const availability = await checkPoolAvailability({
    capacityPoolId: service.capacityPoolId,
    startDate,
    endDate,
  });
  if (!availability.available) {
    const err = new Error(`No availability on ${availability.blockedDate}`);
    err.statusCode = 409;
    throw err;
  }

  // The cap is per day of the stay, not a flat total — a 5-night stay wanting
  // one dock-diving session per night is 5 total, not 1.
  const stayUnits = countUnits(startDate, endDate, service.billingUnit);
  const maxAddOnsTotal = client.maxAddOnsPerDay * stayUnits;
  const requestedAddOns = Array.isArray(addOnsSelected) ? addOnsSelected : [];
  const totalQty = requestedAddOns.reduce((sum, a) => sum + (parseInt(a.qty) || 0), 0);
  // Each add-on can be picked at most once per day, so a 5-night stay allows
  // up to 5 of any one add-on (summed per id in case it's listed twice).
  const qtyByAddOn = new Map();
  requestedAddOns.forEach((a) => qtyByAddOn.set(a.addOnId, (qtyByAddOn.get(a.addOnId) || 0) + (parseInt(a.qty) || 0)));
  const unitWord = service.billingUnit === 'NIGHT' ? 'night' : 'day';
  for (const [addOnId, qty] of qtyByAddOn) {
    if (qty > stayUnits) {
      const addOnName = client.addOns?.find((a) => a.id === addOnId)?.name || 'An add-on';
      const err = new Error(`${addOnName} can be chosen at most once per ${unitWord} (${stayUnits} for this ${stayUnits}-${unitWord} stay)`);
      err.statusCode = 400;
      throw err;
    }
  }
  if (totalQty > maxAddOnsTotal) {
    const err = new Error(`Add-ons selected (${totalQty}) exceed the max of ${client.maxAddOnsPerDay} per day (${maxAddOnsTotal} total for this ${stayUnits}-${service.billingUnit === 'NIGHT' ? 'night' : 'day'} stay)`);
    err.statusCode = 400;
    throw err;
  }

  return { service, requestedAddOns };
}

// GET /api/bookings/availability?location_id=&serviceType=&startDate=&endDate=
// Pure DB query — no GHL call, no token needed.
router.get('/availability', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  const { serviceType, startDate, endDate } = req.query;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  if (!serviceType || !startDate || !endDate) {
    return res.status(400).json({ error: 'serviceType, startDate, and endDate required' });
  }

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const service = client.services.find((s) => s.serviceType === serviceType);
  if (!service) return res.status(400).json({ error: `${serviceType} is not enabled for this client` });

  const result = await checkPoolAvailability({
    capacityPoolId: service.capacityPoolId,
    startDate,
    endDate,
  });

  res.json(result);
}));

// POST /api/bookings/contacts?location_id=
// Finds-or-creates the owner contact, and returns any dogs already on file for them.
router.post('/contacts', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const { email, phone, firstName, lastName } = req.body;
  if (!email && !phone) return res.status(400).json({ error: 'email or phone required' });

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = requireDogMapping(client);

  const contact = await upsertContact({ locationId, email, phone, firstName, lastName, token });
  const dogRecords = await findDogsForContact({ locationId, contactId: contact.id, dogFieldMap, token });
  // Vaccine status is included so the booking form can gate a dog whose
  // records are missing/expired behind the client's vaccine-update form
  // (see Client.vaccineUpdateFormUrl) before letting the booking proceed.
  const dogs = dogRecords.map((r) => ({
    ...dogSummaryFromRecord(r, dogFieldMap),
    vaccine: vaccineStatusFromRecord(r, dogFieldMap.vaccineKeys),
  }));

  res.json({ contact, dogs });
}));

// POST /api/bookings/dogs?location_id=
// Creates a new dog record for an owner who has none on file yet.
router.post('/dogs', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const { ownerContactId, name, breed, notes } = req.body;
  if (!ownerContactId || !name) return res.status(400).json({ error: 'ownerContactId and name required' });

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = requireDogMapping(client);

  const dog = await createDogRecord({ locationId, ownerContactId, name, breed, notes, dogFieldMap, token });
  res.status(201).json({ dog });
}));

// PUT /api/bookings/dogs/:id/vaccines?location_id=
// Updates only this one dog's configured vaccine-expiration fields, directly
// by record ID — bypasses GHL's own "Update Associated Record for Contact"
// workflow action, which has no way to target a single record among several
// tied to the same contact (confirmed live: it silently overwrites every dog
// under that contact instead of just the one being renewed).
router.put('/dogs/:id/vaccines', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const { vaccineDates } = req.body;
  if (!vaccineDates || typeof vaccineDates !== 'object') {
    return res.status(400).json({ error: 'vaccineDates required' });
  }

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = requireDogMapping(client);

  // Only ever write to fields this business actually configured as vaccine
  // fields — never let an arbitrary key through to a real GHL property write.
  const allowedKeys = new Set(dogFieldMap.vaccineKeys);
  for (const key of Object.keys(vaccineDates)) {
    if (!allowedKeys.has(key)) {
      return res.status(400).json({ error: `${key} is not a configured vaccine field` });
    }
  }

  const dog = await updateDogFields({
    dogObjectId: req.params.id,
    objectKey: dogFieldMap.objectKey,
    locationId,
    fields: vaccineDates,
    token,
  });

  res.json({ dog });
}));

// PUT /api/bookings/dogs/:id/care-info?location_id=
// Updates a dog's feeding/medications/behavioral notes directly by record ID
// — same reasoning as /vaccines above: this business's GHL Workflow can't
// safely target a single dog among several on the same contact, so this
// bypasses it entirely rather than risk overwriting every dog on file.
// Optional at booking time — unlike vaccines, there's no compliance reason to
// require it, just a chance to keep it current if something's changed.
router.put('/dogs/:id/care-info', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const { feeding, meds, behavioral } = req.body;

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = requireDogMapping(client);

  const fields = {};
  if (feeding !== undefined && dogFieldMap.feedingKey) fields[dogFieldMap.feedingKey] = feeding;
  if (meds !== undefined && dogFieldMap.medsKey) fields[dogFieldMap.medsKey] = meds;
  if (behavioral !== undefined && dogFieldMap.behavioralKey) fields[dogFieldMap.behavioralKey] = behavioral;

  if (Object.keys(fields).length === 0) {
    return res.status(400).json({ error: 'Nothing to update — no care info fields are mapped for this business' });
  }

  const dog = await updateDogFields({
    dogObjectId: req.params.id,
    objectKey: dogFieldMap.objectKey,
    locationId,
    fields,
    token,
  });

  res.json({ dog });
}));

// Checks one booking request and builds the row to save — shared by POST /
// and POST /group so a family booking goes through exactly the same checks
// as a single one. Throws with statusCode 400/409 on a bad request.
async function prepareBookingRequest({ client, body, dogFieldMap, token }) {
  const {
    serviceType,
    startDate,
    endDate,
    dropOffTime,
    pickUpTime,
    addOnsSelected,
    ghlDogObjectId,
    ghlOwnerContactId,
  } = body ?? {};

  if (!serviceType || !startDate || !endDate || !dropOffTime || !pickUpTime || !ghlDogObjectId || !ghlOwnerContactId) {
    const err = new Error('serviceType, startDate, endDate, dropOffTime, pickUpTime, ghlDogObjectId, and ghlOwnerContactId required');
    err.statusCode = 400;
    throw err;
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(dropOffTime) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(pickUpTime)) {
    const err = new Error('dropOffTime and pickUpTime must be in HH:MM 24-hour format');
    err.statusCode = 400;
    throw err;
  }

  const { service, requestedAddOns } = await validateBookingRequest({ client, serviceType, startDate, endDate, addOnsSelected });

  const snapshotAddOns = requestedAddOns.map((requested) => {
    const addOn = client.addOns.find((a) => a.id === requested.addOnId);
    if (!addOn) throw new Error(`Unknown add-on: ${requested.addOnId}`);
    return { addOnId: addOn.id, name: addOn.name, price: addOn.price, qty: parseInt(requested.qty) || 1 };
  });

  let vaccineCheck;
  try {
    const status = await getVaccineStatus(ghlDogObjectId, dogFieldMap, token);
    vaccineCheck = { checked: true, timestamp: new Date().toISOString(), details: status };
  } catch {
    vaccineCheck = { checked: false, timestamp: new Date().toISOString(), details: null };
  }

  const data = {
    clientId: client.id,
    ghlDogObjectId,
    ghlOwnerContactId,
    serviceType,
    startDate: new Date(startDate),
    endDate: new Date(endDate),
    dropOffTime,
    pickUpTime,
    addOnsSelected: JSON.stringify(snapshotAddOns),
    status: 'REQUESTED',
    lockedRate: service.baseRate,
    vaccineCheckBooking: JSON.stringify(vaccineCheck),
  };
  return { data, vaccineCheck };
}

// POST /api/bookings?location_id=
// Creates a booking request. Capacity is a hard gate; vaccine status is
// informational only and never blocks submission. No payment is collected at
// this point — the deposit invoice is only created once staff confirm the
// booking (see PUT /:id/confirm), so a denied request was never charged
// anything to begin with.
router.post('/', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = buildDogFieldMap(client);

  const { data, vaccineCheck } = await prepareBookingRequest({ client, body: req.body, dogFieldMap, token });
  const booking = await db.booking.create({ data });

  res.status(201).json({ booking });

  // Fire-and-forget — staff should get the booking response fast regardless of SMS delivery.
  if (client.staffNotifyPhone) {
    notifyBookingRequest({ client, booking, dogFieldMap, vaccineCheck, locationId, token }).catch((err) => {
      console.warn(`Staff notification failed: ${err.message}`);
    });
  }
}));

// POST /api/bookings/group?location_id=
// Body: { bookings: [ ...same fields as POST / , one per dog ] }
// A household booking several dogs at once. All-or-nothing: every dog is
// checked first, then the group and every booking are created in one
// transaction, so a problem with one dog never leaves the others half-booked.
// The family then gets one combined deposit invoice and one combined balance
// invoice instead of one of each per dog (see sendGroupDepositIfNeeded and
// sendGroupRemainderIfReady).
const MAX_DOGS_PER_GROUP = 10;

router.post('/group', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const entries = req.body?.bookings;
  if (!Array.isArray(entries) || entries.length < 2) {
    return res.status(400).json({ error: 'bookings must be an array of at least 2 dogs — use POST /api/bookings for one' });
  }
  if (entries.length > MAX_DOGS_PER_GROUP) {
    return res.status(400).json({ error: `A family booking can include at most ${MAX_DOGS_PER_GROUP} dogs` });
  }
  // One family, one owner — the combined invoices go to a single contact.
  const ownerContactId = entries[0]?.ghlOwnerContactId;
  if (entries.some((entry) => entry?.ghlOwnerContactId !== ownerContactId)) {
    return res.status(400).json({ error: 'Every dog in a family booking must have the same ghlOwnerContactId' });
  }
  const dogIds = entries.map((entry) => entry?.ghlDogObjectId);
  if (new Set(dogIds).size !== dogIds.length) {
    return res.status(400).json({ error: 'The same dog is listed more than once' });
  }

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = buildDogFieldMap(client);

  const prepared = [];
  for (const [index, entry] of entries.entries()) {
    try {
      prepared.push(await prepareBookingRequest({ client, body: entry, dogFieldMap, token }));
    } catch (err) {
      // index lets the form say which dog was the problem.
      return res.status(err.statusCode || 500).json({ error: err.message, index });
    }
  }

  const { group, bookings } = await db.$transaction(async (tx) => {
    const createdGroup = await tx.bookingGroup.create({
      data: { clientId: client.id, ghlOwnerContactId: ownerContactId },
    });
    const createdBookings = [];
    for (const { data } of prepared) {
      createdBookings.push(await tx.booking.create({ data: { ...data, groupId: createdGroup.id } }));
    }
    return { group: createdGroup, bookings: createdBookings };
  });

  res.status(201).json({ group, bookings });

  if (client.staffNotifyPhone) {
    bookings.forEach((booking, index) => {
      notifyBookingRequest({ client, booking, dogFieldMap, vaccineCheck: prepared[index].vaccineCheck, locationId, token }).catch((err) => {
        console.warn(`Staff notification failed: ${err.message}`);
      });
    });
  }
}));

// GET /api/bookings?location_id=&status=REQUESTED
// Staff queue — enriches each booking with live dog/owner info and a vaccine flag.
router.get('/', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = buildDogFieldMap(client);

  const status = req.query.status || 'REQUESTED';
  // Requests are sorted oldest-first (not by stay date) so that when two
  // people want the same dates, staff naturally see who asked first and can
  // give them first chance if the other gets denied. Confirmed/Active stay
  // sorted by stay date, which is what matters for check-in/out planning.
  // Cancelled is a log, so newest first and capped — it only ever grows, and
  // each row costs live GHL lookups to enrich. Ones cancelled before the log
  // existed have no cancelledAt, so they sort last. Completed is only shown
  // so a recent check-out can be undone, so it's the 20 most recent pickups.
  const orderBy = status === 'REQUESTED'
    ? { createdAt: 'asc' }
    : status === 'CANCELLED'
      ? [{ cancelledAt: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }]
      : status === 'COMPLETED'
        ? [{ actualEndDate: { sort: 'desc', nulls: 'last' } }, { updatedAt: 'desc' }]
        : { startDate: 'asc' };
  const take = status === 'CANCELLED' ? 50 : status === 'COMPLETED' ? 20 : undefined;
  const bookings = await db.booking.findMany({
    where: { clientId: client.id, status },
    orderBy,
    take,
  });

  const enriched = await Promise.all(bookings.map((b) => enrichBooking(b, dogFieldMap, locationId, token)));

  res.json({ bookings: enriched });
}));

// GET /api/bookings/calendar?location_id=&start=&end=
// Confirmed/Active/Completed bookings overlapping [start, end], enriched, plus the full
// pool -> unit structure so the frontend can render every unit as a row —
// including empty ones — not just occupied ones. Also returns still-pending
// REQUESTED bookings for the same range (they have no unit yet, so the
// frontend renders them in a separate "Pending Requests" row per pool
// instead) — staff asked for these to be visible on the calendar itself so
// none get missed, sorted oldest-first so competing requests for the same
// dates are handled in the order they came in.
router.get('/calendar', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  const { start, end } = req.query;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  if (!start || !end) return res.status(400).json({ error: 'start and end required' });

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = buildDogFieldMap(client);

  const [bookings, pendingRequests] = await Promise.all([
    db.booking.findMany({
      where: {
        clientId: client.id,
        unitId: { not: null },
        OR: [
          {
            status: { in: ['CONFIRMED', 'ACTIVE'] },
            startDate: { lte: new Date(end) },
            endDate: { gte: new Date(start) },
          },
          // Completed stays are drawn on their real check-in/out dates, which
          // can fall outside the booked range (late pick-up), so match either.
          {
            status: 'COMPLETED',
            OR: [
              { startDate: { lte: new Date(end) }, endDate: { gte: new Date(start) } },
              { actualStartDate: { lte: new Date(end) }, actualEndDate: { gte: new Date(start) } },
            ],
          },
        ],
      },
      orderBy: { startDate: 'asc' },
    }),
    db.booking.findMany({
      where: {
        clientId: client.id,
        status: 'REQUESTED',
        startDate: { lte: new Date(end) },
        endDate: { gte: new Date(start) },
      },
      orderBy: { createdAt: 'asc' },
    }),
  ]);

  const enriched = await Promise.all(bookings.map((b) => enrichBooking(b, dogFieldMap, locationId, token)));
  const enrichedPending = await Promise.all(pendingRequests.map(async (b) => ({
    ...(await enrichBooking(b, dogFieldMap, locationId, token)),
    capacityPoolId: client.services.find((s) => s.serviceType === b.serviceType)?.capacityPoolId ?? null,
  })));

  res.json({
    bookings: enriched,
    pendingRequests: enrichedPending,
    pools: client.capacityPools.map((p) => ({
      id: p.id,
      name: p.name,
      units: p.units.map((u) => ({ id: u.id, name: u.name, maxDogs: u.maxDogs, imageUrl: u.imageUrl })),
    })),
  });
}));

// GET /api/bookings/:id?location_id=
// Single booking, fully enriched — used by the printable kennel card
// (kennel-card.html) so staff can post a dog's notes/feeding/meds/behavioral
// info right on their kennel/crate, same idea as Gingr's printable cards.
router.get('/:id', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });

  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = buildDogFieldMap(client);

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });

  const enriched = await enrichBooking(booking, dogFieldMap, locationId, token);
  res.json({ booking: enriched });
}));

// Whether `booking` can go in `unit` for its dates. A unit normally holds
// one dog; one set to hold more (Unit.maxDogs) is only ever shared between
// dogs of the same household, never with strangers. Counted per day, so two
// stays that each overlap this one but never each other don't fill it up.
// Returns null if it fits, otherwise the reason to show staff.
async function checkUnitFits({ unit, booking }) {
  const conflict = await findUnitConflict({ unit, booking, startDate: booking.startDate, endDate: booking.endDate });
  if (!conflict) return null;
  if (conflict.kind === 'full') return `${unit.name} is full on ${conflict.day} — it holds ${conflict.maxDogs} dogs`;
  return (unit.maxDogs ?? 1) <= 1
    ? `${unit.name} is already booked for overlapping dates`
    : `${unit.name} is already booked by another household for overlapping dates — only dogs from the same family can share it`;
}

// The rule behind checkUnitFits, for any dates (Edit checks the new dates
// before saving them). Returns null, or { kind: 'taken', other } when another
// household's dog (or any dog, in a one-dog unit) is in the way, or
// { kind: 'full', day, maxDogs, other } when same-family dogs fill it.
async function findUnitConflict({ unit, booking, startDate, endDate }) {
  const overlapping = await db.booking.findMany({
    where: {
      unitId: unit.id,
      status: { in: ['CONFIRMED', 'ACTIVE'] },
      startDate: { lte: endDate },
      endDate: { gte: startDate },
      id: { not: booking.id },
    },
    orderBy: { startDate: 'asc' },
  });
  if (!overlapping.length) return null;

  const maxDogs = unit.maxDogs ?? 1;
  if (maxDogs <= 1) return { kind: 'taken', other: overlapping[0] };

  const stranger = overlapping.find((other) => !(other.ghlOwnerContactId === booking.ghlOwnerContactId
    || (booking.groupId && other.groupId === booking.groupId)));
  if (stranger) return { kind: 'taken', other: stranger };

  for (const day of datesInRange(startDate, endDate)) {
    const sharing = overlapping.filter((other) => other.startDate <= day && other.endDate >= day);
    if (sharing.length + 1 > maxDogs) {
      return { kind: 'full', day: day.toISOString().slice(0, 10), maxDogs, other: sharing[0] };
    }
  }
  return null;
}

// PUT /api/bookings/:id/confirm
// Staff picks a specific unit from the service's capacity pool — no auto-assignment.
// A unit is a hard, single-occupancy resource, so overlapping-date double-booking
// onto the same unit is rejected outright (unlike pool-wide capacity, which is a count).
// If this service has a deposit configured, the deposit invoice is created and
// sent here — not at request time — so a request that gets denied (no
// availability, wrong breed, etc.) was never charged anything to begin with.
router.put('/:id/confirm', asyncHandler(async (req, res) => {
  const { unitId } = req.body;
  if (!unitId) return res.status(400).json({ error: 'unitId required' });

  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status !== 'REQUESTED') {
    return res.status(400).json({ error: `Cannot confirm a booking with status ${booking.status}` });
  }

  const service = client.services.find((s) => s.serviceType === booking.serviceType);
  const unit = await db.unit.findUnique({ where: { id: unitId } });
  const allowedPoolIds = service
    ? [service.capacityPoolId, service.capacityPool.fallbackPoolId].filter(Boolean)
    : [];
  if (!unit || !service || !allowedPoolIds.includes(unit.capacityPoolId)) {
    return res.status(400).json({ error: "That unit isn't part of this booking's capacity pool" });
  }

  const unitProblem = await checkUnitFits({ unit, booking });
  if (unitProblem) return res.status(409).json({ error: unitProblem });

  // Family booking: the first dog confirmed sends one deposit invoice for the
  // whole family; every later confirm just assigns the unit. Locked per
  // family so two dogs confirmed at once can't both send a deposit.
  if (booking.groupId) {
    const result = await withBookingLock(lockKeyFor(booking), async () => {
      const token = requireGhlToken(client);
      const depositResult = await sendGroupDepositIfNeeded({ client, groupId: booking.groupId, locationId, token });
      if (!depositResult.ok) return { status: depositResult.status, body: { error: depositResult.error } };

      const updated = await db.booking.update({
        where: { id: booking.id },
        data: { status: 'CONFIRMED', unitId },
      });
      return { status: 200, body: { booking: updated, groupDepositSent: depositResult.sent, groupDepositTotal: depositResult.totalDeposit ?? null } };
    });
    if (result === null) {
      return res.status(409).json({ error: 'Another dog in this family is being updated — please wait a moment and try again.' });
    }
    res.status(result.status).json(result.body);

    if (result.status === 200 && client.googleAccessTokenEncrypted) {
      syncBookingToGoogleCalendar({ client, booking: result.body.booking, locationId, token: requireGhlToken(client) }).catch((err) => {
        console.warn(`Google Calendar sync failed for booking ${booking.id}: ${err.message}`);
      });
    }
    return;
  }

  // Send the deposit invoice before touching the booking record, so a GHL
  // failure here leaves the booking untouched (still REQUESTED) — staff just
  // retry Confirm rather than ending up with a confirmed-but-uninvoiced stay.
  let ghlInvoiceId = null;
  const stayTotal = computeStayTotalFromBooking(booking, service);
  const deposit = computeDepositFromBooking(booking, service);
  if (deposit > 0) {
    const token = requireGhlToken(client);
    const contact = await getContact(booking.ghlOwnerContactId, token);
    if (!contact) return res.status(404).json({ error: 'Owner contact not found' });

    const dateRange = `${booking.startDate.toISOString().slice(0, 10)} to ${booking.endDate.toISOString().slice(0, 10)}`;
    // "Estimated" on the remainder since the real balance is billed from the
    // actual check-in/check-out dates (see computeStayTotalFromBooking) — an
    // extended or early-ended stay will come out slightly different.
    const estimatedRemainder = Math.round((stayTotal - deposit) * 100) / 100;
    const itemDescription = `Total Due: $${stayTotal.toFixed(2)}  —  Deposit Due Now: $${deposit.toFixed(2)}  —  Estimated Remainder Due at Pick-Up: $${estimatedRemainder.toFixed(2)}`;
    const created = await createAndSendInvoice({
      locationId,
      contact,
      description: `Deposit — ${SERVICE_LABELS[booking.serviceType] || booking.serviceType} (${dateRange})`,
      itemDescription,
      amount: deposit,
      token,
    });
    ghlInvoiceId = created.invoiceId;
  }

  const updated = await db.booking.update({
    where: { id: req.params.id },
    data: { status: 'CONFIRMED', unitId, ghlInvoiceId },
  });

  res.json({ booking: updated });

  // Fire-and-forget — a business's optional Google Calendar sync should never
  // delay or fail the confirmation itself. No-ops immediately if not connected.
  if (client.googleAccessTokenEncrypted) {
    syncBookingToGoogleCalendar({ client, booking: updated, locationId, token: requireGhlToken(client) }).catch((err) => {
      console.warn(`Google Calendar sync failed for booking ${updated.id}: ${err.message}`);
    });
  }
}));

// PUT /api/bookings/:id/edit
// Body (every field optional — anything left out keeps its current value):
//   { startDate, endDate: 'YYYY-MM-DD', dropOffTime, pickUpTime: 'HH:MM', unitId }
// Changes a booking's booked dates/times (and, once it has one, its kennel)
// after it was submitted — e.g. a placeholder check-out date. The booked dates
// drive the calendar and the kennel-overlap checks, so a CONFIRMED/ACTIVE
// edit is checked against the kennel with the NEW dates before saving.
// Never touches invoices: they're already sent, so staff get a warning to
// adjust them in CX instead. Actual check-in/out dates, the locked rate and
// the status are never changed here.
const EDITABLE_STATUSES = ['REQUESTED', 'CONFIRMED', 'ACTIVE'];
const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

// 'YYYY-MM-DD' -> the same UTC-midnight Date POST / stores, or null if it's
// not a real calendar date (e.g. 2030-02-31).
function parseCalendarDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return null;
  return parsed;
}

router.put('/:id/edit', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (!EDITABLE_STATUSES.includes(booking.status)) {
    return res.status(400).json({ error: `Cannot edit a booking with status ${booking.status}` });
  }

  const body = req.body ?? {};
  const startDate = body.startDate === undefined ? booking.startDate : parseCalendarDate(body.startDate);
  const endDate = body.endDate === undefined ? booking.endDate : parseCalendarDate(body.endDate);
  if (!startDate || !endDate) return res.status(400).json({ error: 'startDate and endDate must be valid dates (YYYY-MM-DD)' });
  // Same-day stays are allowed, as on the request form.
  if (endDate < startDate) return res.status(400).json({ error: 'The check-out date cannot be before the check-in date' });
  if (booking.status === 'ACTIVE' && booking.actualStartDate && endDate < booking.actualStartDate) {
    return res.status(400).json({ error: 'The check-out date cannot be before the day this dog actually checked in' });
  }

  // Blank or missing times keep the current ones.
  const dropOffTime = body.dropOffTime ? body.dropOffTime : booking.dropOffTime;
  const pickUpTime = body.pickUpTime ? body.pickUpTime : booking.pickUpTime;
  if ((body.dropOffTime && !TIME_PATTERN.test(body.dropOffTime)) || (body.pickUpTime && !TIME_PATTERN.test(body.pickUpTime))) {
    return res.status(400).json({ error: 'dropOffTime and pickUpTime must be in HH:MM 24-hour format' });
  }

  const service = client.services.find((s) => s.serviceType === booking.serviceType);
  if (!service) return res.status(400).json({ error: `${booking.serviceType} is no longer configured for this client` });

  const result = await withBookingLock(lockKeyFor(booking), async () => {
    let unitId = booking.unitId;
    let availabilityWarning = null;

    if (booking.status === 'REQUESTED') {
      // No kennel yet, so nothing to clash with — but staff should know now,
      // before confirming, if the new dates have no room at all. Doesn't block.
      try {
        const availability = await checkPoolAvailability({ capacityPoolId: service.capacityPoolId, startDate, endDate });
        if (!availability.available) {
          availabilityWarning = `Heads up: there's no free kennel on ${availability.blockedDate} for these dates. The change was saved, but you'll need a spot to open up before you can confirm it.`;
        }
      } catch (err) {
        console.warn(`Availability check after edit failed for booking ${booking.id}: ${err.message}`);
      }
    } else {
      const targetUnitId = body.unitId || booking.unitId;
      if (!targetUnitId) return { status: 400, body: { error: 'Choose a kennel for this booking' } };

      // Same pool rule as /confirm and /reassign-unit.
      const unit = await db.unit.findUnique({ where: { id: targetUnitId } });
      const allowedPoolIds = [service.capacityPoolId, service.capacityPool.fallbackPoolId].filter(Boolean);
      if (!unit || !allowedPoolIds.includes(unit.capacityPoolId)) {
        return { status: 400, body: { error: "That unit isn't part of this booking's capacity pool" } };
      }

      const conflict = await findUnitConflict({ unit, booking, startDate, endDate });
      if (conflict) {
        if (conflict.kind === 'full') {
          return { status: 409, body: { error: `${unit.name} is full on ${conflict.day} — it holds ${conflict.maxDogs} dogs. Pick a different kennel.` } };
        }
        let dogName = null;
        try {
          dogName = await dogNameFor(conflict.other, buildDogFieldMap(client), requireGhlToken(client));
        } catch {
          dogName = null;
        }
        const byDog = dogName && dogName !== 'Dog' ? ` by ${dogName}` : '';
        return {
          status: 409,
          body: { error: `${unit.name} is already booked for those dates${byDog} (${bookedDateRange(conflict.other)}). Pick a different kennel.` },
        };
      }
      unitId = unit.id;
    }

    const oldTotal = computeStayTotalFromBooking(booking, service);
    const edited = { ...booking, startDate, endDate };
    const newTotal = computeStayTotalFromBooking(edited, service);
    const newDeposit = computeDepositFromBooking(edited, service);
    const datesChanged = startDate.getTime() !== booking.startDate.getTime() || endDate.getTime() !== booking.endDate.getTime();

    // A family booking's invoices live on its group (see BookingGroup).
    const group = booking.groupId ? await db.bookingGroup.findUnique({ where: { id: booking.groupId } }) : null;
    const depositInvoiceId = booking.ghlInvoiceId ?? group?.ghlInvoiceId ?? null;
    const balanceInvoiceId = booking.ghlRemainderInvoiceId ?? group?.ghlRemainderInvoiceId ?? null;
    let invoiceWarning = null;
    if (datesChanged && (depositInvoiceId || balanceInvoiceId)) {
      const parts = ['The dates changed but the invoices already sent in CX were not updated.'];
      if (depositInvoiceId) parts.push('The deposit invoice shows the old dates and amount.');
      if (balanceInvoiceId) parts.push('The balance invoice was also based on the old dates.');
      if (group) parts.push("This dog is part of a family booking, so these are the family's combined invoices.");
      parts.push('Check them in CX and adjust them there if needed.');
      invoiceWarning = parts.join(' ');
    }

    const updated = await db.booking.update({
      where: { id: booking.id },
      data: { startDate, endDate, dropOffTime, pickUpTime, ...(unitId !== booking.unitId ? { unitId } : {}) },
    });

    return {
      status: 200,
      body: { booking: updated, oldTotal, newTotal, newDeposit, invoiceWarning, availabilityWarning },
      calendarNeedsUpdate: datesChanged || dropOffTime !== booking.dropOffTime || pickUpTime !== booking.pickUpTime,
    };
  });

  if (result === null) {
    return res.status(409).json({ error: 'This booking is already being updated — please wait a moment and try again.' });
  }
  res.status(result.status).json(result.body);

  // Fire-and-forget, like the sync at Confirm — a Google problem never fails the edit.
  if (result.status === 200 && result.calendarNeedsUpdate && result.body.booking.googleEventId && client.googleAccessTokenEncrypted) {
    try {
      const token = requireGhlToken(client);
      updateBookingOnGoogleCalendar({ client, booking: result.body.booking, token }).catch((err) => {
        console.warn(`Google Calendar update failed for booking ${booking.id}: ${err.message}`);
      });
    } catch (err) {
      console.warn(`Google Calendar update skipped for booking ${booking.id}: ${err.message}`);
    }
  }
}));

// PUT /api/bookings/:id/reassign-unit
// Moves an already-confirmed/active booking to a different unit (e.g. dragging
// a dog to a different kennel/crate on the calendar) without touching its
// dates. Same pool + overlap validation as /confirm, since a unit is still a
// hard, single-occupancy resource.
// Pure DB operation — no GHL call, no token needed.
router.put('/:id/reassign-unit', asyncHandler(async (req, res) => {
  const { unitId } = req.body;
  if (!unitId) return res.status(400).json({ error: 'unitId required' });

  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (!['CONFIRMED', 'ACTIVE'].includes(booking.status)) {
    return res.status(400).json({ error: `Cannot reassign a booking with status ${booking.status}` });
  }

  const service = client.services.find((s) => s.serviceType === booking.serviceType);
  const unit = await db.unit.findUnique({ where: { id: unitId } });
  const allowedPoolIds = service
    ? [service.capacityPoolId, service.capacityPool.fallbackPoolId].filter(Boolean)
    : [];
  if (!unit || !service || !allowedPoolIds.includes(unit.capacityPoolId)) {
    return res.status(400).json({ error: "That unit isn't part of this booking's capacity pool" });
  }

  const unitProblem = await checkUnitFits({ unit, booking });
  if (unitProblem) return res.status(409).json({ error: unitProblem });

  const updated = await db.booking.update({
    where: { id: req.params.id },
    data: { unitId },
  });

  res.json({ booking: updated });
}));

// PUT /api/bookings/:id/deny
// Denied is terminal — it never moves on to Active or Completed. Notifies the
// client of the denial (and reason, if given) — see notifyClientOfDenial.
router.put('/:id/deny', asyncHandler(async (req, res) => {
  const { denialReason } = req.body;

  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status !== 'REQUESTED') {
    return res.status(400).json({ error: `Cannot deny a booking with status ${booking.status}` });
  }

  // Family booking: if the rest of the family is already done, this was the
  // last dog holding up their combined balance invoice, so it goes out now —
  // before the deny is saved, so a GHL failure leaves this dog retryable.
  let groupResult = null;
  if (booking.groupId) {
    groupResult = await withBookingLock(lockKeyFor(booking), async () => {
      const token = requireGhlToken(client);
      const group = await db.bookingGroup.findUnique({ where: { id: booking.groupId } });
      const balance = await sendGroupRemainderIfReady({
        client, groupId: booking.groupId, current: { id: booking.id, status: 'DENIED' }, locationId, token,
      });
      if (!balance.ok) return { status: balance.status, body: { error: balance.error } };

      const updated = await db.booking.update({
        where: { id: booking.id },
        data: { status: 'DENIED', denialReason: denialReason ?? null },
      });
      // The family's deposit invoice already includes this dog's deposit and
      // isn't changed automatically, since the other dogs are still on it.
      const warning = group?.ghlInvoiceId && booking.depositAmount > 0
        ? `This dog's $${booking.depositAmount.toFixed(2)} deposit is on the family's combined deposit invoice, which was left as-is because it also covers the other dogs. Adjust or refund it in CX if needed.`
        : null;
      return { status: 200, body: { booking: updated, warning, groupBalanceSent: balance.sent } };
    });
    if (groupResult === null) {
      return res.status(409).json({ error: 'Another dog in this family is being updated — please wait a moment and try again.' });
    }
    if (groupResult.status !== 200) return res.status(groupResult.status).json(groupResult.body);
  }

  const updated = groupResult
    ? groupResult.body.booking
    : await db.booking.update({
      where: { id: req.params.id },
      data: { status: 'DENIED', denialReason: denialReason ?? null },
    });

  res.json(groupResult ? groupResult.body : { booking: updated });

  // Fire-and-forget — staff should get their response fast regardless of
  // notification delivery, same pattern as the new-booking staff SMS.
  try {
    const token = requireGhlToken(client);
    notifyClientOfDenial({ client, booking: updated, locationId, token }).catch((err) => {
      console.warn(`Denial notification failed: ${err.message}`);
    });
  } catch (err) {
    console.warn(`Denial notification skipped: ${err.message}`);
  }
}));

// PUT /api/bookings/:id/cancel
// CONFIRMED/ACTIVE -> CANCELLED, for stays that never happened or were never
// closed out (no-show, client cancelled by phone, checked in by mistake) so
// they stop sitting in the check-in/check-out queues forever. ACTIVE is
// allowed because staff sometimes check in by mistake, and those were stuck.
// Voids the deposit and (if sent at Check In) balance invoices only if they're
// still unpaid — a paid one is left alone so staff can decide on a refund
// themselves in GHL, never automatically.
// Deliberately doesn't notify the client: staff are usually cleaning up after
// a conversation that already happened. Freeing the unit is automatic, since
// availability only counts CONFIRMED/ACTIVE (see lib/availability.js).
// Records why it was cancelled and what staff decided about any payment
// already made, so the cancellation has a record next to its invoices.
const CANCELLATION_PAYMENT_OUTCOMES = ['NO_PAYMENT', 'REFUND', 'FORFEIT', 'HOLD_CREDIT'];

router.put('/:id/cancel', asyncHandler(async (req, res) => {
  const cancellationReason = typeof req.body?.cancellationReason === 'string'
    ? req.body.cancellationReason.trim() || null
    : null;
  const cancellationPaymentOutcome = req.body?.cancellationPaymentOutcome;
  if (!CANCELLATION_PAYMENT_OUTCOMES.includes(cancellationPaymentOutcome)) {
    return res.status(400).json({ error: `cancellationPaymentOutcome must be one of ${CANCELLATION_PAYMENT_OUTCOMES.join(', ')}` });
  }

  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (!['CONFIRMED', 'ACTIVE'].includes(booking.status)) {
    return res.status(400).json({ error: `Cannot cancel a booking with status ${booking.status}` });
  }

  const result = await withBookingLock(lockKeyFor(booking), async () => {
    let anyPaid = false;
    let anyVoided = false;
    let warning = null;
    let groupBalanceSent = false;
    let invoiceIds = [booking.ghlInvoiceId, booking.ghlRemainderInvoiceId];

    // Family booking: its invoices are the group's. While any other dog is
    // still on them they're left open (voiding would wipe out the other
    // dogs' billing too) and staff are told to adjust this dog's part in GHL.
    // Once this is the family's last live dog, they're handled exactly like
    // a single booking's invoices below.
    if (booking.groupId) {
      const group = await db.bookingGroup.findUnique({ where: { id: booking.groupId }, include: { bookings: true } });
      const othersStillBooked = group.bookings.some((b) => b.id !== booking.id && !['DENIED', 'CANCELLED'].includes(b.status));
      if (othersStillBooked) {
        invoiceIds = [];
        if ((group.ghlInvoiceId && booking.depositAmount > 0) || group.ghlRemainderInvoiceId) {
          warning = "This dog is on the family's combined invoice, which was left as-is because it also covers the other dogs. Adjust or refund this dog's part in CX if needed.";
        }
        // If everyone else is already done, this dog was the one holding up
        // the family's balance invoice — send it before cancelling, so a GHL
        // failure leaves this booking as-is for a retry.
        const balance = await sendGroupRemainderIfReady({
          client, groupId: booking.groupId, current: { id: booking.id, status: 'CANCELLED' }, locationId, token,
        });
        if (!balance.ok) return { status: balance.status, body: { error: balance.error } };
        groupBalanceSent = balance.sent;
      } else {
        invoiceIds = [group.ghlInvoiceId, group.ghlRemainderInvoiceId];
      }
    }

    // Not best-effort like the void in sendRemainderInvoice: if this fails the
    // booking stays as-is so staff can retry, rather than leaving an open
    // invoice behind with no booking left on screen to remind anyone of it.
    for (const invoiceId of invoiceIds.filter(Boolean)) {
      const invoiceStatus = await getInvoiceStatus(invoiceId, locationId, token);
      if (invoiceStatus.paid) {
        anyPaid = true;
      } else if (invoiceStatus.status !== 'void') {
        await voidInvoice(invoiceId, locationId, token);
        anyVoided = true;
      }
    }

    const updated = await db.booking.update({
      where: { id: req.params.id },
      data: {
        status: 'CANCELLED',
        cancelledAt: new Date(),
        cancellationReason,
        cancellationPaymentOutcome,
      },
    });
    return {
      status: 200,
      body: { booking: updated, anyPaid, anyVoided, ...(booking.groupId ? { warning, groupBalanceSent } : {}) },
    };
  });

  if (result === null) {
    return res.status(409).json({ error: 'This booking is already being updated — please wait a moment and refresh.' });
  }
  res.status(result.status).json(result.body);

  if (result.status === 200) {
    removeBookingFromGoogleCalendar({ client, booking }).catch((err) => {
      console.warn(`Google Calendar event removal failed for booking ${booking.id}: ${err.message}`);
    });
  }
}));

// PUT /api/bookings/:id/check-in
// CONFIRMED -> ACTIVE. Re-checks vaccine status live (non-blocking, same pattern
// as the request-time check) since time has passed since the original request.
router.put('/:id/check-in', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);
  const dogFieldMap = buildDogFieldMap(client);

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status !== 'CONFIRMED') {
    return res.status(400).json({ error: `Cannot check in a booking with status ${booking.status}` });
  }

  const result = await withBookingLock(lockKeyFor(booking), async () => {
    // Staff don't always click Check In the moment a dog actually arrives (short-staffed,
    // busy front desk) — lets them back-date to when it really happened instead of
    // silently billing from whenever they got around to clicking the button. Defaults to
    // today/the originally requested drop-off time when the caller doesn't override them.
    let actualStartDate = todayUTC();
    if (req.body?.actualStartDate) {
      const parsed = new Date(`${req.body.actualStartDate}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime())) return { status: 400, body: { error: 'Invalid actualStartDate' } };
      if (parsed > todayUTC()) return { status: 400, body: { error: 'actualStartDate cannot be in the future' } };
      actualStartDate = parsed;
    }
    const dropOffTime = req.body?.dropOffTime || booking.dropOffTime;

    let vaccineCheck;
    try {
      const status = await getVaccineStatus(booking.ghlDogObjectId, dogFieldMap, token);
      vaccineCheck = { checked: true, timestamp: new Date().toISOString(), details: status };
    } catch {
      vaccineCheck = { checked: false, timestamp: new Date().toISOString(), details: null };
    }

    // Best-effort: the deposit may already be paid by check-in time, in which
    // case this saves needing to try again at check-out.
    if (client.balanceAutoChargeWebhookUrl) {
      await ensureStripeCustomerId(booking, locationId, token);
    }

    // Some businesses want the balance invoice out the moment the dog is
    // dropped off rather than waiting for actual pickup — see
    // sendRemainderInvoice() for why this bills the originally booked dates,
    // not whatever the real stay turns out to be.
    let remainderResult = null;
    let groupBalancePending = false;
    if (client.finalInvoiceTiming === 'at_checkin' && booking.groupId) {
      // A family gets one balance invoice once its last dog is checked in.
      // Each dog is billed from its real drop-off date to its booked pick-up.
      const groupResult = await sendGroupRemainderIfReady({
        client, groupId: booking.groupId, current: { id: booking.id, status: 'ACTIVE', actualStartDate }, locationId, token,
      });
      if (!groupResult.ok) return { status: groupResult.status, body: { error: groupResult.error } };
      if (groupResult.pending) groupBalancePending = true;
      else if (!groupResult.alreadySent) remainderResult = groupResult;
    } else if (client.finalInvoiceTiming === 'at_checkin') {
      const service = client.services.find((s) => s.serviceType === booking.serviceType);
      if (!service) return { status: 400, body: { error: `${booking.serviceType} is no longer configured for this client` } };
      remainderResult = await sendRemainderInvoice({ client, booking, service, locationId, token });
      if (!remainderResult.ok) return { status: remainderResult.status, body: { error: remainderResult.error } };
    }

    const updated = await db.booking.update({
      where: { id: req.params.id },
      data: {
        status: 'ACTIVE',
        actualStartDate,
        dropOffTime,
        vaccineCheckDropoff: JSON.stringify(vaccineCheck),
        // A family's balance invoice is stored on its group, not on each dog.
        ...(remainderResult?.remainderInvoiceId && !booking.groupId ? { ghlRemainderInvoiceId: remainderResult.remainderInvoiceId } : {}),
      },
    });

    return {
      status: 200,
      body: {
        booking: updated,
        ...(remainderResult ? {
          remainder: remainderResult.remainder ?? 0,
          remainderInvoiceId: remainderResult.remainderInvoiceId ?? null,
          autoChargeAttempted: remainderResult.autoChargeAttempted ?? false,
        } : {}),
        ...(booking.groupId ? { groupBalancePending } : {}),
      },
    };
  });

  if (result === null) {
    return res.status(409).json({ error: 'This booking is already being checked in — please wait a moment and refresh.' });
  }
  res.status(result.status).json(result.body);
}));

// PUT /api/bookings/:id/check-out
// ACTIVE -> COMPLETED. Computes the remaining balance (stay total minus deposit
// already paid) from the booking's own locked-rate/add-on snapshot and creates a
// separate invoice for it if there's anything left to collect.
router.put('/:id/check-out', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status !== 'ACTIVE') {
    return res.status(400).json({ error: `Cannot check out a booking with status ${booking.status}` });
  }

  const service = client.services.find((s) => s.serviceType === booking.serviceType);
  if (!service) {
    return res.status(400).json({ error: `${booking.serviceType} is no longer configured for this client` });
  }

  const result = await withBookingLock(lockKeyFor(booking), async () => {
    // Bill for what actually happened (extended stay, early pickup, etc.), not
    // what was originally booked — actualStartDate was already set at Check In;
    // actualEndDate is "today" (real pickup date) instead of the booked endDate.
    // Staff can override both here for the same reason as Check In (see there):
    // a busy or short-staffed front desk doesn't always click this the moment
    // the dog actually leaves, and billing would otherwise silently run short.
    let actualEndDate = todayUTC();
    if (req.body?.actualEndDate) {
      const parsed = new Date(`${req.body.actualEndDate}T00:00:00Z`);
      if (Number.isNaN(parsed.getTime())) return { status: 400, body: { error: 'Invalid actualEndDate' } };
      if (parsed > todayUTC()) return { status: 400, body: { error: 'actualEndDate cannot be in the future' } };
      if (booking.actualStartDate && parsed < booking.actualStartDate) {
        return { status: 400, body: { error: 'actualEndDate cannot be before the actual check-in date' } };
      }
      actualEndDate = parsed;
    }
    const pickUpTime = req.body?.pickUpTime || booking.pickUpTime;

    // If this business invoices at Check In instead (finalInvoiceTiming
    // 'at_checkin'), the balance was already sent then — booking.ghlRemainderInvoiceId
    // already holds it, so there's nothing left to bill here.
    let remainder = 0;
    let remainderInvoiceId = booking.ghlRemainderInvoiceId;
    let autoChargeAttempted = false;
    let groupFields = {};
    if (booking.groupId) {
      // A family gets one balance invoice when its last dog is done. This
      // runs under either timing: with 'at_checkin' it normally finds the
      // invoice already sent, and only waits if a sibling isn't checked in yet.
      const groupResult = await sendGroupRemainderIfReady({
        client, groupId: booking.groupId, current: { id: booking.id, status: 'COMPLETED', actualEndDate }, locationId, token,
      });
      if (!groupResult.ok) return { status: groupResult.status, body: { error: groupResult.error } };
      remainder = groupResult.remainder ?? 0;
      remainderInvoiceId = groupResult.remainderInvoiceId ?? null;
      autoChargeAttempted = groupResult.autoChargeAttempted ?? false;
      groupFields = {
        groupBalancePending: !!groupResult.pending,
        groupBalanceAlreadySent: !!groupResult.alreadySent,
        groupDogCount: groupResult.dogCount ?? null,
      };
    } else if (client.finalInvoiceTiming !== 'at_checkin') {
      const remainderResult = await sendRemainderInvoice({ client, booking: { ...booking, actualEndDate }, service, locationId, token });
      if (!remainderResult.ok) return { status: remainderResult.status, body: { error: remainderResult.error } };
      remainder = remainderResult.remainder;
      remainderInvoiceId = remainderResult.remainderInvoiceId;
      autoChargeAttempted = remainderResult.autoChargeAttempted;
    }

    const updated = await db.booking.update({
      where: { id: req.params.id },
      // A family's balance invoice is stored on its group, not on each dog.
      data: { status: 'COMPLETED', actualEndDate, pickUpTime, ...(booking.groupId ? {} : { ghlRemainderInvoiceId: remainderInvoiceId }) },
    });

    // autoChargeAttempted only means the charge request was accepted by GHL's
    // workflow webhook, not that the charge itself succeeded — GHL workflows
    // run asynchronously, so there's no synchronous success/failure to report
    // here. Staff should still confirm via GHL's Transactions/Payments that it
    // actually went through, especially early on.
    return {
      status: 200,
      body: {
        booking: updated,
        remainder,
        remainderInvoiceId,
        autoChargeAttempted,
        invoicedAtCheckIn: client.finalInvoiceTiming === 'at_checkin',
        ...groupFields,
      },
    };
  });

  if (result === null) {
    return res.status(409).json({ error: 'This booking is already being checked out — please wait a moment and refresh.' });
  }
  res.status(result.status).json(result.body);
}));

// PUT /api/bookings/:id/undo-check-out
// COMPLETED -> ACTIVE, for when staff checked out the wrong dog or too early.
// An unpaid balance invoice from that check-out is voided so the next real
// Check Out can bill fresh; a paid one is left alone (refunds are a staff
// decision made in GHL). A deposit voided at check-out stays void — the next
// check-out sees $0 paid on it and folds the full amount back into the balance.
router.put('/:id/undo-check-out', asyncHandler(async (req, res) => {
  const locationId = req.query.location_id;
  if (!locationId) return res.status(400).json({ error: 'location_id required' });
  const client = await getClient(locationId);
  if (!client) return res.status(404).json({ error: 'Client not found' });
  const token = requireGhlToken(client);

  const booking = await db.booking.findUnique({ where: { id: req.params.id } });
  if (!booking || booking.clientId !== client.id) return res.status(404).json({ error: 'Booking not found' });
  if (booking.status !== 'COMPLETED') {
    return res.status(400).json({ error: `Cannot undo check-out for a booking with status ${booking.status}` });
  }

  const result = await withBookingLock(lockKeyFor(booking), async () => {
    // A family's invoices live on its group. Voiding the family's balance
    // invoice is still right here: it gets rebuilt, with every dog that's
    // checked out, once this dog checks out again (see sendGroupRemainderIfReady).
    const group = booking.groupId ? await db.bookingGroup.findUnique({ where: { id: booking.groupId } }) : null;
    let ghlRemainderInvoiceId = group ? group.ghlRemainderInvoiceId : booking.ghlRemainderInvoiceId;
    const depositInvoiceId = group ? group.ghlInvoiceId : booking.ghlInvoiceId;
    let remainderInvoiceVoided = false;
    let warning = null;

    // With 'at_checkin' timing the balance invoice came from Check In, not
    // Check Out, and the next Check Out won't re-send one — voiding it here
    // would leave the stay unbilled.
    if (ghlRemainderInvoiceId && client.finalInvoiceTiming !== 'at_checkin') {
      // Not best-effort: if the void fails, the booking stays COMPLETED so
      // staff can retry instead of ending up with two balance invoices later.
      const invoiceStatus = await getInvoiceStatus(ghlRemainderInvoiceId, locationId, token);
      if (invoiceStatus.paid) {
        warning = group
          ? "The family's combined balance invoice was already paid, so it was left as-is. Handle any refund in CX."
          : 'The balance invoice from this check-out was already paid, so it was left as-is. Handle any refund in CX.';
      } else {
        if (invoiceStatus.status !== 'void') {
          await voidInvoice(ghlRemainderInvoiceId, locationId, token);
          remainderInvoiceVoided = true;
        }
        ghlRemainderInvoiceId = null;
      }
    }

    // Auto-charge bills the Stripe customer directly, not the GHL invoice, so
    // an "unpaid" invoice doesn't prove the card wasn't charged.
    if (remainderInvoiceVoided && client.balanceAutoChargeWebhookUrl) {
      warning = 'Auto-charge is on for this business. Check CX Transactions in case the card was already charged, and refund it there if so.';
    } else if (remainderInvoiceVoided && group) {
      warning = "The family's combined balance invoice covered every dog, so a new one for all of them will be sent when this dog checks out again.";
    }

    let depositInvoiceVoid = false;
    if (depositInvoiceId) {
      const depositStatus = await getInvoiceStatus(depositInvoiceId, locationId, token).catch(() => null);
      depositInvoiceVoid = depositStatus?.status === 'void';
    }

    const [updated] = await db.$transaction([
      db.booking.update({
        where: { id: booking.id },
        data: { status: 'ACTIVE', actualEndDate: null, ...(group ? {} : { ghlRemainderInvoiceId }) },
      }),
      ...(group ? [db.bookingGroup.update({ where: { id: group.id }, data: { ghlRemainderInvoiceId } })] : []),
    ]);

    return { status: 200, body: { booking: updated, remainderInvoiceVoided, depositInvoiceVoid, warning } };
  });

  if (result === null) {
    return res.status(409).json({ error: 'This booking is already being updated — please wait a moment and refresh.' });
  }
  res.status(result.status).json(result.body);
}));

export default router;
