// Shared "Edit Booking" form — used by the staff queue (requests.html, drawn
// inline on a booking card) and the facility calendar (calendar.html, drawn
// in a popup). One copy so the fields, saving, errors and warnings can never
// drift apart between the two pages. Talks to PUT /api/bookings/:id/edit.
//
// Exposes:
//   openBookingEdit({ booking, settingsClient, container, mode, onSaved, api })
//     -> { close }   mode: 'inline' (inside container) or 'popup'
//   openBookingPopup(innerHtml) -> { root, close }
//     The dimmed, centered popup shell the edit form uses — also used by the
//     calendar's small booking preview so both popups look the same.
(function () {
  const STYLE_ID = 'booking-edit-styles';

  function injectStyles() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = STYLE_ID;
    style.textContent = `
      .be-form { display: grid; gap: 10px; margin-top: 14px; padding: 14px; border: 1px solid #c7d2fe; border-radius: 6px; background: #f8f9ff; }
      .be-form h3 { font-size: 14px; font-weight: 600; margin: 0; }
      .be-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 10px; }
      .be-form label { font-size: 12px; font-weight: 500; color: #444; display: grid; gap: 4px; }
      .be-form input, .be-form select { width: 100%; padding: 7px 10px; border: 1px solid #d0d0d0; border-radius: 6px; font-size: 13px; font-family: inherit; background: #fff; }
      .be-form .be-hint { font-size: 12px; color: #666; margin: 0; }
      .be-actions { display: flex; justify-content: flex-end; gap: 8px; }
      .be-actions button, .be-popup-actions button { padding: 8px 14px; border-radius: 6px; font-size: 13px; font-weight: 500; cursor: pointer; border: 1px solid #d0d0d0; background: #fff; color: #444; }
      .be-actions .be-primary, .be-popup-actions .be-primary { background: #4f46e5; border-color: #4f46e5; color: #fff; }
      .be-actions button:disabled { opacity: 0.6; cursor: default; }
      .be-overlay { position: fixed; inset: 0; background: rgba(17, 24, 39, 0.45); display: flex; align-items: center; justify-content: center; z-index: 1000; padding: 16px; }
      .be-popup { position: relative; background: #fff; border-radius: 10px; padding: 20px; width: 100%; max-width: 460px; max-height: calc(100vh - 32px); overflow: auto; box-shadow: 0 10px 30px rgba(0,0,0,0.2); font-size: 14px; }
      .be-popup .be-form { margin-top: 0; border: none; background: none; padding: 0; }
      .be-close { position: absolute; top: 8px; right: 10px; border: none; background: none; font-size: 22px; line-height: 1; color: #666; cursor: pointer; padding: 4px; }
      .be-popup-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 16px; flex-wrap: wrap; }
    `;
    document.head.appendChild(style);
  }

  // Dog/owner/kennel names are typed by people, so they're escaped before
  // going into innerHTML.
  function escapeHtml(text) {
    return String(text ?? '').replace(/[&<>"']/g, (char) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
    })[char]);
  }

  // Booked dates are pure calendar dates stored as UTC midnight, so they're
  // read in UTC — the local timezone must not shift them a day.
  function isoDay(value) {
    return value ? new Date(value).toISOString().slice(0, 10) : '';
  }

  function money(value) {
    return `$${Number(value).toFixed(2)}`;
  }

  // Same kennels Confirm offers: the service's own pool first, then its
  // fallback pool, grouped by pool name only when both are in play.
  function kennelOptionsHtml(booking, settingsClient) {
    const service = settingsClient?.services?.find((s) => s.serviceType === booking.serviceType);
    const pools = settingsClient?.capacityPools ?? [];
    const pool = service ? pools.find((p) => p.id === service.capacityPoolId) : null;
    const groups = [];
    if (pool) groups.push(pool);
    const fallback = pool?.fallbackPoolId ? pools.find((p) => p.id === pool.fallbackPoolId) : null;
    if (fallback && fallback.id !== pool.id) groups.push(fallback);
    const withUnits = groups.filter((g) => (g.units ?? []).length);

    const currentId = booking.unit?.id ?? booking.unitId ?? '';
    const option = (u) => `<option value="${escapeHtml(u.id)}"${u.id === currentId ? ' selected' : ''}>${escapeHtml(u.name)}</option>`;
    let html = withUnits.length === 1
      ? withUnits[0].units.map(option).join('')
      : withUnits.map((g) => `<optgroup label="${escapeHtml(g.name)}">${g.units.map(option).join('')}</optgroup>`).join('');

    // Keep the current kennel selectable even if it's no longer in those pools.
    const listed = withUnits.some((g) => g.units.some((u) => u.id === currentId));
    if (currentId && !listed) {
      html = `<option value="${escapeHtml(currentId)}" selected>${escapeHtml(booking.unit?.name || 'Current kennel')}</option>` + html;
    }
    return html || '<option value="">No kennels configured</option>';
  }

  function formHtml(booking, settingsClient) {
    const needsKennel = booking.status === 'CONFIRMED' || booking.status === 'ACTIVE';
    const dogName = booking.dog?.name || 'this dog';
    return `
      <div class="be-form">
        <h3>Edit booking — ${escapeHtml(dogName)}</h3>
        <div class="be-grid">
          <label>Check-in date
            <input type="date" name="startDate" value="${escapeHtml(isoDay(booking.startDate))}">
          </label>
          <label>Check-out date
            <input type="date" name="endDate" value="${escapeHtml(isoDay(booking.endDate))}">
          </label>
          <label>Drop-off time
            <input type="time" name="dropOffTime" value="${escapeHtml(booking.dropOffTime || '')}">
          </label>
          <label>Pick-up time
            <input type="time" name="pickUpTime" value="${escapeHtml(booking.pickUpTime || '')}">
          </label>
        </div>
        ${needsKennel ? `
          <label>Kennel
            <select name="unitId">${kennelOptionsHtml(booking, settingsClient)}</select>
          </label>
        ` : ''}
        ${booking.status === 'ACTIVE' ? '<p class="be-hint">This dog is checked in. The actual drop-off date stays as recorded; the balance is still billed from the actual dates at Check Out.</p>' : ''}
        <div class="be-actions">
          <button type="button" data-action="cancel">Cancel</button>
          <button type="button" class="be-primary" data-action="save">Save Changes</button>
        </div>
      </div>
    `;
  }

  function openBookingPopup(innerHtml) {
    injectStyles();
    const overlay = document.createElement('div');
    overlay.className = 'be-overlay';
    overlay.innerHTML = `
      <div class="be-popup" role="dialog" aria-modal="true">
        <button type="button" class="be-close" aria-label="Close">×</button>
        <div class="be-popup-body">${innerHtml}</div>
      </div>
    `;
    const onKey = (event) => { if (event.key === 'Escape') close(); };
    function close() {
      overlay.remove();
      document.removeEventListener('keydown', onKey);
    }
    overlay.querySelector('.be-close').addEventListener('click', close);
    // Clicking the dimmed background closes it; clicks inside don't.
    overlay.addEventListener('click', (event) => { if (event.target === overlay) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(overlay);
    return { root: overlay.querySelector('.be-popup-body'), close };
  }

  function openBookingEdit({ booking, settingsClient, container, mode = 'inline', onSaved, api }) {
    injectStyles();
    // Pages declare API with `const`, which never lands on window — so fall
    // back to the shared global binding itself, not window.API.
    // eslint-disable-next-line no-undef
    const apiUrl = api || (typeof API === 'function' ? API : (path) => path);

    let root;
    let close;
    if (mode === 'popup') {
      ({ root, close } = openBookingPopup(formHtml(booking, settingsClient)));
    } else {
      container.innerHTML = formHtml(booking, settingsClient);
      root = container;
      close = () => { container.innerHTML = ''; };
    }

    const field = (name) => root.querySelector(`[name="${name}"]`);
    const saveButton = root.querySelector('[data-action="save"]');
    root.querySelector('[data-action="cancel"]').addEventListener('click', () => close());

    saveButton.addEventListener('click', async () => {
      const startDate = field('startDate').value;
      const endDate = field('endDate').value;
      if (!startDate || !endDate) {
        alert('Choose both a check-in and a check-out date.');
        return;
      }
      if (endDate < startDate) {
        alert('The check-out date cannot be before the check-in date.');
        return;
      }

      const payload = {
        startDate,
        endDate,
        dropOffTime: field('dropOffTime').value || undefined,
        pickUpTime: field('pickUpTime').value || undefined,
      };
      if (field('unitId')?.value) payload.unitId = field('unitId').value;

      saveButton.disabled = true;
      saveButton.textContent = 'Saving…';
      let res;
      try {
        res = await fetch(apiUrl(`/api/bookings/${encodeURIComponent(booking.id)}/edit`), {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
      } catch {
        res = null;
      }
      if (!res || !res.ok) {
        // Form stays open so staff can pick another kennel or fix the dates.
        const { error } = res ? await res.json().catch(() => ({})) : {};
        alert(error || 'Could not save these changes. Please try again.');
        saveButton.disabled = false;
        saveButton.textContent = 'Save Changes';
        return;
      }

      const { oldTotal, newTotal, invoiceWarning, availabilityWarning } = await res.json();
      const notes = [];
      if (typeof oldTotal === 'number' && typeof newTotal === 'number' && oldTotal !== newTotal) {
        notes.push(`Stay total changed from ${money(oldTotal)} to ${money(newTotal)}.`);
      }
      if (invoiceWarning) notes.push(invoiceWarning);
      if (availabilityWarning) notes.push(availabilityWarning);
      if (notes.length) alert(`Booking updated. ${notes.join(' ')}`);

      close();
      if (onSaved) onSaved();
    });

    return { close };
  }

  window.openBookingEdit = openBookingEdit;
  window.openBookingPopup = openBookingPopup;
})();
