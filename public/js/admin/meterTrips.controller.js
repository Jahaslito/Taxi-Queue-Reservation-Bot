// ─── Admin Taxi-Meter Trips Controller ────────────────────────────────────────
// All-drivers, read-only view of completed Taxi Meter rides: search (driver /
// taxi # / address) + month + year filters, pagination, and an aggregate
// summary (trips, revenue, distance, waiting time) for the active filter.
// Depends on: utils.js (api, esc). Super_admin only — the server (admin router's
// restrictInsuranceRole) 403's the insurance role, so this never loads data for them.

// ─── Formatters ───────────────────────────────────────────────────────────────
function meterDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZone: 'America/Los_Angeles',
  });
}

function meterMoney(n) {
  const v = Number(n) || 0;
  return '$' + v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// Seconds → compact "1h 05m" / "12m" / "45s".
function meterDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  return `${m}m`;
}

function meterRoute(t) {
  const a = t.start_address ? esc(t.start_address) : '<span style="color:var(--muted);">Unknown start</span>';
  const b = t.end_address   ? esc(t.end_address)   : '<span style="color:var(--muted);">Unknown end</span>';
  return `<div style="font-size:12px;line-height:1.5;max-width:340px;">
            <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(t.start_address || '')}">▲ ${a}</div>
            <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;color:var(--muted2);" title="${esc(t.end_address || '')}">▼ ${b}</div>
          </div>`;
}

// ─── State ──────────────────────────────────────────────────────────────────
let meterPage = 1;
const METER_PER = 25;
let meterYearsLoaded = false;

function setMeterPagination(total) {
  const bar     = document.getElementById('meter-pagination');
  const info    = document.getElementById('meter-page-info');
  const label   = document.getElementById('meter-page-label');
  const prevBtn  = document.getElementById('meter-prev');
  const nextBtn  = document.getElementById('meter-next');
  const totalPages = Math.ceil(total / METER_PER) || 1;
  const from = Math.min((meterPage - 1) * METER_PER + 1, total);
  const to   = Math.min(meterPage * METER_PER, total);

  bar.style.display = total > 0 ? 'flex' : 'none';
  info.textContent  = total > 0 ? `Showing ${from}–${to} of ${total} trip${total !== 1 ? 's' : ''}` : '';
  label.textContent = `Page ${meterPage} of ${totalPages}`;
  prevBtn.disabled  = meterPage <= 1;
  nextBtn.disabled  = meterPage >= totalPages;
}

function renderMeterSummary(s) {
  const box = document.getElementById('meter-summary');
  if (!s || !s.trips) { box.style.display = 'none'; return; }
  box.style.display = 'grid';
  document.getElementById('meter-sum-trips').textContent   = s.trips.toLocaleString('en-US');
  document.getElementById('meter-sum-revenue').textContent = meterMoney(s.revenue);
  document.getElementById('meter-sum-miles').textContent   = (Number(s.billed_miles) || 0).toFixed(1);
  document.getElementById('meter-sum-miles-sub').textContent = `${(Number(s.total_miles) || 0).toFixed(1)} mi driven`;
  document.getElementById('meter-sum-waiting').textContent = meterDur(s.waiting_seconds);
}

// ─── Year dropdown (populated once from distinct trip years) ──────────────────
async function populateMeterYears() {
  if (meterYearsLoaded) return;
  try {
    const data = await api('/api/admin/meter/trips/years');
    if (!data) return;
    const sel = document.getElementById('meter-year');
    const current = sel.value;
    // Keep the static "All years" option, replace the rest.
    sel.querySelectorAll('option:not([value=""])').forEach(o => o.remove());
    (data.years || []).forEach(y => {
      const opt = document.createElement('option');
      opt.value = String(y);
      opt.textContent = String(y);
      sel.appendChild(opt);
    });
    sel.value = current;
    meterYearsLoaded = true;
  } catch { /* non-fatal — year filter just stays empty */ }
}

// ─── Load + render ────────────────────────────────────────────────────────────
async function loadMeterTrips(page) {
  if (page !== undefined) meterPage = page;
  populateMeterYears();

  const offset = (meterPage - 1) * METER_PER;
  const tbody  = document.getElementById('meter-table-body');
  tbody.innerHTML = '<tr><td colspan="7" style="text-align:center;color:var(--muted2);padding:32px;"><span class="spinner"></span></td></tr>';
  document.getElementById('meter-pagination').style.display = 'none';

  const q     = document.getElementById('meter-search').value.trim();
  const month = document.getElementById('meter-month').value;
  const year  = document.getElementById('meter-year').value;

  let url = `/api/admin/meter/trips?limit=${METER_PER}&offset=${offset}`;
  if (q)     url += `&q=${encodeURIComponent(q)}`;
  if (month) url += `&month=${month}`;
  if (year)  url += `&year=${year}`;

  try {
    const data = await api(url);
    if (!data) return; // 401 handled by api()

    renderMeterSummary(data.summary);

    if (!data.trips.length) {
      tbody.innerHTML = '<tr><td colspan="7"><div class="empty-state"><div class="icon">🚕</div>No trips found for the selected filters</div></td></tr>';
      setMeterPagination(0);
      return;
    }

    tbody.innerHTML = data.trips.map(t => {
      const billed = (Number(t.billed_miles) || 0).toFixed(2);
      const total  = (Number(t.total_miles)  || 0).toFixed(2);
      const distInner = billed === total
        ? `${billed} mi`
        : `${billed} mi<div style="font-size:11px;color:var(--muted2);">${total} mi driven</div>`;
      return `
        <tr>
          <td style="white-space:nowrap;">${esc(meterDateTime(t.ended_at))}</td>
          <td>
            <div style="font-weight:600;">${esc(t.driver_name || '—')}</div>
            <div style="font-size:12px;"><span class="mono">${esc(t.vehicle_number || '')}</span></div>
          </td>
          <td>${meterRoute(t)}</td>
          <td style="white-space:nowrap;">${distInner}</td>
          <td style="white-space:nowrap;">${t.waiting_seconds ? meterDur(t.waiting_seconds) : '—'}</td>
          <td style="white-space:nowrap;">${meterDur(t.duration_seconds)}</td>
          <td style="text-align:right;white-space:nowrap;font-weight:700;">
            ${meterMoney(t.fare_total)}
            ${t.airport_applied ? '<div style="font-size:11px;color:var(--muted2);font-weight:400;">incl. airport fee</div>' : ''}
          </td>
        </tr>`;
    }).join('');

    setMeterPagination(data.total);
  } catch (err) {
    tbody.innerHTML = `<tr><td colspan="7" style="color:var(--red);text-align:center;padding:24px;">${esc(err.message)}</td></tr>`;
  }
}

// ─── Event listeners ──────────────────────────────────────────────────────────
document.getElementById('meter-prev').addEventListener('click', () => {
  if (meterPage > 1) loadMeterTrips(meterPage - 1);
});
document.getElementById('meter-next').addEventListener('click', () => {
  loadMeterTrips(meterPage + 1);
});

let meterSearchTimeout;
document.getElementById('meter-search').addEventListener('input', () => {
  clearTimeout(meterSearchTimeout);
  meterSearchTimeout = setTimeout(() => loadMeterTrips(1), 300);
});

document.getElementById('btn-filter-meter').addEventListener('click', () => loadMeterTrips(1));
document.getElementById('meter-month').addEventListener('change', () => loadMeterTrips(1));
document.getElementById('meter-year').addEventListener('change',  () => loadMeterTrips(1));

// ─── Rates of fare (admin-managed; drivers read these) ─────────────────────────
function setMeterRateInputs(r) {
  if (!r) return;
  const set = (id, v) => { const el = document.getElementById(id); if (el && v != null) el.value = v; };
  set('rate-base',        r.baseFare);
  set('rate-permile',     r.perMile);
  set('rate-perhour',     r.perHour);
  set('rate-airport',     r.airportFee);
  set('rate-flat-amount', r.flatRateAmount);
  set('rate-flat-miles',  r.flatRateMiles);
  const upd = document.getElementById('meter-rates-updated');
  if (upd) upd.textContent = r.updatedAt ? ('Last updated ' + meterDateTime(r.updatedAt)) : '';
}

async function loadMeterRates() {
  const statusEl = document.getElementById('meter-rates-status');
  try {
    const r = await api('/api/admin/meter/rates');
    if (r) setMeterRateInputs(r);
  } catch (err) {
    if (statusEl) { statusEl.textContent = err.message; statusEl.style.color = 'var(--red)'; }
  }
}

async function saveMeterRates() {
  const btn      = document.getElementById('btn-save-rates');
  const statusEl = document.getElementById('meter-rates-status');
  const num = (id) => { const v = parseFloat(document.getElementById(id).value); return Number.isFinite(v) ? v : undefined; };
  const body = {
    baseFare:       num('rate-base'),
    perMile:        num('rate-permile'),
    perHour:        num('rate-perhour'),
    airportFee:     num('rate-airport'),
    flatRateAmount: num('rate-flat-amount'),
    flatRateMiles:  num('rate-flat-miles'),
  };
  if (statusEl) statusEl.textContent = '';
  if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
  try {
    const r = await api('/api/admin/meter/rates', { method: 'PUT', body: JSON.stringify(body) });
    if (r) {
      setMeterRateInputs(r);
      if (statusEl) { statusEl.textContent = '✓ Saved — drivers’ meters will pick these up.'; statusEl.style.color = 'var(--green)'; }
    }
  } catch (err) {
    if (statusEl) { statusEl.textContent = err.message || 'Could not save rates.'; statusEl.style.color = 'var(--red)'; }
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = 'Save rates'; }
  }
}

document.getElementById('btn-save-rates') &&
  document.getElementById('btn-save-rates').addEventListener('click', saveMeterRates);
