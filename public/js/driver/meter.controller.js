// ─── Taxi Meter controller ─────────────────────────────────────────────────────
// A GPS-driven taxi meter (a "Soft Meter" / taximeter) for taxicab drivers.
//
// Regulatory basis — San Diego MTS Codified Ordinance No. 11
// (as amended through Dec 8, 2022):
//
//   §1.1(ii)(2)  A Soft Meter is a taximeter provided through a phone/tablet that
//                uses GPS (or on-board diagnostics) to calculate distance & rates.
//   §2.2(e)(2)   A Soft Meter must carry a certificate of approval from the
//                California Dept. of Food & Agriculture, Division of Measurement
//                Standards to be LEGALLY operated. (A software build alone does not
//                satisfy this — it is a certification step the operator applies for.)
//   §2.2(e)(3)   The fare is a COMBINATION of mileage and time — but not both at
//                once. The fare mechanism is actuated by the MILEAGE mechanism
//                whenever the vehicle moves at a speed where the mileage-revenue
//                rate >= the time rate, and by the TIME mechanism whenever it is
//                slower than that, or not in motion.
//   §2.2(e)(4)   "Waiting time" = all time the hired cab is not moving, or moving
//                slow enough that the time rate exceeds the mileage rate.
//   §2.2(b)      An Airport Access Fee may be added ONLY on trips originating at the
//                airport, and must be shown on the meter (never requested verbally).
//   §2.2(h)/(i)  Never charge more than the MTS-approved maximum rates.
//
// Implementation of the switchover (§2.2(e)(3)/(4)):
//   switchover speed Vs (mph) = perHour / perMile
//     → perMile * Vs(mph) == perHour   (mileage $/hr == waiting $/hr)
//   Each 1-second tick, while RECORDING:
//     • speed >= Vs  → bill the real distance moved this tick  (mileage mode)
//     • speed <  Vs  → bill the elapsed time this tick         (waiting mode)
//   So distance and time are never double-counted — exactly one accrues per tick.
//
//   fare = baseFare + chargedMiles*perMile + (waitingSec/3600)*perHour + extraFees
// ────────────────────────────────────────────────────────────────────────────────

(function () {
  'use strict';

  const STORE_KEY = 'sanqueue_meter_v1';
  const TRIPS_KEY = 'sanqueue_meter_trips_v1'; // local trip cache (offline-first)
  const MAX_LOCAL_TRIPS = 200;                 // cap the on-device cache
  const MI_PER_M  = 1 / 1609.344;      // metres → miles
  const MPH_PER_MS = 2.2369362920544;  // metres/second → mph
  const ACC_MAX_M = 65;                // ignore fixes less accurate than this (metres)
  const STOP_MPH  = 1.5;               // at/below this the car is "stopped" → no distance

  // MTS-approved MAXIMUM rate of fare (§2.2(h)): a taxicab may charge AT OR BELOW
  // these, never above. Values are the 2026 MTS maximums for a standard taxicab.
  // Rates entered on the meter are clamped to these ceilings before a ride starts.
  const MTS_MAX = {
    baseFare:   4.00,   // flag drop
    perMile:    4.30,   // per mile
    perHour:   34.00,   // waiting time $/hr
    airportFee: 2.98,   // §2.2(b) Airport Access Fee (pass-through surcharge)
  };

  // ─── State ──────────────────────────────────────────────────────────────────
  const meter = {
    status: 'idle',        // idle | recording | paused | ended

    // Rates (editable while idle; locked once a ride starts). May not exceed the
    // MTS-approved maximum rate of fare (§2.2(h)). Defaults below are the 2026 MTS
    // maximums for a standard (non-POS) taxicab. Waiting time is billed per HOUR,
    // matching MTS's published schedule.
    baseFare:  4.00,       // flag drop        (2026 MTS max, standard)
    perMile:   4.30,       // per mile         (2026 MTS max, standard)
    perHour:   34.00,      // waiting time $/hr (2026 MTS max, standard)
    airportFee: 2.98,      // §2.2(b) Airport Access Fee (SAN surcharge, pass-through)

    // Accruals
    chargedMiles: 0,       // billable distance (mileage-mode only)
    totalMiles:   0,       // odometer — all movement, charged or not
    waitingSec:   0,       // billable time (waiting-mode only)
    extraFees:    0,       // Add-$1 fees + airport fee
    airportApplied: false,

    startedAt: null,

    // Live telemetry (not persisted as truth, just display)
    speedMph: 0,
    _pendingMiles: 0,      // real GPS distance buffered since last tick
    lastFix: null,         // { lat, lon, t } — most recent fix (trip end point)
    startFix: null,        // { lat, lon, t } — first fix of the ride (trip start point)

    // Test mode (simulate GPS without driving)
    testMode: false,
    testSpeed: 0,          // mph

    // runtime handles (never persisted)
    _tickTimer: null,
    _lastTick: 0,
    _watchId: null,
    _wakeLock: null,       // Screen Wake Lock sentinel (keeps the screen on mid-trip)
    _hiddenAt: 0,          // when the tab was backgrounded mid-ride (0 = visible)
    _hiddenWaiting: false, // were we below the switchover speed when backgrounded?
    _gpsState: 'off',      // off | acquiring | live | denied | unsupported | insecure
    _locGranted: false,    // has location permission been granted this session?
    _onLocGranted: null,   // callback to run once permission is granted
  };

  let wired = false;

  // History view state — server-paginated + filtered, with a client-side merge of
  // any local-only trips (test trips + not-yet-synced trips) on the first page.
  const hist = {
    q: '', month: '', year: '',   // active filters
    limit: 20, offset: 0,          // offset = server rows already consumed
    items: [],                     // what's currently rendered
    serverTotal: 0,                // total matching rows on the server
    serverOk: true,                // was the last server fetch reachable?
    knownTotal: 0,                 // for the button badge
    loading: false,
    yearsLoaded: false,
  };

  // ─── Math ─────────────────────────────────────────────────────────────────
  function switchoverMph() {
    if (!(meter.perMile > 0)) return Infinity; // all-time billing if no mileage rate
    // Speed where mileage revenue ($/hr) equals the waiting rate ($/hr):
    //   perMile * Vs(mph) == perHour  →  Vs = perHour / perMile
    return meter.perHour / meter.perMile;
  }

  // The cost breakdown — single source of truth for the live display AND the
  // saved trip record, so a receipt always matches what the meter showed.
  function fareBreakdown() {
    const flag    = meter.status === 'idle' ? 0 : meter.baseFare;
    const mileage = meter.chargedMiles * meter.perMile;
    const time    = (meter.waitingSec / 3600) * meter.perHour;
    const fees    = meter.extraFees;
    return { flag, mileage, time, fees, total: flag + mileage + time + fees };
  }

  function currentFare() {
    return fareBreakdown().total;
  }

  function haversineMiles(lat1, lon1, lat2, lon2) {
    const R = 3958.7613; // earth radius, miles
    const toRad = d => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2
            + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  // ─── The fare clock — one tick = one allocation (distance OR time) ───────────
  function tick() {
    if (meter.status !== 'recording') return;

    // While the tab is backgrounded, suspend accrual entirely (any throttled
    // ticks the browser still fires would otherwise double-count the gap). We
    // leave _lastTick frozen so the visibilitychange handler can credit the
    // whole elapsed span once, from real timestamps, when the driver returns.
    if (document.hidden) return;

    const now = Date.now();
    let dt = (now - meter._lastTick) / 1000; // seconds
    meter._lastTick = now;
    if (!(dt > 0)) return;
    if (dt > 10) dt = 10; // guard against a throttle gap with no visibility event

    let speed, dist;
    if (meter.testMode) {
      speed = meter.testSpeed;
      dist  = speed * (dt / 3600);           // simulated distance this tick
    } else {
      speed = meter.speedMph;
      dist  = meter._pendingMiles;           // real GPS distance since last tick
      meter._pendingMiles = 0;
    }

    meter.speedMph = speed;                   // keep the display in sync (test + GPS)
    meter.totalMiles += dist;

    if (speed >= switchoverMph()) {
      meter.chargedMiles += dist;            // mileage mode  (§2.2(e)(3))
    } else {
      meter.waitingSec   += dt;              // waiting mode  (§2.2(e)(4))
    }

    persist();
    render();
  }

  // ─── GPS ─────────────────────────────────────────────────────────────────
  function startGps() {
    if (meter.testMode) { meter._gpsState = 'off'; return; }
    if (!('geolocation' in navigator)) { meter._gpsState = 'unsupported'; render(); return; }
    // Geolocation only works in a secure context (HTTPS, or localhost). On plain
    // http the browser silently blocks it — surface a clear reason instead.
    if (!window.isSecureContext) { meter._gpsState = 'insecure'; render(); return; }
    if (meter._watchId != null) return;
    meter._gpsState = 'acquiring';
    meter.lastFix = null;
    meter._watchId = navigator.geolocation.watchPosition(onPosition, onGpsError, {
      enableHighAccuracy: true,
      maximumAge: 1000,
      timeout: 15000,
    });
    render();
  }

  function stopGps() {
    if (meter._watchId != null) {
      navigator.geolocation.clearWatch(meter._watchId);
      meter._watchId = null;
    }
  }

  // Keep the screen awake during a ride. When a phone screen sleeps, the browser
  // suspends watchPosition and distance stops accruing — the #1 real-world stall.
  async function acquireWakeLock() {
    try {
      if ('wakeLock' in navigator && navigator.wakeLock && !meter._wakeLock) {
        meter._wakeLock = await navigator.wakeLock.request('screen');
        meter._wakeLock.addEventListener('release', () => { meter._wakeLock = null; });
      }
    } catch (_) { /* lock may be refused (low battery, no permission) — non-fatal */ }
  }
  function releaseWakeLock() {
    try { if (meter._wakeLock) meter._wakeLock.release(); } catch (_) {}
    meter._wakeLock = null;
  }

  // ─── Location permission gate ────────────────────────────────────────────────
  // The meter is useless without GPS, so a fresh ride must have location access.
  // We show a blocking modal that stays until permission is granted (or cancelled).
  function ensureLocationPermission(onGranted) {
    if (!('geolocation' in navigator)) {
      meter._gpsState = 'unsupported'; render();
      showToast('This device has no GPS, so the meter cannot measure distance.', 'error', 6000);
      return;
    }
    if (!window.isSecureContext) { meter._onLocGranted = onGranted; openLocModal('insecure'); return; }
    if (meter._locGranted) { onGranted(); return; }   // already granted this session

    meter._onLocGranted = onGranted;
    // Only use the Permissions API to detect an ALREADY-granted state (skip the
    // modal). Never open the "blocked" screen from it: iOS Safari's query is
    // unreliable and can wrongly report 'denied', which would stop us from ever
    // showing a real prompt. Always let the button make an actual request.
    if (navigator.permissions && navigator.permissions.query) {
      navigator.permissions.query({ name: 'geolocation' })
        .then(st => { if (st.state === 'granted') { meter._locGranted = true; runLocGranted(); } else openLocModal('prompt'); })
        .catch(() => openLocModal('prompt'));
    } else {
      openLocModal('prompt');   // Safari/iOS: no Permissions API → ask via the button
    }
  }

  function runLocGranted() {
    const cb = meter._onLocGranted; meter._onLocGranted = null;
    closeLocModal();
    if (cb) cb();
  }

  // The actual permission request — MUST run inside a user gesture (the button
  // tap) so mobile browsers reliably show the OS prompt.
  function requestLocationNow() {
    setLocBusy();
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        meter._locGranted = true;
        meter.lastFix = { lat: pos.coords.latitude, lon: pos.coords.longitude, t: pos.timestamp || Date.now() };
        meter._gpsState = 'live';
        runLocGranted();
      },
      (err) => {
        const code = err && typeof err.code === 'number' ? err.code : '?';
        meter._lastGeoErr = 'code ' + code + (err && err.message ? ' — ' + err.message : '');
        openLocModal(code === 1 ? 'denied' : 'unavailable');
      },
      { enableHighAccuracy: true, timeout: 20000, maximumAge: 0 }
    );
  }

  const LOC_MODAL_TEXT = {
    prompt: {
      title: 'Location access needed',
      msg: 'The meter uses your phone’s GPS to measure how far you drive. Tap <b>Enable Location</b>, then choose <b>Allow</b> when your browser asks.',
      btn: 'Enable Location',
    },
    denied: {
      title: 'Location is blocked',
      msg: 'Location is turned off for this site, so the meter can’t track distance. Allow it, then tap <b>Try Again</b>.<br><br><span style="font-size:12.5px;">On iPhone (Safari): tap <b>“aA”</b> in the address bar → <b>Website Settings</b> → <b>Location</b> → <b>Allow</b>, and check <b>Settings › Privacy → Location Services</b> is on. On Android (Chrome): tap the <b>🔒</b> → <b>Permissions</b> → <b>Location</b> → <b>Allow</b>.</span>',
      btn: 'Try Again',
    },
    unavailable: {
      title: 'Can’t get a GPS fix',
      msg: 'Your location couldn’t be read. Make sure <b>Location Services</b> are on and you have a clear view of the sky, then tap <b>Try Again</b>.',
      btn: 'Try Again',
    },
    insecure: {
      title: 'Secure connection needed',
      msg: 'GPS only works over a secure (HTTPS) connection. Open the meter from your secure app URL and try again.',
      btn: '',
    },
  };

  function ensureLocModalDom() {
    if (document.getElementById('meter-loc-modal')) return;
    const el = document.createElement('div');
    el.className = 'modal-overlay';
    el.id = 'meter-loc-modal';
    el.style.zIndex = '1000';
    el.innerHTML =
      '<div class="modal" style="max-width:420px;text-align:center;">' +
        '<div style="font-size:42px;line-height:1;margin-bottom:8px;">📍</div>' +
        '<h2 id="meter-loc-title" style="font-size:20px;margin:0 0 12px;"></h2>' +
        '<p id="meter-loc-msg" style="color:var(--muted);font-size:14px;line-height:1.55;margin:0 0 22px;"></p>' +
        '<button class="btn btn-primary" id="meter-loc-enable">Enable Location</button>' +
      '</div>';
    document.body.appendChild(el);
    document.getElementById('meter-loc-enable').addEventListener('click', requestLocationNow);
  }

  function openLocModal(state) {
    ensureLocModalDom();
    const t = LOC_MODAL_TEXT[state] || LOC_MODAL_TEXT.prompt;
    const title = document.getElementById('meter-loc-title');
    const msg   = document.getElementById('meter-loc-msg');
    const btn   = document.getElementById('meter-loc-enable');
    if (title) title.textContent = t.title;
    if (msg) {
      let html = t.msg;
      if (meter._lastGeoErr && (state === 'denied' || state === 'unavailable')) {
        html += '<br><br><span style="font-size:11px;color:var(--muted);">Diagnostic: ' + esc(meter._lastGeoErr)
              + ' · private browsing & content blockers also block GPS.</span>';
      }
      msg.innerHTML = html;
    }
    if (btn) {
      btn.disabled = false;
      btn.textContent = t.btn || 'Enable Location';
      btn.style.display = t.btn ? '' : 'none';
    }
    document.getElementById('meter-loc-modal').classList.add('open');
  }

  function setLocBusy() {
    const btn = document.getElementById('meter-loc-enable');
    if (btn) { btn.disabled = true; btn.textContent = 'Requesting…'; }
  }

  function closeLocModal() {
    const m = document.getElementById('meter-loc-modal');
    if (m) m.classList.remove('open');
  }

  function onPosition(pos) {
    const { latitude, longitude, speed, accuracy } = pos.coords;
    const t = pos.timestamp || Date.now();
    meter._gpsState = 'live';
    meter._locGranted = true;                    // a fix means permission is granted

    const accM = (typeof accuracy === 'number' && accuracy >= 0) ? accuracy : 9999;
    const gpsSpeedMph = (typeof speed === 'number' && speed >= 0) ? speed * MPH_PER_MS : null;

    // Drop low-quality fixes entirely: don't bill distance and don't move the
    // anchor, so the next good fix measures from the last trustworthy point.
    // (A loose fix can sit 50–150 m away and would otherwise fake distance.)
    if (accM > ACC_MAX_M) {
      if (gpsSpeedMph != null) meter.speedMph = gpsSpeedMph;
      render();
      return;
    }

    if (meter.lastFix) {
      const dtSec = (t - meter.lastFix.t) / 1000;
      if (dtSec > 0) {
        let stepMiles = haversineMiles(meter.lastFix.lat, meter.lastFix.lon, latitude, longitude);

        // Prefer the receiver's own (Doppler) speed; otherwise derive from distance.
        let spd = gpsSpeedMph != null ? gpsSpeedMph : stepMiles / (dtSec / 3600);

        // Accuracy-aware noise / drift / glitch filters.
        const accMiles = accM * MI_PER_M;
        if (stepMiles < accMiles) stepMiles = 0;                          // inside this fix's error → no real move
        if (gpsSpeedMph != null && gpsSpeedMph < STOP_MPH) stepMiles = 0; // chip says we're stopped → kill wander
        if (spd > 120) { spd = meter.speedMph; stepMiles = 0; }           // teleport / glitch → ignore

        meter.speedMph = spd;
        if (meter.status === 'recording') meter._pendingMiles += stepMiles;
      }
    }
    meter.lastFix = { lat: latitude, lon: longitude, t };
    // First fix of the ride → remember it as the trip's start point.
    if (!meter.startFix && meter.status === 'recording') {
      meter.startFix = { lat: latitude, lon: longitude, t };
    }
    render();
  }

  function onGpsError(err) {
    if (err && err.code === 1) {            // PERMISSION_DENIED
      meter._gpsState = 'denied';
      if (meter.status === 'recording' && !meter.testMode) {
        showToast('Location permission is required for the meter to track distance.', 'error', 5000);
      }
    } else {
      meter._gpsState = 'acquiring';
    }
    render();
  }

  // ─── Lifecycle ──────────────────────────────────────────────────────────────
  function startClock() {
    if (meter._tickTimer) return;
    meter._lastTick = Date.now();
    meter._tickTimer = setInterval(tick, 1000);
  }
  function stopClock() {
    if (meter._tickTimer) { clearInterval(meter._tickTimer); meter._tickTimer = null; }
  }

  function readRatesFromInputs() {
    // Read a rate, clamp it to [0, MTS max]. A rate may never exceed the
    // MTS-approved maximum (§2.2(h)); anything higher is capped at the ceiling.
    const num = (id, fallback, max) => {
      const el = document.getElementById(id);
      const v = el ? parseFloat(el.value) : NaN;
      if (!(Number.isFinite(v) && v >= 0)) return fallback;
      return max != null ? Math.min(v, max) : v;
    };
    meter.baseFare   = num('m-base',    meter.baseFare,   MTS_MAX.baseFare);
    meter.perMile    = num('m-permile', meter.perMile,    MTS_MAX.perMile);
    meter.perHour    = num('m-perhour', meter.perHour,    MTS_MAX.perHour);
    meter.airportFee = num('m-airport-fee', meter.airportFee, MTS_MAX.airportFee);

    // Reflect any clamp back into the inputs so the driver sees the capped value.
    const set = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = val.toFixed(2);
    };
    set('m-base', meter.baseFare);
    set('m-permile', meter.perMile);
    set('m-perhour', meter.perHour);
    set('m-airport-fee', meter.airportFee);
  }

  // Gate: the meter may not run without location (it has no other distance source).
  function startMeter() {
    if (meter.status === 'recording') return;
    if (meter.testMode) { beginMeter(); return; }
    ensureLocationPermission(beginMeter);
  }

  function beginMeter() {
    if (meter.status === 'recording') return;

    if (meter.status === 'paused') {         // Resume
      meter.status = 'recording';
    } else {                                 // Fresh ride — flag drop (§2.2(e))
      readRatesFromInputs();
      meter.chargedMiles = 0;
      meter.totalMiles   = 0;
      meter.waitingSec   = 0;
      meter.extraFees    = 0;
      meter.airportApplied = false;
      meter._pendingMiles = 0;
      meter.startedAt = Date.now();
      meter.startFix = null;
      meter.status = 'recording';
    }

    meter.lastFix = null;
    startGps();
    startClock();
    acquireWakeLock();
    persist();
    render();
  }

  function pauseMeter() {
    if (meter.status !== 'recording') return;
    meter.status = 'paused';
    stopClock();
    stopGps();
    releaseWakeLock();
    meter.speedMph = 0;
    persist();
    render();
  }

  function endMeter() {
    if (meter.status !== 'recording' && meter.status !== 'paused') return;
    meter.status = 'ended';
    stopClock();
    stopGps();
    releaseWakeLock();
    meter.speedMph = 0;
    recordTrip();     // save the finished trip to history (local + server sync)
    persist();
    render();
  }

  function resetMeter() {
    stopClock();
    stopGps();
    releaseWakeLock();
    meter.status = 'idle';
    meter.chargedMiles = 0;
    meter.totalMiles   = 0;
    meter.waitingSec   = 0;
    meter.extraFees    = 0;
    meter.airportApplied = false;
    meter._pendingMiles = 0;
    meter.speedMph = 0;
    meter.startedAt = null;
    meter.lastFix = null;
    meter._gpsState = 'off';
    persist();
    render();
  }

  function toggleAirportFee() {
    if (meter.status !== 'recording' && meter.status !== 'paused') return;
    readRatesFromInputs();
    if (meter.airportApplied) {
      meter.extraFees = Math.max(0, meter.extraFees - meter.airportFee);
      meter.airportApplied = false;
    } else {
      meter.extraFees += meter.airportFee;
      meter.airportApplied = true;
    }
    persist();
    render();
  }

  function setTestMode(on) {
    // Only changeable before a ride starts.
    if (meter.status !== 'idle') return;
    meter.testMode = !!on;
    meter._gpsState = 'off';
    persist();
    render();
  }

  // ─── Persistence (survive reloads / tab switches) ─────────────────────────────
  function persist() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify({
        status: meter.status,
        baseFare: meter.baseFare, perMile: meter.perMile,
        perHour: meter.perHour, airportFee: meter.airportFee,
        chargedMiles: meter.chargedMiles, totalMiles: meter.totalMiles,
        waitingSec: meter.waitingSec, extraFees: meter.extraFees,
        airportApplied: meter.airportApplied, startedAt: meter.startedAt,
        testMode: meter.testMode, testSpeed: meter.testSpeed,
      }));
    } catch { /* storage full / disabled — meter still works in-memory */ }
  }

  function restore() {
    let saved;
    try { saved = JSON.parse(localStorage.getItem(STORE_KEY) || 'null'); } catch { saved = null; }
    if (!saved) return;
    Object.assign(meter, {
      status: saved.status || 'idle',
      baseFare: saved.baseFare ?? meter.baseFare,
      perMile: saved.perMile ?? meter.perMile,
      perHour: saved.perHour ?? meter.perHour,
      airportFee: saved.airportFee ?? meter.airportFee,
      chargedMiles: saved.chargedMiles || 0,
      totalMiles: saved.totalMiles || 0,
      waitingSec: saved.waitingSec || 0,
      extraFees: saved.extraFees || 0,
      airportApplied: !!saved.airportApplied,
      startedAt: saved.startedAt || null,
      testMode: !!saved.testMode,
      testSpeed: saved.testSpeed || 0,
    });
    // A ride that was recording when the app closed resumes cleanly; we do NOT
    // bill the elapsed offline time (ambiguous whether the cab was still hired).
    if (meter.status === 'recording') { startGps(); startClock(); }
  }

  // ─── Rendering ──────────────────────────────────────────────────────────────
  const money = n => '$' + (Number(n) || 0).toFixed(2);
  const $ = id => document.getElementById(id);

  function render() {
    if (!$('view-meter')) return;

    const fare = currentFare();
    const vs = switchoverMph();
    const recording = meter.status === 'recording';
    const paused = meter.status === 'paused';
    const ended = meter.status === 'ended';
    const idle = meter.status === 'idle';
    const live = recording || paused || ended;

    // Headline
    if ($('m-total'))    $('m-total').textContent = money(fare);
    if ($('m-distance')) $('m-distance').textContent = meter.totalMiles.toFixed(2);
    if ($('m-waiting'))  $('m-waiting').textContent = (meter.waitingSec / 60).toFixed(1);
    if ($('m-fees'))     $('m-fees').textContent = money(meter.extraFees);

    // Status pill
    const statusMap = {
      idle:      { t: 'Ready',     c: 'badge-pending' },
      recording: { t: 'Recording', c: 'badge-success' },
      paused:    { t: 'Paused',    c: 'badge-pending' },
      ended:     { t: 'Trip ended',c: 'badge-failed'  },
    };
    const s = statusMap[meter.status] || statusMap.idle;
    if ($('m-status')) $('m-status').textContent = s.t;
    if ($('m-status-pill')) $('m-status-pill').className = 'status-badge ' + s.c;

    // Fare breakdown
    if ($('m-breakdown')) {
      $('m-breakdown').innerHTML = idle ? 'Press Start to drop the flag.'
        : [
            'Flag ' + money(meter.baseFare),
            'Mileage ' + money(meter.chargedMiles * meter.perMile)
              + ' <span style="color:var(--muted)">(' + meter.chargedMiles.toFixed(2) + ' mi billed)</span>',
            'Time ' + money((meter.waitingSec / 3600) * meter.perHour)
              + ' <span style="color:var(--muted)">(' + (meter.waitingSec / 60).toFixed(2) + ' min)</span>',
            meter.extraFees > 0 ? 'Fees ' + money(meter.extraFees) : null,
          ].filter(Boolean).join('&nbsp; · &nbsp;');
    }

    // Live telemetry row
    if ($('m-speed')) $('m-speed').textContent = (recording ? meter.speedMph : 0).toFixed(0);
    if ($('m-switchover')) {
      $('m-switchover').textContent = Number.isFinite(vs) ? vs.toFixed(1) + ' mph' : '—';
    }
    if ($('m-mode')) {
      let mode = '—';
      if (recording) mode = meter.speedMph >= vs ? 'Billing distance' : 'Billing time';
      $('m-mode').textContent = mode;
    }

    // GPS status
    if ($('m-gps')) {
      const map = {
        off: meter.testMode ? 'Test mode' : '—',
        acquiring: 'Acquiring GPS…',
        live: 'GPS live',
        denied: 'GPS denied',
        unsupported: 'No GPS',
        insecure: 'Needs HTTPS',
      };
      $('m-gps').textContent = map[meter._gpsState] || '—';
      $('m-gps').style.color =
        meter._gpsState === 'live' ? 'var(--green)' :
        (meter._gpsState === 'denied' || meter._gpsState === 'unsupported' || meter._gpsState === 'insecure') ? 'var(--red)' :
        'var(--muted)';
    }

    // Buttons
    const startBtn = $('m-btn-start');
    if (startBtn) {
      startBtn.textContent = paused ? 'Resume Meter' : 'Start Meter';
      startBtn.disabled = recording || ended;
    }
    if ($('m-btn-pause'))   $('m-btn-pause').disabled   = !recording;
    if ($('m-btn-end'))     $('m-btn-end').disabled     = !(recording || paused);
    if ($('m-btn-reset'))   $('m-btn-reset').style.display = ended ? '' : 'none';

    // Airport fee toggle
    if ($('m-btn-airport')) {
      $('m-btn-airport').disabled = !live || ended;
      $('m-btn-airport').classList.toggle('active', meter.airportApplied);
      $('m-btn-airport').textContent = meter.airportApplied
        ? '✓ Airport Access Fee (' + money(meter.airportFee) + ')'
        : 'Add Airport Access Fee';
    }

    // Rate inputs — locked once a ride is underway
    ['m-base', 'm-permile', 'm-perhour', 'm-airport-fee'].forEach(id => {
      const el = $(id);
      if (el) el.disabled = !idle;
    });

    // Test-mode controls
    if ($('m-test-toggle')) $('m-test-toggle').checked = meter.testMode;
    if ($('m-test-toggle')) $('m-test-toggle').disabled = !idle;
    if ($('m-test-panel'))  $('m-test-panel').style.display = meter.testMode ? '' : 'none';
    if ($('m-test-speed'))  $('m-test-speed').value = meter.testSpeed;
    if ($('m-test-speed-val')) $('m-test-speed-val').textContent = meter.testSpeed.toFixed(0) + ' mph';
  }

  // ─── Trip history (record on End, local-first with server sync) ───────────────
  const round2 = v => Math.round((Number(v) || 0) * 100) / 100;
  const round3 = v => Math.round((Number(v) || 0) * 1000) / 1000;
  const miles  = v => (Number(v) || 0).toFixed(2);

  function makeTripId() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
  }

  // Build a trip record from the just-ended ride and store it. Real (GPS) trips
  // are queued for server sync; test-mode trips stay on the device only (badged
  // "TEST") so they never pollute the server fare records.
  function recordTrip() {
    const bd = fareBreakdown();
    const now = Date.now();
    const started = meter.startedAt || now;
    const trip = {
      client_trip_id:   makeTripId(),
      started_at:       new Date(started).toISOString(),
      ended_at:         new Date(now).toISOString(),
      duration_seconds: Math.max(0, Math.round((now - started) / 1000)),
      total_miles:      round3(meter.totalMiles),
      billed_miles:     round3(meter.chargedMiles),
      waiting_seconds:  Math.round(meter.waitingSec),
      start_lat: meter.startFix ? meter.startFix.lat : null,
      start_lng: meter.startFix ? meter.startFix.lon : null,
      end_lat:   meter.lastFix  ? meter.lastFix.lat  : null,
      end_lng:   meter.lastFix  ? meter.lastFix.lon  : null,
      start_address: null,
      end_address:   null,
      base_fare: meter.baseFare, per_mile: meter.perMile,
      per_hour: meter.perHour, airport_fee: meter.airportFee,
      airport_applied: meter.airportApplied,
      fare_flag:    round2(bd.flag),
      fare_mileage: round2(bd.mileage),
      fare_time:    round2(bd.time),
      fare_fees:    round2(bd.fees),
      fare_total:   round2(bd.total),
      _test:   meter.testMode,
      _synced: false,
    };
    saveTripLocal(trip);
    if (!trip._test) syncTrips();
  }

  function loadLocalTrips() {
    try { return JSON.parse(localStorage.getItem(TRIPS_KEY) || '[]') || []; } catch { return []; }
  }
  function saveLocalTrips(arr) {
    try { localStorage.setItem(TRIPS_KEY, JSON.stringify(arr.slice(0, MAX_LOCAL_TRIPS))); } catch { /* ignore */ }
  }
  function saveTripLocal(trip) {
    const arr = loadLocalTrips();
    arr.unshift(trip);
    saveLocalTrips(arr);
    hist.knownTotal += 1;             // optimistic; reconciled by refreshTripCount
    updateHistoryButton();
    if (isHistoryOpen()) loadHistoryPage(true);
  }

  // Strip client-only bookkeeping before sending to the server.
  function tripPayload(t) {
    const { _test, _synced, server_id, id, created_at, start_address, end_address, ...rest } = t;
    return rest;
  }

  async function syncTrips() {
    if (typeof api !== 'function') return;
    const arr = loadLocalTrips();
    let changed = false;
    for (const t of arr) {
      if (t._synced || t._test) continue;
      try {
        const saved = await api('/api/driver/meter/trips', {
          method: 'POST', body: JSON.stringify(tripPayload(t)),
        });
        t._synced = true;
        if (saved) {
          if (saved.id) t.server_id = saved.id;
          if (saved.start_address) t.start_address = saved.start_address;
          if (saved.end_address)   t.end_address   = saved.end_address;
        }
        changed = true;
      } catch {
        break; // offline / unauthenticated / server down — retry next time
      }
    }
    if (changed) {
      saveLocalTrips(arr);
      if (isHistoryOpen()) loadHistoryPage(true);
    }
  }

  // GET one page of server trips with the active filters. Returns the response
  // ({ trips, total, ... }) or null when the server is unreachable.
  async function serverFetch({ limit, offset, q, month, year }) {
    if (typeof api !== 'function') return null;
    const qs = new URLSearchParams();
    qs.set('limit', limit);
    qs.set('offset', offset);
    if (q)     qs.set('q', q);
    if (month) qs.set('month', month);
    if (year)  qs.set('year', year);
    try {
      const res = await api('/api/driver/meter/trips?' + qs.toString());
      return (res && Array.isArray(res.trips)) ? res : null;
    } catch { return null; }
  }

  // Does a local-only trip match the active filters? (Mirrors the server SQL so
  // local trips merged onto page 1 respect the same month/year/search.)
  function matchFilter(t) {
    if (hist.year  && new Date(t.ended_at).getFullYear()     !== Number(hist.year))  return false;
    if (hist.month && (new Date(t.ended_at).getMonth() + 1)  !== Number(hist.month)) return false;
    if (hist.q) {
      const hay = ((t.start_address || '') + ' ' + (t.end_address || '')).toLowerCase();
      if (!hay.includes(hist.q.toLowerCase())) return false;
    }
    return true;
  }

  // Local trips that will never be on the server: test trips + not-yet-synced.
  function localOnlyTrips() {
    return loadLocalTrips().filter(t => t._test || (!t._synced && !t.server_id && !t.id));
  }

  async function refreshTripCount() {
    const res = await serverFetch({ limit: 1, offset: 0 });
    hist.serverOk = res !== null;
    const localCount = localOnlyTrips().length;
    hist.knownTotal = (res ? res.total + localCount : loadLocalTrips().length);
    updateHistoryButton();
  }

  function updateHistoryButton() {
    const b = $('m-btn-history');
    if (b) b.textContent = '📋 Trip History' + (hist.knownTotal ? ' (' + hist.knownTotal + ')' : '');
  }

  // Load a page of history. reset=true starts over at page 1 (used on open and on
  // any filter change); reset=false appends the next page ("Load more").
  async function loadHistoryPage(reset) {
    if (hist.loading) return;
    hist.loading = true;
    if (reset) { hist.offset = 0; hist.items = []; }
    renderHistoryList();
    const res = await serverFetch({ limit: hist.limit, offset: hist.offset, q: hist.q, month: hist.month, year: hist.year });
    if (res === null) {
      // Offline — filter the local cache only (small; no server paging).
      hist.serverOk = false;
      hist.items = loadLocalTrips().filter(matchFilter);
      hist.serverTotal = hist.items.length;
    } else {
      hist.serverOk = true;
      const extras = hist.offset === 0 ? localOnlyTrips().filter(matchFilter) : [];
      hist.items = [...hist.items, ...extras, ...res.trips];
      hist.offset += res.trips.length;
      hist.serverTotal = res.total;
    }
    hist.loading = false;
    renderHistoryList();
  }

  // ── History modal ──
  function isHistoryOpen() {
    const m = $('meter-history-modal');
    return !!m && m.classList.contains('open');
  }
  function openHistory() {
    const m = $('meter-history-modal');
    if (!m) return;
    m.classList.add('open');
    populateYearOptions();
    loadHistoryPage(true);
  }
  function closeHistory() {
    const m = $('meter-history-modal');
    if (m) m.classList.remove('open');
  }

  function applyHistoryFilters() {
    hist.q     = $('meter-history-search') ? $('meter-history-search').value.trim() : '';
    hist.month = $('meter-history-month')  ? $('meter-history-month').value  : '';
    hist.year  = $('meter-history-year')   ? $('meter-history-year').value   : '';
    loadHistoryPage(true);
  }

  // Fill the year dropdown from the server's distinct years (plus local trips and
  // the current year as a baseline). Runs once per session.
  async function populateYearOptions() {
    const sel = $('meter-history-year');
    if (!sel || hist.yearsLoaded) return;
    let years = [];
    if (typeof api === 'function') {
      try { const r = await api('/api/driver/meter/trips/years'); years = (r && r.years) || []; } catch { years = []; }
    }
    const localYears = loadLocalTrips().map(t => new Date(t.ended_at).getFullYear());
    const sorted = [...new Set([...years, ...localYears, new Date().getFullYear()])]
      .filter(Boolean).sort((a, b) => b - a);
    sel.innerHTML = '<option value="">All years</option>'
      + sorted.map(y => `<option value="${y}">${y}</option>`).join('');
    if (hist.year) sel.value = hist.year;
    hist.yearsLoaded = true;
  }

  // ── Formatting ──
  function fmtDate(iso) {
    const d = new Date(iso);
    return d.toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
  }
  function fmtTime(iso) {
    return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  }
  function fmtDuration(sec) {
    sec = Math.max(0, Math.round(Number(sec) || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}h ${m}m` : (m ? `${m}m ${s}s` : `${s}s`);
  }
  function locHtml(addr, lat, lng) {
    if (lat == null || lng == null) return '<span style="color:var(--muted)">Not recorded</span>';
    const label = addr ? esc(addr) : (Number(lat).toFixed(5) + ', ' + Number(lng).toFixed(5));
    return `<a href="https://www.google.com/maps?q=${encodeURIComponent(lat + ',' + lng)}" target="_blank" rel="noopener" style="color:var(--teal);word-break:break-word;">${label} ↗</a>`;
  }

  function renderHistoryList() {
    const list = $('meter-history-list');
    if (!list) return;

    if (hist.loading && !hist.items.length) {
      list.innerHTML = '<div class="msg-empty">Loading…</div>';
      updateHistoryMeta();
      return;
    }
    if (!hist.items.length) {
      const filtered = hist.q || hist.month || hist.year;
      list.innerHTML = '<div class="msg-empty">'
        + (filtered ? 'No trips match these filters.'
                    : 'No trips yet. Completed rides show up here with their full cost breakdown.')
        + '</div>';
      updateHistoryMeta();
      return;
    }

    let html = hist.items.map(tripRowHtml).join('');
    const hasMore = hist.serverOk && hist.offset < hist.serverTotal;
    if (hasMore) html += '<button class="btn btn-ghost" id="meter-history-more" style="margin-top:10px;">Load more</button>';
    list.innerHTML = html;

    const more = $('meter-history-more');
    if (more) more.addEventListener('click', () => loadHistoryPage(false));
    updateHistoryMeta();
  }

  function updateHistoryMeta() {
    const meta = $('meter-history-meta');
    if (!meta) return;
    const shown = hist.items.length;
    const total = hist.serverOk
      ? hist.serverTotal + localOnlyTrips().filter(matchFilter).length
      : shown;
    meta.textContent = shown ? `Showing ${shown} of ${total}` : '';
  }

  function tripRowHtml(t) {
    const id = esc(t.client_trip_id);
    const onServer = !!t.id || !!t.server_id || !!t._synced;
    const badge = t._test
      ? '<span class="trip-badge test">TEST</span>'
      : (onServer ? '' : '<span class="trip-badge pending">Not synced</span>');
    return `
    <div class="trip-card">
      <button class="trip-head" data-toggle="${id}">
        <div style="text-align:left;min-width:0;">
          <div class="trip-when">${esc(fmtDateTime(t.ended_at))} ${badge}</div>
          <div class="trip-sub">${miles(t.total_miles)} mi · ${esc(fmtDuration(t.duration_seconds))}</div>
        </div>
        <div class="trip-total">${money(t.fare_total)}</div>
      </button>
      <div class="trip-detail" id="trip-detail-${id}" style="display:none;">${tripDetailHtml(t)}</div>
    </div>`;
  }
  function fmtDateTime(iso) { return fmtDate(iso) + ' · ' + fmtTime(iso); }

  function tripDetailHtml(t) {
    const row = (k, v) => `<div class="trip-row"><span>${k}</span><span>${v}</span></div>`;
    const wmin = (Number(t.waiting_seconds) / 60).toFixed(1);
    const feesRow = t.airport_applied
      ? row('Airport Access Fee', money(t.airport_fee))
      : (Number(t.fare_fees) > 0 ? row('Additional fees', money(t.fare_fees)) : '');
    return `
      <div class="trip-section">Trip</div>
      ${row('Date', esc(fmtDate(t.started_at)))}
      ${row('Started', esc(fmtTime(t.started_at)))}
      ${row('Ended', esc(fmtTime(t.ended_at)))}
      ${row('Duration', esc(fmtDuration(t.duration_seconds)))}
      ${row('Distance', miles(t.total_miles) + ' mi total · ' + miles(t.billed_miles) + ' mi billed')}
      ${row('Waiting time', wmin + ' min')}
      <div class="trip-section">Where</div>
      ${row('From', locHtml(t.start_address, t.start_lat, t.start_lng))}
      ${row('To', locHtml(t.end_address, t.end_lat, t.end_lng))}
      <div class="trip-section">Cost breakdown</div>
      ${row('Flag drop', money(t.fare_flag))}
      ${row('Mileage (' + miles(t.billed_miles) + ' mi × ' + money(t.per_mile) + ')', money(t.fare_mileage))}
      ${row('Waiting (' + wmin + ' min × ' + money(t.per_hour) + '/hr)', money(t.fare_time))}
      ${feesRow}
      <div class="trip-row total"><span>Total</span><span>${money(t.fare_total)}</span></div>`;
  }

  function toggleTripDetail(id) {
    const el = document.getElementById('trip-detail-' + id);
    if (el) el.style.display = el.style.display === 'none' ? '' : 'none';
  }

  // ─── Wiring ───────────────────────────────────────────────────────────────
  function wire() {
    if (wired) return;
    wired = true;

    // Keep the fare clock honest across a backgrounded tab. The screen Wake Lock
    // (acquireWakeLock) stops the screen sleeping while the meter is in front,
    // but the OS still suspends timers whenever the driver switches apps or the
    // phone locks. So we book the gap from real timestamps instead of trusting
    // the (throttled) 1-second interval:
    //   • going hidden  → remember when, and whether we were below the switchover
    //                     speed (i.e. in waiting mode) at that instant.
    //   • coming back    → a cab that was WAITING when backgrounded is credited the
    //                     full elapsed time (a hardware meter never pauses). A cab
    //                     that was MOVING is NOT credited time here — the distance
    //                     it covered is picked up by the next GPS fix from the
    //                     pre-gap anchor, so billing it as time too would double up.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        if (meter.status === 'recording') {
          meter._hiddenAt      = Date.now();
          meter._hiddenWaiting = meter.speedMph < switchoverMph();
        }
        return;
      }
      // visible
      if (meter.status !== 'recording') { meter._hiddenAt = 0; return; }
      acquireWakeLock();
      if (meter._hiddenAt) {
        const gap = (Date.now() - meter._lastTick) / 1000; // true elapsed since last booked tick
        if (gap > 0 && meter._hiddenWaiting) meter.waitingSec += gap;
        meter._lastTick = Date.now();   // don't let the resuming tick re-count the gap
        meter._hiddenAt = 0;
        persist();
        render();
      }
    });

    $('m-btn-start')  && $('m-btn-start').addEventListener('click', startMeter);
    $('m-btn-pause')  && $('m-btn-pause').addEventListener('click', pauseMeter);
    $('m-btn-end')    && $('m-btn-end').addEventListener('click', endMeter);
    $('m-btn-reset')  && $('m-btn-reset').addEventListener('click', resetMeter);
    $('m-btn-airport')&& $('m-btn-airport').addEventListener('click', toggleAirportFee);

    ['m-base', 'm-permile', 'm-perhour', 'm-airport-fee'].forEach(id => {
      const el = $(id);
      if (el) el.addEventListener('change', () => { readRatesFromInputs(); persist(); render(); });
    });

    // Trip history
    $('m-btn-history') && $('m-btn-history').addEventListener('click', openHistory);
    $('meter-history-close') && $('meter-history-close').addEventListener('click', closeHistory);
    const hov = $('meter-history-modal');
    if (hov) hov.addEventListener('click', e => { if (e.target === hov) closeHistory(); });
    const hlist = $('meter-history-list');
    if (hlist) hlist.addEventListener('click', e => {
      const head = e.target.closest('[data-toggle]');
      if (head) toggleTripDetail(head.getAttribute('data-toggle'));
    });
    // Filters: debounced search + month/year dropdowns
    const search = $('meter-history-search');
    if (search) {
      let timer;
      search.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(applyHistoryFilters, 300); });
    }
    $('meter-history-month') && $('meter-history-month').addEventListener('change', applyHistoryFilters);
    $('meter-history-year')  && $('meter-history-year').addEventListener('change', applyHistoryFilters);

    // Meter paywall ($16/mo add-on)
    $('m-paywall-unlock')   && $('m-paywall-unlock').addEventListener('click', unlockMeter);
    $('m-btn-cancel-addon') && $('m-btn-cancel-addon').addEventListener('click', cancelAddon);

    const tt = $('m-test-toggle');
    if (tt) tt.addEventListener('change', e => setTestMode(e.target.checked));

    const ts = $('m-test-speed');
    if (ts) ts.addEventListener('input', e => {
      meter.testSpeed = parseFloat(e.target.value) || 0;
      if (meter.testMode && meter.status === 'recording') meter.speedMph = meter.testSpeed;
      persist();
      render();
    });
  }

  // Reflect saved rates into the inputs after restore.
  function syncRateInputs() {
    const set = (id, v) => { const el = $(id); if (el && document.activeElement !== el) el.value = v; };
    set('m-base', meter.baseFare.toFixed(2));
    set('m-permile', meter.perMile.toFixed(2));
    set('m-perhour', meter.perHour.toFixed(2));
    set('m-airport-fee', meter.airportFee.toFixed(2));
  }

  // Called by app.js showView('view-meter'); also safe to call repeatedly.
  // ─── Paywall ($16/mo meter add-on) ──────────────────────────────────────────
  // The meter is a paid add-on. The host app tells initMeter whether billing is
  // on and whether this driver has access; when they don't, we show the paywall
  // instead of the meter and never start the engine. The trip-sync endpoints are
  // ALSO gated server-side (requireMeterAccess), so this is a UX lock on top of
  // real enforcement — the client can't grant itself paid data.
  let _billingGated = false; // true when the host app has billing enabled

  function showPaywall(show) {
    const pay    = $('m-paywall');
    const body   = $('m-body');
    const cancel = $('m-btn-cancel-addon');
    if (pay)  pay.style.display  = show ? 'block' : 'none';
    if (body) body.style.display = show ? 'none'  : '';
    // The cancel link only exists when the meter is unlocked under real billing.
    if (cancel) cancel.style.display = (!show && _billingGated) ? 'block' : 'none';
  }

  async function unlockMeter() {
    const btn   = $('m-paywall-unlock');
    const errEl = $('m-paywall-error');
    if (errEl) errEl.style.display = 'none';
    if (btn) { btn.disabled = true; btn.textContent = 'Processing…'; }
    try {
      const r = await api('/api/driver/meter/subscribe', { method: 'POST' });
      if (r && r.meter_access) {
        if (window.onMeterAccessChanged) window.onMeterAccessChanged(true);
        showPaywall(false);
        // Access granted — run the normal init path now.
        syncRateInputs(); render(); updateHistoryButton(); syncTrips(); refreshTripCount();
        if (window.showToast) showToast('Taxi Meter unlocked — you’re all set!', 'success');
      } else {
        throw new Error((r && r.message) || 'Could not unlock the meter.');
      }
    } catch (err) {
      if (errEl) {
        errEl.textContent = (err && err.message) || 'Payment could not be completed. Please try again.';
        errEl.style.display = 'block';
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Unlock the Meter — $16/month'; }
    }
  }

  async function cancelAddon() {
    if (!window.confirm('Cancel the Taxi Meter add-on? The meter will lock immediately and you won’t be billed for it again.')) return;
    const btn = $('m-btn-cancel-addon');
    if (btn) { btn.disabled = true; btn.textContent = 'Cancelling…'; }
    try {
      await api('/api/driver/meter/cancel', { method: 'POST' });
      if (window.onMeterAccessChanged) window.onMeterAccessChanged(false);
      if (window.showToast) showToast('Meter add-on cancelled.', 'success');
      showPaywall(true);
    } catch (err) {
      if (window.showToast) showToast((err && err.message) || 'Could not cancel the add-on.', 'error');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Cancel meter add-on'; }
    }
  }

  window.initMeter = function initMeter(opts) {
    wire();
    ensureLocModalDom();

    // Lock decision. Default = UNLOCKED when called with no opts (the standalone
    // / admin presentation meter and any legacy caller), so billing never blocks
    // those. Locked ONLY when the host app explicitly reports billing enabled AND
    // this driver lacks the add-on.
    _billingGated = !!(opts && opts.billingEnabled);
    const locked  = _billingGated && opts.meterAccess === false;

    if (locked) { showPaywall(true); return; }

    showPaywall(false);
    syncRateInputs();
    render();
    updateHistoryButton();
    syncTrips();        // push any queued/offline trips to the server
    refreshTripCount(); // refresh the badge count
  };

  // Restore any in-progress ride as soon as the script loads so a running meter
  // survives a reload even before the driver navigates to the tab.
  restore();
  document.addEventListener('DOMContentLoaded', () => { syncRateInputs(); render(); });
})();
