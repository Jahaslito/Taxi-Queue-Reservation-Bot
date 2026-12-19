// ─── Admin Login Activity Controller ─────────────────────────────────────────
// Every driver/admin login attempt (success + failure) with location and
// device. Search + filters + pagination all run server-side
// (GET /api/admin/login-events). Depends on: utils.js (esc) and the admin api()
// override in app.js. Super_admin only — the server 403's the insurance role,
// and the nav item sits in a group that body.role-insurance hides.

// ─── Formatters ───────────────────────────────────────────────────────────────
function leDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: 'numeric', minute: '2-digit', second: '2-digit',
    timeZone: 'America/Los_Angeles',
  });
}

const LE_REASON_LABELS = {
  unknown_account: 'Unknown account',
  bad_password:    'Wrong password',
  inactive:        'Account inactive',
  rate_limited:    'Rate limited',
  invalid_request: 'Invalid request',
  server_error:    'Server error',
  aborted:         'Client aborted',
};

// Country code → flag emoji (regional-indicator pair). T1 = Tor exit node.
function leFlag(cc) {
  if (!cc || !/^[A-Z]{2}$/.test(cc) || cc === 'T1') return '';
  return String.fromCodePoint(...[...cc].map(c => 0x1F1A5 + c.charCodeAt(0)));
}

function leLocation(e) {
  if (!e.country && !e.city && !e.region) {
    return '<span style="color:var(--muted);">Unknown</span>';
  }
  const country = e.country === 'T1' ? 'Tor' : (e.country || '');
  const place   = [e.city, e.region].filter(Boolean).join(', ');
  const coords  = (e.lat != null && e.lng != null) ? `${e.lat.toFixed(3)}, ${e.lng.toFixed(3)}` : '';
  const title   = [place, country, coords].filter(Boolean).join(' · ');
  return `<div style="font-size:13px;line-height:1.4;max-width:200px;" title="${esc(title)}">
            ${place ? `<div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(place)}</div>` : ''}
            <div style="color:var(--muted2);font-size:12px;">${leFlag(e.country)} ${esc(country)}</div>
          </div>`;
}

// Shorten a user agent to "Chrome 131 · macOS" style. Full string goes in the tooltip.
function leDevice(ua) {
  if (!ua) return { short: '—', full: '' };
  let browser = '';
  const m = (re) => { const r = ua.match(re); return r ? r[1] : null; };
  let v;
  if      ((v = m(/Edg(?:A|iOS)?\/(\d+)/)))       browser = `Edge ${v}`;
  else if ((v = m(/OPR\/(\d+)/)))                 browser = `Opera ${v}`;
  else if ((v = m(/SamsungBrowser\/(\d+)/)))      browser = `Samsung ${v}`;
  else if ((v = m(/CriOS\/(\d+)/)))               browser = `Chrome ${v}`;
  else if ((v = m(/FxiOS\/(\d+)/)))               browser = `Firefox ${v}`;
  else if ((v = m(/Firefox\/(\d+)/)))             browser = `Firefox ${v}`;
  else if ((v = m(/Chrome\/(\d+)/)))              browser = `Chrome ${v}`;
  else if (/Safari\//.test(ua) && (v = m(/Version\/(\d+(?:\.\d+)?)/))) browser = `Safari ${v}`;
  else if (/Safari\//.test(ua))                   browser = 'Safari';
  else if ((v = m(/^([\w.-]+)\/[\d.]+/)))         browser = v;              // curl/8.4, okhttp/4, …

  let os = '';
  if      ((v = m(/iPhone OS (\d+)/)))   os = `iOS ${v}`;
  else if ((v = m(/iPad.*OS (\d+)/)))    os = `iPadOS ${v}`;
  else if ((v = m(/Android (\d+)/)))     os = `Android ${v}`;
  else if (/Windows/.test(ua))           os = 'Windows';
  else if (/Mac OS X|Macintosh/.test(ua)) os = 'macOS';
  else if (/CrOS/.test(ua))              os = 'ChromeOS';
  else if (/Linux/.test(ua))             os = 'Linux';

  const short = [browser, os].filter(Boolean).join(' · ') || ua.slice(0, 40);
  return { short, full: ua };
}

function leAccount(e) {
  if (e.account_type === 'driver') {
    const typeLine = `Driver${e.driver_vehicle ? ` · <span class="mono">#${esc(e.driver_vehicle)}</span>` : ''}`;
    if (e.account_id && e.driver_name) {
      const key = e.driver_email || e.driver_vehicle || e.driver_name;
      return `<div><button type="button" class="le-account-link" data-search="${esc(key)}"
                style="background:none;border:none;padding:0;color:var(--teal);font:inherit;font-weight:600;cursor:pointer;text-align:left;"
                title="Show this driver on the Drivers page">${esc(e.driver_name)}</button></div>
              <div style="font-size:12px;color:var(--muted2);">${typeLine}</div>`;
    }
    if (e.account_id) {
      return `<div style="font-weight:600;">Driver #${esc(e.account_id)}</div><div style="font-size:12px;color:var(--muted2);">Driver · deleted</div>`;
    }
    return `<div style="color:var(--muted);">No match</div><div style="font-size:12px;color:var(--muted2);">Driver login</div>`;
  }
  if (e.account_id) {
    const name = e.admin_username || `Admin #${e.account_id}`;
    return `<div style="font-weight:600;">${esc(name)}</div><div style="font-size:12px;color:var(--muted2);">Admin</div>`;
  }
  return `<div style="color:var(--muted);">No match</div><div style="font-size:12px;color:var(--muted2);">Admin login</div>`;
}

// ─── State ──────────────────────────────────────────────────────────────────
let lePage = 1;
const LE_PER = 50;
let leCountriesFetchedAt = 0;   // refreshed at most once a minute
let leRequestSeq = 0;   // drop out-of-order responses when filters change quickly

function setLoginEventsPagination(total) {
  const bar     = document.getElementById('le-pagination');
  const info    = document.getElementById('le-page-info');
  const label   = document.getElementById('le-page-label');
  const prevBtn = document.getElementById('le-prev');
  const nextBtn = document.getElementById('le-next');
  const totalPages = Math.ceil(total / LE_PER) || 1;
  const from = Math.min((lePage - 1) * LE_PER + 1, total);
  const to   = Math.min(lePage * LE_PER, total);

  bar.style.display = total > 0 ? 'flex' : 'none';
  info.textContent  = total > 0 ? `Showing ${from}–${to} of ${total.toLocaleString('en-US')} attempt${total !== 1 ? 's' : ''}` : '';
  label.textContent = `Page ${lePage} of ${totalPages}`;
  prevBtn.disabled  = lePage <= 1;
  nextBtn.disabled  = lePage >= totalPages;
}

function renderLoginEventsSummary(s) {
  const box = document.getElementById('le-summary');
  if (!s || !s.total) { box.style.display = 'none'; return; }
  box.style.display = 'grid';
  document.getElementById('le-sum-total').textContent   = s.total.toLocaleString('en-US');
  document.getElementById('le-sum-success').textContent = s.succeeded.toLocaleString('en-US');
  document.getElementById('le-sum-failed').textContent  = s.failed.toLocaleString('en-US');
  document.getElementById('le-sum-ips').textContent     = s.unique_ips.toLocaleString('en-US');
}

// ─── Country dropdown (countries seen so far, most attempts first) ───────────
async function populateLoginEventCountries() {
  if (Date.now() - leCountriesFetchedAt < 60 * 1000) return;
  leCountriesFetchedAt = Date.now();
  try {
    const data = await api('/api/admin/login-events/countries');
    if (!data) return;
    const sel = document.getElementById('le-country');
    const current = sel.value;
    sel.querySelectorAll('option:not([value=""])').forEach(o => o.remove());
    (data.countries || []).forEach(({ country, attempts }) => {
      const opt = document.createElement('option');
      opt.value = country;
      const name = country === 'T1' ? 'Tor' : country;
      opt.textContent = `${leFlag(country)} ${name} (${attempts})`.trim();
      sel.appendChild(opt);
    });
    sel.value = current;
  } catch { leCountriesFetchedAt = 0; /* non-fatal — retry next load */ }
}

function loginEventsQuery() {
  const val = (id) => document.getElementById(id).value.trim();
  const params = new URLSearchParams();
  params.set('limit', LE_PER);
  params.set('offset', (lePage - 1) * LE_PER);
  const map = { q: 'le-search', result: 'le-result', type: 'le-type', reason: 'le-reason', country: 'le-country', from: 'le-from', to: 'le-to' };
  for (const [key, id] of Object.entries(map)) {
    const v = val(id);
    if (v) params.set(key, v);
  }
  return params.toString();
}

// ─── Load + render ────────────────────────────────────────────────────────────
async function loadLoginEvents(page) {
  if (page !== undefined) lePage = page;
  populateLoginEventCountries();

  const seq   = ++leRequestSeq;
  const tbody = document.getElementById('le-table-body');
  tbody.innerHTML = '<tr><td colspan="8" style="text-align:center;color:var(--muted2);padding:32px;"><span class="spinner"></span></td></tr>';
  document.getElementById('le-pagination').style.display = 'none';

  try {
    const data = await api(`/api/admin/login-events?${loginEventsQuery()}`);
    if (seq !== leRequestSeq) return;   // a newer request superseded this one
    if (!data) return;                  // 401 handled by api()

    renderLoginEventsSummary(data.summary);

    if (!data.events.length) {
      tbody.innerHTML = '<tr><td colspan="8"><div class="empty-state"><div class="icon">🔐</div>No login attempts match these filters</div></td></tr>';
      setLoginEventsPagination(0);
      return;
    }

    tbody.innerHTML = data.events.map(e => {
      const result = e.success
        ? '<span class="badge success"><span class="badge-dot"></span>Success</span>'
        : '<span class="badge failed"><span class="badge-dot"></span>Failed</span>';
      const reason = e.success
        ? '<span style="color:var(--muted);">—</span>'
        : `<span style="font-size:13px;">${esc(LE_REASON_LABELS[e.failure_reason] || e.failure_reason || 'Unknown')}</span>`;
      const dev = leDevice(e.user_agent);
      return `
        <tr>
          <td style="white-space:nowrap;font-size:13px;">${esc(leDateTime(e.created_at))}</td>
          <td>${result}</td>
          <td>${leAccount(e)}</td>
          <td style="max-width:220px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;" title="${esc(e.identifier || '')}"><span class="mono" style="font-size:12.5px;">${e.identifier ? esc(e.identifier) : '<span style="color:var(--muted);">—</span>'}</span></td>
          <td>${reason}</td>
          <td>${leLocation(e)}</td>
          <td><span class="mono" style="font-size:12.5px;white-space:nowrap;">${e.ip ? esc(e.ip) : '—'}</span></td>
          <td style="font-size:12.5px;color:var(--muted2);white-space:nowrap;max-width:200px;overflow:hidden;text-overflow:ellipsis;" title="${esc(dev.full)}">${esc(dev.short)}</td>
        </tr>`;
    }).join('');

    setLoginEventsPagination(data.total);
  } catch (err) {
    if (seq !== leRequestSeq) return;
    tbody.innerHTML = `<tr><td colspan="8" style="color:var(--red);text-align:center;padding:24px;">${esc(err.message)}</td></tr>`;
  }
}

function resetLoginEventFilters() {
  ['le-search', 'le-result', 'le-type', 'le-reason', 'le-country', 'le-from', 'le-to']
    .forEach(id => { document.getElementById(id).value = ''; });
  loadLoginEvents(1);
}

// ─── Event listeners ──────────────────────────────────────────────────────────
document.getElementById('le-prev').addEventListener('click', () => {
  if (lePage > 1) loadLoginEvents(lePage - 1);
});
document.getElementById('le-next').addEventListener('click', () => loadLoginEvents(lePage + 1));

let leSearchTimeout;
document.getElementById('le-search').addEventListener('input', () => {
  clearTimeout(leSearchTimeout);
  leSearchTimeout = setTimeout(() => loadLoginEvents(1), 300);
});

['le-result', 'le-type', 'le-reason', 'le-country', 'le-from', 'le-to'].forEach(id => {
  document.getElementById(id).addEventListener('change', () => loadLoginEvents(1));
});
document.getElementById('btn-filter-login-events').addEventListener('click', () => loadLoginEvents(1));
document.getElementById('btn-reset-login-events').addEventListener('click', resetLoginEventFilters);

// Clicking a driver's name jumps to the Drivers page, searched to that driver.
document.getElementById('le-table-body').addEventListener('click', (ev) => {
  const btn = ev.target.closest('.le-account-link');
  if (!btn) return;
  const search = document.getElementById('driver-search');
  if (search) search.value = btn.dataset.search || '';
  showPage('page-drivers');
});
