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

  // Software version — shown on the meter so an inspector can identify the build
  // (bump this whenever the metering logic or rates change).
  const METER_VERSION = '1.6.1';

  const STORE_KEY = 'sanqueue_meter_v1';
  const TRIPS_KEY = 'sanqueue_meter_trips_v1'; // local trip cache (offline-first)
  const MAX_LOCAL_TRIPS = 200;                 // cap the on-device cache
  const MI_PER_M  = 1 / 1609.344;      // metres → miles
  const MPH_PER_MS = 2.2369362920544;  // metres/second → mph
  const ACC_MAX_M = 65;                // ignore fixes less accurate than this (metres)
  const STOP_MPH  = 1.5;               // at/below this the car is "stopped" → no distance

  // San Diego International Airport (SAN) geofence for the Airport Access Fee.
  // §2.2(b)'s fee only applies to airport-origin trips, so the "Add Airport
  // Access Fee" button is enabled ONLY while the cab is at/near the airport —
  // this prevents the fee being added mid-city and over-charging the passenger.
  // Centre ≈ the terminals; the radius covers the airport footprint + its pickup
  // roads but stays clear of downtown / Little Italy. Tunable (could later move
  // to the admin-editable meter config).
  const AIRPORT_LAT = 32.7336;
  const AIRPORT_LNG = -117.1953;
  const AIRPORT_RADIUS_MI = 1.3;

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

    // Flat airport rate (admin-configurable; see meter_rates). When flatMode is
    // ON, a trip is a fixed `flatRateAmount` up to `flatRateMiles`; past that the
    // normal meter resumes and adds to the flat amount. The airport access fee is
    // included in the flat amount (so its button is locked out while flat is on).
    // flatCrossFare snapshots the normal running fare at the instant the trip
    // crosses flatRateMiles, so everything after is billed on top of the flat.
    flatRateAmount: 28.00,
    flatRateMiles:   5.00,
    flatMode:      false,
    flatCrossFare: null,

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

    // Wait-time switch (for the §2.2(e) one-mile measured-course inspection). When
    // OFF the meter bills DISTANCE ONLY at any speed — the switchover is suspended,
    // so a slow course drive still registers every foot as mileage and no waiting
    // time is charged. ON (default) = normal operation (distance + waiting time).
    waitTimeEnabled: true,

    // runtime handles (never persisted)
    _tickTimer: null,
    _lastTick: 0,
    _watchId: null,
    _wakeLock: null,       // Screen Wake Lock sentinel (keeps the screen on mid-trip)
    _hiddenAt: 0,          // when the tab was backgrounded mid-ride (0 = visible)
    _hiddenWaiting: false, // were we below the switchover speed when backgrounded?
    _accuracyM: null,      // last GPS fix accuracy (metres) — shown for inspection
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
    const core    = flag + mileage + time;          // normal metered fare (no fees)

    if (meter.flatMode) {
      // The flat amount covers the first `flatRateMiles`. Once the trip passes
      // that, the meter resumes: add whatever the normal fare has accrued SINCE
      // the crossing (flatCrossFare = the normal fare captured at that moment).
      const beyond = (meter.flatCrossFare != null)
        ? Math.max(0, core - meter.flatCrossFare)
        : 0;
      const amount = meter.flatRateAmount;
      // Nothing is owed until the ride starts (parallel to the flag drop).
      const total = meter.status === 'idle' ? 0 : amount + beyond;
      return {
        flag, mileage, time, fees: 0, core,
        flat: { active: true, amount, miles: meter.flatRateMiles, beyond },
        total,
      };
    }

    const fees = meter.extraFees;
    return { flag, mileage, time, fees, core, flat: { active: false }, total: core + fees };
  }

  // Snapshot the normal running fare the instant the trip crosses the flat
  // mileage, so everything past that point is billed on top of the flat amount.
  function maybeCaptureFlatCross() {
    if (!meter.flatMode || meter.flatCrossFare != null) return;
    if (meter.totalMiles >= meter.flatRateMiles) {
      const flag = meter.status === 'idle' ? 0 : meter.baseFare;
      meter.flatCrossFare =
        flag + meter.chargedMiles * meter.perMile + (meter.waitingSec / 3600) * meter.perHour;
    }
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

  // True when the cab's latest GPS fix is within the SAN airport geofence — the
  // gate for enabling the Airport Access Fee. With no fix yet we can't confirm
  // location, so we return false (don't enable the fee). Test mode bypasses the
  // geofence so the fee can still be exercised in a demo / QA run.
  function nearAirport() {
    if (meter.testMode) return true;
    const f = meter.lastFix;
    if (!f || f.lat == null || f.lon == null) return false;
    return haversineMiles(f.lat, f.lon, AIRPORT_LAT, AIRPORT_LNG) <= AIRPORT_RADIUS_MI;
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

    if (!meter.waitTimeEnabled) {
      meter.chargedMiles += dist;            // wait time OFF → distance only (course test)
    } else if (speed >= switchoverMph()) {
      meter.chargedMiles += dist;            // mileage mode  (§2.2(e)(3))
    } else {
      meter.waitingSec   += dt;              // waiting mode  (§2.2(e)(4))
    }

    maybeCaptureFlatCross();                  // flat rate: note when we pass the flat mileage
    persist();
    render();
  }

  // Bill any GPS distance measured since the last tick. Called before the clock
  // stops (pause/end) so the final sub-second of travel isn't dropped from the
  // fare. Mirrors tick()'s mode logic and is independent of the tick timer.
  function flushPendingMiles() {
    const dist = meter._pendingMiles;
    meter._pendingMiles = 0;
    if (!(dist > 0)) return;
    meter.totalMiles += dist;
    if (!meter.waitTimeEnabled || meter.speedMph >= switchoverMph()) {
      meter.chargedMiles += dist;            // distance-only or mileage mode
    }
    // else: waiting mode — distance below the switchover isn't billed as mileage
    maybeCaptureFlatCross();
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
      maximumAge: 0,       // always a fresh fix — never a stale, coarse cached one
      timeout: 20000,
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
    meter._accuracyM = accM;                     // surface the live fix quality
    meter._lastFixAt = t;                         // freshness, for the "waiting for GPS" banner
    // iOS reports speed === -1 (and some Androids null) when it has no valid
    // reading; only a real, non-negative value is the receiver's Doppler speed.
    const gpsSpeedMph = (typeof speed === 'number' && speed >= 0) ? speed * MPH_PER_MS : null;

    // Measure against the previous fix. We PREFER the receiver's Doppler SPEED:
    // it stays accurate even when position accuracy spikes (GPS warm-up, urban
    // canyons, tunnels), so integrating speed × time — rather than differencing
    // noisy positions — is what lets the meter measure out-of-the-box on a real
    // phone the moment the driver allows location. Only when the chip gives no
    // speed do we fall back to position differencing, which DOES need a precise
    // fix (a loose fix sits 50–150 m away and would fake distance).
    const prev = meter.lastFix;
    if (prev) {
      const dtSec = (t - prev.t) / 1000;
      // Ignore a huge gap (backgrounded/suspended watch) — the visibilitychange
      // handler accounts for those; just re-anchor from this fix.
      if (dtSec > 0 && dtSec <= 30) {
        let stepMiles = 0, spd, coarse = false;

        if (gpsSpeedMph != null) {
          spd = gpsSpeedMph;                                   // Doppler — trust it regardless of position accuracy
          stepMiles = spd < STOP_MPH ? 0 : spd * (dtSec / 3600);
        } else {
          const haversine = haversineMiles(prev.lat, prev.lon, latitude, longitude);
          spd = haversine / (dtSec / 3600);
          const worstAcc = Math.max(accM, prev.acc || accM);
          if (worstAcc > ACC_MAX_M) { coarse = true; spd = 0; } // coarse position AND no speed → can't trust position OR speed
          else if (haversine >= worstAcc * MI_PER_M) stepMiles = haversine;  // outside the fix error → a real move
        }

        if (spd > 120) { spd = meter.speedMph; stepMiles = 0; } // teleport / glitch → ignore

        meter._coarse = coarse;
        meter.speedMph = spd;
        if (meter.status === 'recording') meter._pendingMiles += stepMiles;
      }
    } else {
      // First fix of the session — nothing to measure against yet. Seed the speed
      // display from the chip so it isn't stuck at 0 while we wait for the next fix.
      if (gpsSpeedMph != null) meter.speedMph = gpsSpeedMph;
      meter._coarse = (gpsSpeedMph == null && accM > ACC_MAX_M);
    }

    meter.lastFix = { lat: latitude, lon: longitude, t, acc: accM };
    // First usable fix of the ride → remember it as the trip's start point. Hold
    // off on a coarse-only fix so the saved pickup address isn't wildly off.
    if (!meter.startFix && meter.status === 'recording' && (gpsSpeedMph != null || accM <= ACC_MAX_M)) {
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
      meter.chargedMiles = 0;
      meter.totalMiles   = 0;
      meter.waitingSec   = 0;
      meter.extraFees    = 0;
      meter.airportApplied = false;
      meter.flatCrossFare  = null;           // flat "beyond" meter re-arms on crossing (flatMode kept as set)
      meter._pendingMiles = 0;
      meter._lastFixAt = 0;                  // GPS-health tracking for the banner
      meter._coarse = false;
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
    flushPendingMiles();   // bill the buffered GPS distance before the clock stops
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
    if (meter.status === 'recording') flushPendingMiles(); // paused already flushed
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
    meter.flatMode       = false;
    meter.flatCrossFare  = null;
    meter._pendingMiles = 0;
    meter.speedMph = 0;
    meter.startedAt = null;
    meter.lastFix = null;
    meter._gpsState = 'off';
    meter._lastFixAt = 0;
    meter._coarse = false;
    persist();
    render();
  }

  function toggleAirportFee() {
    if (meter.status !== 'recording' && meter.status !== 'paused') return;
    if (meter.flatMode) return;              // the airport fee is included in the flat rate
    // The fee may only be ADDED at/near the airport (removing it is always OK).
    if (!meter.airportApplied && !nearAirport()) return;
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

  // Flat airport rate ($28 for the first 5 mi; meter resumes past that). Can be
  // set before a ride (airport pickup) or toggled mid-ride. Turning it ON removes
  // any applied airport access fee (it's part of the flat amount) and locks that
  // button out.
  function toggleFlatRate() {
    if (meter.status === 'ended') return;    // allowed: idle / recording / paused
    meter.flatMode = !meter.flatMode;
    if (meter.flatMode) {
      if (meter.airportApplied) {
        meter.extraFees = Math.max(0, meter.extraFees - meter.airportFee);
        meter.airportApplied = false;
      }
      // If the trip is ALREADY past the flat mileage when flat rate is switched
      // on, bill the "beyond" meter from here — don't retroactively discount.
      meter.flatCrossFare = (meter.totalMiles >= meter.flatRateMiles)
        ? (meter.baseFare + meter.chargedMiles * meter.perMile + (meter.waitingSec / 3600) * meter.perHour)
        : null;
    } else {
      meter.flatCrossFare = null;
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

  // Wait-time switch for the §2.2(e) one-mile measured-course inspection. Toggleable
  // at ANY time (idle or mid-ride) so an inspector can disable waiting charges for a
  // slow test drive and re-enable them afterwards. OFF only ever lowers a fare
  // (distance-only), so it carries no passenger-overcharge risk.
  function setWaitTime(on) {
    meter.waitTimeEnabled = !!on;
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
        flatRateAmount: meter.flatRateAmount, flatRateMiles: meter.flatRateMiles,
        flatMode: meter.flatMode, flatCrossFare: meter.flatCrossFare,
        chargedMiles: meter.chargedMiles, totalMiles: meter.totalMiles,
        waitingSec: meter.waitingSec, extraFees: meter.extraFees,
        airportApplied: meter.airportApplied, startedAt: meter.startedAt,
        testMode: meter.testMode, testSpeed: meter.testSpeed,
        waitTimeEnabled: meter.waitTimeEnabled,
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
      flatRateAmount: saved.flatRateAmount ?? meter.flatRateAmount,
      flatRateMiles: saved.flatRateMiles ?? meter.flatRateMiles,
      flatMode: !!saved.flatMode,
      flatCrossFare: (saved.flatCrossFare != null ? saved.flatCrossFare : null),
      chargedMiles: saved.chargedMiles || 0,
      totalMiles: saved.totalMiles || 0,
      waitingSec: saved.waitingSec || 0,
      extraFees: saved.extraFees || 0,
      airportApplied: !!saved.airportApplied,
      startedAt: saved.startedAt || null,
      testMode: !!saved.testMode,
      testSpeed: saved.testSpeed || 0,
      waitTimeEnabled: saved.waitTimeEnabled !== false, // default ON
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
    if ($('m-fees'))     $('m-fees').textContent = money(meter.flatMode ? 0 : meter.extraFees);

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
      if (idle) {
        $('m-breakdown').innerHTML = 'Press Start to drop the flag.';
      } else if (meter.flatMode) {
        const bd = fareBreakdown();
        const fm = +meter.flatRateMiles;
        const parts = ['Flat airport rate ' + money(bd.flat.amount)
          + ' <span style="color:var(--muted)">(first ' + fm + ' mi)</span>'];
        if (bd.flat.beyond > 0) {
          const extraMi = Math.max(0, meter.totalMiles - fm);
          parts.push('Beyond ' + money(bd.flat.beyond)
            + ' <span style="color:var(--muted)">(' + extraMi.toFixed(2) + ' mi past ' + fm + ')</span>');
        }
        $('m-breakdown').innerHTML = parts.join('&nbsp; · &nbsp;');
      } else {
        $('m-breakdown').innerHTML = [
            'Flag ' + money(meter.baseFare),
            'Mileage ' + money(meter.chargedMiles * meter.perMile)
              + ' <span style="color:var(--muted)">(' + meter.chargedMiles.toFixed(2) + ' mi billed)</span>',
            'Time ' + money((meter.waitingSec / 3600) * meter.perHour)
              + ' <span style="color:var(--muted)">(' + (meter.waitingSec / 60).toFixed(2) + ' min)</span>',
            meter.extraFees > 0 ? 'Fees ' + money(meter.extraFees) : null,
          ].filter(Boolean).join('&nbsp; · &nbsp;');
      }
    }

    // Live telemetry row
    if ($('m-speed')) $('m-speed').textContent = (recording ? meter.speedMph : 0).toFixed(0);
    if ($('m-switchover')) {
      $('m-switchover').textContent = Number.isFinite(vs) ? vs.toFixed(1) + ' mph' : '—';
    }
    if ($('m-mode')) {
      let mode = '—';
      if (recording) {
        mode = !meter.waitTimeEnabled ? 'Distance only'
             : (meter.speedMph >= vs ? 'Billing distance' : 'Billing time');
      }
      $('m-mode').textContent = mode;
    }

    // Wait-time switch (§2.2(e) course-test): reflect the toggle + warn when OFF.
    if ($('m-waittime-toggle')) $('m-waittime-toggle').checked = meter.waitTimeEnabled;
    if ($('m-waittime-banner')) {
      $('m-waittime-banner').style.display = meter.waitTimeEnabled ? 'none' : '';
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
      let gpsText = map[meter._gpsState] || '—';
      // Surface live fix accuracy for GPS verification (inspection).
      if (meter._gpsState === 'live' && meter._accuracyM != null && meter._accuracyM < 9999) {
        gpsText += ' · ±' + Math.round(meter._accuracyM) + ' m';
      }
      $('m-gps').textContent = gpsText;
      $('m-gps').style.color =
        meter._gpsState === 'live' ? 'var(--green)' :
        (meter._gpsState === 'denied' || meter._gpsState === 'unsupported' || meter._gpsState === 'insecure') ? 'var(--red)' :
        'var(--muted)';
    }

    // GPS health banner — a stalled meter must never silently look "broken". While
    // recording (not test mode), spell out WHY distance isn't moving and how to fix
    // it. Hidden when GPS is live, precise, and measuring normally.
    if ($('m-gps-banner')) {
      const b = $('m-gps-banner');
      let sev = null, html = '';
      if (recording && !meter.testMode) {
        const sinceFix = meter._lastFixAt ? (Date.now() - meter._lastFixAt) / 1000 : Infinity;
        if (meter._gpsState === 'denied') {
          sev = 'red';
          html = '⚠️ <b>Location is blocked</b>, so the meter can’t measure distance. Allow location for this site and it resumes automatically.';
        } else if (meter._gpsState === 'insecure') {
          sev = 'red';
          html = '⚠️ <b>GPS needs a secure (HTTPS) connection.</b> Open the meter from your secure app URL.';
        } else if (meter._gpsState === 'unsupported') {
          sev = 'red';
          html = '⚠️ <b>This device has no GPS</b>, so distance can’t be measured.';
        } else if (meter._gpsState !== 'live' || sinceFix > 8) {
          sev = 'amber';
          html = '📡 <b>Waiting for GPS…</b> Keep a clear view of the sky — distance starts the moment a fix comes in.';
        } else if (meter._coarse) {
          const acc = (meter._accuracyM != null && meter._accuracyM < 9999) ? ' (±' + Math.round(meter._accuracyM) + ' m)' : '';
          sev = 'amber';
          html = '📡 <b>Weak GPS signal' + acc + '</b> — waiting for a stronger fix before measuring distance. '
               + 'Keep the phone where it can see the sky (a dash or windshield mount works best).';
        }
      }
      if (sev) {
        const c = sev === 'red'
          ? { bg: 'rgba(240,90,91,0.12)', bd: 'rgba(240,90,91,0.45)', fg: '#f05a5b' }
          : { bg: 'rgba(245,166,35,0.12)', bd: 'rgba(245,166,35,0.45)', fg: '#f5a623' };
        b.style.background = c.bg;
        b.style.border = '1px solid ' + c.bd;
        b.style.color = c.fg;
        b.innerHTML = html;
        b.style.display = '';
      } else {
        b.style.display = 'none';
      }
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

    // Airport fee toggle — locked out while the flat rate is on (it's included),
    // and ADDING is gated to the airport geofence so the fee can't be charged
    // mid-city. An already-applied fee can always be removed (that only lowers
    // the fare, never over-charges).
    if ($('m-btn-airport')) {
      const airportLocked = meter.flatMode;
      const atAirport = nearAirport();
      const canToggle = !airportLocked && (meter.airportApplied || atAirport);
      $('m-btn-airport').disabled = !live || ended || !canToggle;
      $('m-btn-airport').classList.toggle('active', meter.airportApplied && !airportLocked);
      $('m-btn-airport').textContent = airportLocked
        ? 'Airport fee included in flat rate'
        : (meter.airportApplied
            ? '✓ Airport Access Fee (' + money(meter.airportFee) + ')'
            : (atAirport ? 'Add Airport Access Fee' : 'Airport Access Fee — available at the airport'));
    }

    // Flat airport rate toggle (settable at idle too, for an airport pickup).
    if ($('m-btn-flat')) {
      $('m-btn-flat').disabled = ended;
      $('m-btn-flat').classList.toggle('active', meter.flatMode);
      $('m-btn-flat').textContent = meter.flatMode
        ? '✓ Flat Airport Rate (' + money(meter.flatRateAmount) + ')'
        : 'Flat Airport Rate · ' + money(meter.flatRateAmount);
    }

    // Rate inputs — always read-only (rates are admin-managed; see meter_rates).
    ['m-base', 'm-permile', 'm-perhour', 'm-airport-fee'].forEach(id => {
      const el = $(id);
      if (el) el.disabled = true;
    });

    // Test-mode controls
    if ($('m-test-toggle')) $('m-test-toggle').checked = meter.testMode;
    if ($('m-test-toggle')) $('m-test-toggle').disabled = !idle;
    if ($('m-test-panel'))  $('m-test-panel').style.display = meter.testMode ? '' : 'none';
    if ($('m-test-speed'))  $('m-test-speed').value = meter.testSpeed;
    if ($('m-test-speed-val')) $('m-test-speed-val').textContent = meter.testSpeed.toFixed(0) + ' mph';

    // Software version (inspection)
    if ($('m-version')) $('m-version').textContent = 'Soft Meter v' + METER_VERSION;

    // Passenger display — mirror the live fare in large type while it's open.
    const pass = $('m-passenger');
    if (pass && pass.classList.contains('open')) {
      if ($('m-passenger-total')) $('m-passenger-total').textContent = money(fare);
      if ($('m-passenger-sub')) {
        $('m-passenger-sub').textContent = idle
          ? 'Ready'
          : meter.totalMiles.toFixed(2) + ' mi · ' + (meter.waitingSec / 60).toFixed(1) + ' min';
      }
    }
  }

  // ─── Passenger fare display ───────────────────────────────────────────────────
  // A large, read-only, passenger-facing view of the running fare.
  function openPassenger() {
    const p = $('m-passenger');
    if (p) { p.classList.add('open'); render(); }
  }
  function closePassenger() {
    const p = $('m-passenger');
    if (p) p.classList.remove('open');
  }

  // ─── Upfront fare estimate ────────────────────────────────────────────────────
  // Quote a fare before the ride from the pickup point to a typed destination.
  // The server resolves the destination + route (Mapbox, token server-side) and
  // returns distance + duration; we apply the CURRENT rates here so the quote
  // always matches the meter. Estimate model mirrors the §2.2(e) switchover: all
  // route distance is billed as mileage, and any trip time beyond cruising that
  // distance at the switchover speed is billed as waiting (congestion).
  function estimateFareFor(distMiles, durSec) {
    const Vs = switchoverMph();
    const cruiseHours = (Number.isFinite(Vs) && Vs > 0) ? distMiles / Vs : 0;
    const durHours = (Number(durSec) || 0) / 3600;
    const waitingHours = Math.max(0, durHours - cruiseHours);
    const mileage = distMiles * meter.perMile;
    const time = waitingHours * meter.perHour;
    const fees = meter.airportApplied ? meter.airportFee : 0;
    return { flag: meter.baseFare, mileage, time, fees,
             total: meter.baseFare + mileage + time + fees };
  }

  const estState  = { from: null, to: null }; // coords of a picked suggestion, per field
  const estTimers = {};                        // debounce timers, per field
  let   estSession = null;                      // Mapbox suggest/retrieve session token

  function newSessionToken() {
    try { if (window.crypto && crypto.randomUUID) return crypto.randomUUID(); } catch (_) {}
    return 'sess-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function openEstimate() {
    const m = $('meter-estimate-modal');
    if (!m) return;
    m.classList.add('open');
    estSession = newSessionToken();
    hideSuggest('from'); hideSuggest('to');
    if ($('m-estimate-error'))  $('m-estimate-error').style.display = 'none';
    if ($('m-estimate-result')) $('m-estimate-result').style.display = 'none';
    const f = $('m-estimate-from'); if (f) setTimeout(() => f.focus(), 50);
  }
  function closeEstimate() {
    const m = $('meter-estimate-modal');
    if (m) m.classList.remove('open');
    hideSuggest('from'); hideSuggest('to');
  }

  // ── Address autocomplete (From / To) ──
  function biasCoords() {
    // Prefer a chosen pickup, then a recent GPS fix, to keep suggestions local.
    if (estState.from && estState.from.lat != null) return { lat: estState.from.lat, lng: estState.from.lng };
    return (meter.lastFix && (Date.now() - meter.lastFix.t) < 300000)
      ? { lat: meter.lastFix.lat, lng: meter.lastFix.lon } : null;
  }
  function hideSuggest(field) {
    const list = $('m-estimate-' + field + '-list');
    if (list) { list.classList.remove('open'); list.innerHTML = ''; list._items = null; }
  }
  async function fetchSuggest(field) {
    const input = $('m-estimate-' + field);
    const list  = $('m-estimate-' + field + '-list');
    if (!input || !list || typeof api !== 'function') return;
    const q = input.value.trim();
    if (q.length < 3) { hideSuggest(field); return; }
    const qs = new URLSearchParams({ q, session: estSession || '' });
    const b = biasCoords(); if (b) { qs.set('lat', b.lat); qs.set('lng', b.lng); }
    let items = [];
    try {
      const r = await api('/api/driver/meter/geocode-suggest?' + qs.toString());
      items = (r && Array.isArray(r.suggestions)) ? r.suggestions : [];
    } catch { items = []; }
    if (input.value.trim() !== q) return;          // a newer keystroke superseded this
    if (!items.length) { hideSuggest(field); return; }
    list.innerHTML = items.map((it, i) =>
      `<div class="est-opt" data-i="${i}">${esc(it.label || '')}</div>`
    ).join('');
    list._items = items;
    list.classList.add('open');
  }
  function attachAutocomplete(field) {
    const input = $('m-estimate-' + field);
    const list  = $('m-estimate-' + field + '-list');
    if (!input || !list) return;
    input.addEventListener('input', () => {
      estState[field] = null;                       // typing invalidates a prior pick
      clearTimeout(estTimers[field]);
      estTimers[field] = setTimeout(() => fetchSuggest(field), 250);
    });
    list.addEventListener('mousedown', (e) => {      // mousedown fires before the input's blur
      const opt = e.target.closest('.est-opt');
      if (!opt) return;
      e.preventDefault();
      const it = (list._items || [])[Number(opt.getAttribute('data-i'))];
      hideSuggest(field);
      if (!it) return;
      input.value = it.label || '';
      // Resolve the picked suggestion to coordinates (Search Box retrieve). If it
      // fails, estState stays null and the label text is geocoded on submit.
      estState[field] = null;
      if (typeof api === 'function' && it.id) {
        const qs = new URLSearchParams({ id: it.id, session: estSession || '' });
        api('/api/driver/meter/geocode-retrieve?' + qs.toString())
          .then((r) => { if (r && r.lat != null) estState[field] = { lat: r.lat, lng: r.lng, address: r.address || it.label }; })
          .catch(() => {});
      }
    });
    input.addEventListener('blur', () => setTimeout(() => hideSuggest(field), 150));
  }

  // Resolve the pickup point: a recent GPS fix if we have one, else ask for it.
  function estimateOrigin() {
    return new Promise((resolve, reject) => {
      if (meter.lastFix && (Date.now() - meter.lastFix.t) < 120000) {
        resolve({ lat: meter.lastFix.lat, lng: meter.lastFix.lon }); return;
      }
      if (!('geolocation' in navigator)) { reject(new Error('No GPS to set the pickup point.')); return; }
      navigator.geolocation.getCurrentPosition(
        p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => reject(new Error('Allow location to estimate from your pickup point.')),
        { enableHighAccuracy: true, timeout: 15000, maximumAge: 30000 }
      );
    });
  }

  async function requestEstimate() {
    const errEl = $('m-estimate-error');
    const resEl = $('m-estimate-result');
    const btn   = $('m-estimate-go');
    const fromText = $('m-estimate-from') ? $('m-estimate-from').value.trim() : '';
    const toText   = $('m-estimate-to')   ? $('m-estimate-to').value.trim()   : '';
    const fail = (msg) => { if (errEl) { errEl.textContent = msg; errEl.style.display = 'block'; } };
    if (errEl) errEl.style.display = 'none';
    if (!toText && !estState.to) return fail('Enter a destination.');
    if (typeof api !== 'function') return fail('Fare estimates need an internet connection.');
    if (btn) { btn.disabled = true; btn.textContent = 'Estimating…'; }
    if (resEl) resEl.style.display = 'none';
    hideSuggest('from'); hideSuggest('to');
    try {
      const qs = new URLSearchParams();
      const b = biasCoords(); if (b) { qs.set('lat', b.lat); qs.set('lng', b.lng); }
      // FROM: picked suggestion → coords; typed text → geocode; blank → current GPS.
      if (estState.from)      { qs.set('fromLat', estState.from.lat); qs.set('fromLng', estState.from.lng); }
      else if (fromText)      { qs.set('from', fromText); }
      else { const o = await estimateOrigin(); qs.set('fromLat', o.lat); qs.set('fromLng', o.lng); }
      // TO: picked suggestion → coords; else typed text → geocode.
      if (estState.to)        { qs.set('toLat', estState.to.lat); qs.set('toLng', estState.to.lng); }
      else                    { qs.set('to', toText); }

      // Labels for the result: the picked suggestion's address, else the typed
      // text, else (blank From) the current-location pickup.
      const fromLabel = (estState.from && estState.from.address) || fromText || 'Current location';
      const toLabel   = (estState.to   && estState.to.address)   || toText   || 'Destination';
      const r = await api('/api/driver/meter/estimate?' + qs.toString());
      if (!r || r.distance_miles == null) throw new Error('Could not find a route between those points.');
      r.from_address = r.from_address || fromLabel;
      r.to_address   = r.to_address   || toLabel;
      renderEstimate(r, estimateFareFor(Number(r.distance_miles), Number(r.duration_seconds)));
    } catch (err) {
      fail((err && err.message) || 'Could not get an estimate. Please try again.');
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = 'Get estimate'; }
    }
  }

  function renderEstimate(route, est) {
    const resEl = $('m-estimate-result');
    if (!resEl) return;
    const durMin = Math.round((Number(route.duration_seconds) || 0) / 60);
    const fromLbl = route.from_address || 'Pickup';
    const toLbl   = route.to_address   || 'Destination';
    resEl.innerHTML = `
      <div class="est-fare">${money(est.total)}</div>
      <div class="est-dest">${esc(fromLbl)} → ${esc(toLbl)}</div>
      <div class="est-grid">
        <div><span>Distance</span><b>${miles(route.distance_miles)} mi</b></div>
        <div><span>Est. time</span><b>${durMin} min</b></div>
      </div>
      <div class="est-break">Flag ${money(est.flag)}&nbsp; · &nbsp;Mileage ${money(est.mileage)}${est.time > 0.005 ? ('&nbsp; · &nbsp;Waiting ~' + money(est.time)) : ''}${est.fees > 0 ? ('&nbsp; · &nbsp;Airport ' + money(est.fees)) : ''}</div>
      <div class="est-note">Estimate only${route.approx ? ' (approximate route)' : ''} — the final fare is metered and may differ with traffic, route and waiting time.</div>`;
    resEl.style.display = 'block';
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
      flat_applied: !!meter.flatMode,
      flat_amount:  meter.flatMode ? round2(bd.flat.amount) : 0,
      flat_beyond:  meter.flatMode ? round2(bd.flat.beyond) : 0,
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
      ${t.flat_applied
        ? row('Flat airport rate', money(t.flat_amount))
          + (Number(t.flat_beyond) > 0 ? row('Beyond flat mileage', money(t.flat_beyond)) : '')
        : row('Flag drop', money(t.fare_flag))
          + row('Mileage (' + miles(t.billed_miles) + ' mi × ' + money(t.per_mile) + ')', money(t.fare_mileage))
          + row('Waiting (' + wmin + ' min × ' + money(t.per_hour) + '/hr)', money(t.fare_time))
          + feesRow}
      <div class="trip-row total"><span>Total</span><span>${money(t.fare_total)}</span></div>
      <button class="btn btn-ghost" data-receipt="${esc(t.client_trip_id)}" style="margin-top:12px;width:100%;">🧾 Print receipt</button>`;
  }

  // ─── Printable / electronic receipt ───────────────────────────────────────────
  // Renders a clean receipt for one trip into a print-only container and triggers
  // the browser's print dialog (which also offers "Save as PDF" — the electronic
  // receipt). Nothing else on the page prints (see the @media print rules).
  function printReceipt(trip) {
    if (!trip) return;
    const t = trip;
    const wmin = (Number(t.waiting_seconds) / 60).toFixed(1);
    const addr = (a, lat, lng) => a ? esc(a)
      : (lat != null && lng != null ? Number(lat).toFixed(5) + ', ' + Number(lng).toFixed(5) : '—');
    const line = (k, v) => `<tr><td>${k}</td><td style="text-align:right;">${v}</td></tr>`;

    let box = document.getElementById('m-receipt');
    if (!box) { box = document.createElement('div'); box.id = 'm-receipt'; document.body.appendChild(box); }
    box.innerHTML = `
      <div class="rcpt-wrap">
        <h2 class="rcpt-title">SAN Queue · Taxi Meter Receipt</h2>
        <div class="rcpt-sub">San Diego Taxicab · MTS Ordinance §2.2(e) soft meter</div>
        <table class="rcpt-tbl">
          ${line('Date', esc(fmtDate(t.ended_at)))}
          ${line('Started', esc(fmtTime(t.started_at)))}
          ${line('Ended', esc(fmtTime(t.ended_at)))}
          ${line('Duration', esc(fmtDuration(t.duration_seconds)))}
          ${line('From', addr(t.start_address, t.start_lat, t.start_lng))}
          ${line('To', addr(t.end_address, t.end_lat, t.end_lng))}
        </table>
        <table class="rcpt-tbl">
          ${t.flat_applied
            ? line('Flat airport rate', money(t.flat_amount))
              + (Number(t.flat_beyond) > 0 ? line('Beyond flat mileage', money(t.flat_beyond)) : '')
            : line('Flag drop', money(t.fare_flag))
              + line('Mileage (' + miles(t.billed_miles) + ' mi × ' + money(t.per_mile) + ')', money(t.fare_mileage))
              + line('Waiting (' + wmin + ' min × ' + money(t.per_hour) + '/hr)', money(t.fare_time))
              + (Number(t.fare_fees) > 0 ? line(t.airport_applied ? 'Airport Access Fee' : 'Additional fees', money(t.fare_fees)) : '')}
          <tr class="rcpt-total"><td>Total fare</td><td style="text-align:right;">${money(t.fare_total)}</td></tr>
        </table>
        <div class="rcpt-foot">
          Record ID ${esc(t.client_trip_id)} · Soft Meter v${METER_VERSION}<br>
          Total distance ${miles(t.total_miles)} mi · Thank you for riding.
        </div>
      </div>`;

    const cleanup = () => { document.body.classList.remove('printing-receipt'); window.removeEventListener('afterprint', cleanup); };
    window.addEventListener('afterprint', cleanup);
    document.body.classList.add('printing-receipt');
    window.print();
  }

  function findTrip(id) {
    return hist.items.find(t => t.client_trip_id === id)
        || loadLocalTrips().find(t => t.client_trip_id === id) || null;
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
          meter._hiddenWaiting = meter.waitTimeEnabled && meter.speedMph < switchoverMph();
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
        maybeCaptureFlatCross();
        persist();
        render();
      }
    });

    // Connectivity dropped mid-ride (common in a moving car) queues trips locally;
    // flush them the moment the device is back online instead of waiting for the
    // next time the meter screen is re-opened.
    window.addEventListener('online', () => { syncTrips(); });

    $('m-btn-start')  && $('m-btn-start').addEventListener('click', startMeter);
    $('m-btn-pause')  && $('m-btn-pause').addEventListener('click', pauseMeter);
    $('m-btn-end')    && $('m-btn-end').addEventListener('click', endMeter);
    $('m-btn-reset')  && $('m-btn-reset').addEventListener('click', resetMeter);
    $('m-btn-airport')&& $('m-btn-airport').addEventListener('click', toggleAirportFee);
    $('m-btn-flat')   && $('m-btn-flat').addEventListener('click', toggleFlatRate);
    // Rate fields are admin-managed (read-only on the driver meter) — no editors.

    // Trip history
    $('m-btn-history') && $('m-btn-history').addEventListener('click', openHistory);
    $('meter-history-close') && $('meter-history-close').addEventListener('click', closeHistory);
    const hov = $('meter-history-modal');
    if (hov) hov.addEventListener('click', e => { if (e.target === hov) closeHistory(); });
    const hlist = $('meter-history-list');
    if (hlist) hlist.addEventListener('click', e => {
      const rcpt = e.target.closest('[data-receipt]');
      if (rcpt) { e.stopPropagation(); printReceipt(findTrip(rcpt.getAttribute('data-receipt'))); return; }
      const head = e.target.closest('[data-toggle]');
      if (head) toggleTripDetail(head.getAttribute('data-toggle'));
    });

    // Passenger fare display
    $('m-btn-passenger')   && $('m-btn-passenger').addEventListener('click', openPassenger);
    $('m-passenger-close') && $('m-passenger-close').addEventListener('click', closePassenger);

    // Upfront fare estimate
    $('m-btn-estimate')  && $('m-btn-estimate').addEventListener('click', openEstimate);
    $('m-estimate-close')&& $('m-estimate-close').addEventListener('click', closeEstimate);
    $('m-estimate-go')   && $('m-estimate-go').addEventListener('click', requestEstimate);
    const emodal = $('meter-estimate-modal');
    if (emodal) emodal.addEventListener('click', e => { if (e.target === emodal) closeEstimate(); });
    if ($('m-estimate-from') || $('m-estimate-to')) { attachAutocomplete('from'); attachAutocomplete('to'); }
    const etoEl = $('m-estimate-to');
    if (etoEl) etoEl.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); hideSuggest('to'); requestEstimate(); } });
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

    const wt = $('m-waittime-toggle');
    if (wt) wt.addEventListener('change', e => setWaitTime(e.target.checked));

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

  // Rates of fare are admin-managed (MTS). Apply a fetched config to the engine
  // and the read-only display. Also refreshes the flat-rate button label.
  function applyRates(r) {
    if (!r) return;
    const n = (v, d) => (Number.isFinite(+v) && +v >= 0 ? +v : d);
    meter.baseFare       = n(r.baseFare,       meter.baseFare);
    meter.perMile        = n(r.perMile,        meter.perMile);
    meter.perHour        = n(r.perHour,        meter.perHour);
    meter.airportFee     = n(r.airportFee,     meter.airportFee);
    meter.flatRateAmount = n(r.flatRateAmount, meter.flatRateAmount);
    meter.flatRateMiles  = n(r.flatRateMiles,  meter.flatRateMiles) || meter.flatRateMiles;
    syncRateInputs();
    render();
  }

  // Pull the current admin-set rates. Only while idle — never change the rates
  // out from under an in-progress ride (those stay locked to the trip's start).
  // Fails soft: the standalone/offline meter keeps its built-in defaults.
  async function fetchRates() {
    if (meter.status !== 'idle') return;
    try { applyRates(await api('/api/driver/meter/rates')); }
    catch { /* keep built-in defaults */ }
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
        syncRateInputs(); fetchRates(); render(); updateHistoryButton(); syncTrips(); refreshTripCount();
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
    fetchRates();       // pull the current admin-set rates of fare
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
