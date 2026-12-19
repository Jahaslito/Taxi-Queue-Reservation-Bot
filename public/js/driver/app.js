// ─── Driver App — Entry Point ─────────────────────────────────────────────────
// Loaded last. By the time this script runs, all controllers and utils are
// already defined and available globally.
//
// Responsibilities:
//   • showView()  — the single navigation function all controllers call
//   • Nav-bar click wiring
//   • Boot sequence (session check → show correct initial view)
//   • URL query param handling (?verified=, ?reset=)

// ─── Navigation ───────────────────────────────────────────────────────────────
// Views that show the bottom nav bar (main app screens)
const MAIN_VIEWS = ['view-dashboard', 'view-meter', 'view-schedule', 'view-history', 'view-account'];

function showView(viewId) {
  // Hide every view panel, then reveal the requested one
  document.querySelectorAll('.view').forEach(v => v.classList.remove('active'));
  document.getElementById(viewId).classList.add('active');

  // Show the bottom nav bar only for the main app views
  document.getElementById('main-nav').style.display = MAIN_VIEWS.includes(viewId) ? 'flex' : 'none';

  // Highlight the matching nav item
  document.querySelectorAll('.nav-item').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === viewId);
  });

  // Trigger data loads for views that need fresh data every visit
  if (viewId === 'view-dashboard') {
    loadDashboard();
    if (window.bootSos) window.bootSos();
    if (window.initDispatchAlerts) window.initDispatchAlerts();
    if (window.initMessages) window.initMessages();
  }
  if (viewId === 'view-history')   loadHistory();
  if (viewId === 'view-meter') {
    if (window.initMeter) window.initMeter({
      billingEnabled: !!(window.__APP_CONFIG__ && window.__APP_CONFIG__.billingEnabled),
      meterAccess:    !!(driverProfile && driverProfile.meter_access),
    });
  }
  if (viewId === 'view-schedule')  loadSchedule();
  if (viewId === 'view-account') {
    if (window.renderAccountSubscription) window.renderAccountSubscription(driverProfile);
    if (window.initAccountSmsToggle)      window.initAccountSmsToggle(driverProfile);
  }

  window.scrollTo(0, 0);
}

// ─── Route logged-in driver to the right view based on account state ──────────
// Called after login, registration, and on boot when a session exists.
function routeDriver(profile) {
  driverProfile = profile;

  // When billing is disabled (BILLING_ENABLED=false on the server), skip all
  // email-verification and subscription gates and go straight to the dashboard.
  if (!window.__APP_CONFIG__.billingEnabled) {
    showView('view-dashboard');
    return;
  }

  // 1. Email not verified → show verification screen
  if (!profile.email_verified_at) {
    if (window.prepareVerifyEmailView) window.prepareVerifyEmailView(profile);
    showView('view-verify-email');
    return;
  }

  // 2. No active subscription → show billing screen
  const activeSubs = ['trialing', 'active'];
  if (!activeSubs.includes(profile.subscription_status)) {
    if (window.prepareBillingView) window.prepareBillingView(profile);
    showView('view-billing');
    return;
  }

  // 3. Subscription live — route by which service(s) they hold. A meter-only
  //    driver (queue_access false, meter_access true) opens straight to the Meter
  //    with the queue tabs hidden; everyone with queue lands on the dashboard.
  //    queue_access is treated as true when the flag is absent (older profile
  //    payload) so an existing queue driver is never misrouted.
  applyServiceNav(profile);
  const hasQueue = profile.queue_access !== false;
  const hasMeter = !!profile.meter_access;
  if (!hasQueue && hasMeter) {
    showView('view-meter');
  } else {
    showView('view-dashboard');
  }
}

// ─── Service-based nav gating ─────────────────────────────────────────────────
// Hide the queue-only tabs (Home / Schedule / History) for a meter-only driver.
// The Meter and Account tabs always show. No-op when billing is disabled (staging
// / soft-launch) — everything is unlocked there.
const QUEUE_TABS = ['view-dashboard', 'view-schedule', 'view-history'];
function applyServiceNav(profile) {
  const items = document.querySelectorAll('#main-nav .nav-item');
  if (!window.__APP_CONFIG__ || !window.__APP_CONFIG__.billingEnabled) {
    items.forEach((b) => { b.style.display = ''; });
    return;
  }
  const hasQueue = profile ? profile.queue_access !== false : true;
  items.forEach((btn) => {
    btn.style.display = QUEUE_TABS.includes(btn.dataset.view) && !hasQueue ? 'none' : '';
  });
}

// ─── Mid-session subscription lapse ───────────────────────────────────────────
// Called by the shared api() helper whenever any request returns 402. The
// subscription ended while the app was open (Stripe cancellation / failed
// payment landed after boot), so the routeDriver gate never re-ran. Re-fetch
// the profile — intentionally NOT behind requireSubscription, so it can't 402
// and loop — and re-route to the billing lockout screen.
// Keep the in-memory profile's meter flag in step after the driver buys or
// cancels the meter add-on, so re-entering the meter tab reflects the new state
// without a full profile refetch.
window.onMeterAccessChanged = (hasAccess) => {
  if (driverProfile) driverProfile.meter_access = !!hasAccess;
};

// Keep the in-memory queue flag + nav in step when the driver adds or drops the
// queue service from Account → Your Services (revealing/hiding the queue tabs).
window.onQueueAccessChanged = (hasAccess) => {
  if (driverProfile) driverProfile.queue_access = !!hasAccess;
  applyServiceNav(driverProfile);
};

let reroutingSubscriptionLapse = false;
window.onSubscriptionRequired = async (data) => {
  // A per-service 402 (meter_* or queue_* — the access gate, or a declined
  // add-on charge) is NOT a main-subscription lapse. The meter screen / the
  // Account → Your Services card handle these inline (paywall + error). Don't
  // bounce the whole app to the billing lockout screen, which would also yank the
  // driver off the paywall right after a failed unlock.
  if (data && typeof data.error === 'string'
      && (data.error.startsWith('meter_') || data.error.startsWith('queue_'))) return;

  if (reroutingSubscriptionLapse) return;
  reroutingSubscriptionLapse = true;
  try {
    const profile = await api('/api/driver/profile');
    routeDriver(profile);
  } catch {
    // Session itself is dead (401/403) — the existing auth handling applies
    // on the next boot; nothing sensible to render from here.
  } finally {
    reroutingSubscriptionLapse = false;
  }
};

// ─── Nav bar click wiring ─────────────────────────────────────────────────────
document.querySelectorAll('.nav-item').forEach(btn => {
  btn.addEventListener('click', () => showView(btn.dataset.view));
});

// ─── Resend verification email button ─────────────────────────────────────────
document.getElementById('btn-resend-verification').addEventListener('click', async function () {
  this.disabled = true;
  this.textContent = 'Sending…';
  try {
    await api('/api/auth/driver/resend-verification', { method: 'POST' });
    showToast('Verification email sent — check your inbox!', 'success');
    this.textContent = '✓ Sent';
  } catch (err) {
    showToast(err.message, 'error');
    this.disabled = false;
    this.textContent = 'Resend verification email';
  }
});

// ─── Service worker update handling (prompt, never auto-reload) ───────────────
// When sw.js bumps its CACHE_VERSION the browser installs the new worker in the
// background, but it now WAITS instead of taking over (sw.js no longer calls
// skipWaiting on install). We surface a small, persistent "Update available" bar;
// only when the driver taps Refresh do we tell the waiting worker to activate,
// which fires 'controllerchange' and we reload once. Nothing reloads on its own —
// no surprise refresh mid-shift.
if ('serviceWorker' in navigator) {
  // True on return visits (a worker already controls the page). Used to ignore
  // the one controllerchange that fires on first-ever install (clients.claim),
  // so a first launch never reloads itself.
  let hadController = !!navigator.serviceWorker.controller;
  let refreshing   = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController) { hadController = true; return; } // first install — don't reload
    if (refreshing) return;                               // guard double-fire
    refreshing = true;
    window.location.reload();
  });

  navigator.serviceWorker.ready.then((reg) => {
    const offerUpdate = (worker) => {
      if (!worker) return;
      showUpdateBar(() => worker.postMessage({ type: 'SKIP_WAITING' }));
    };
    // A worker may already be waiting from an update check on an earlier page.
    if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);
    // Future updates: installing → installed while a controller exists = an update.
    reg.addEventListener('updatefound', () => {
      const nw = reg.installing;
      if (!nw) return;
      nw.addEventListener('statechange', () => {
        if (nw.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(nw);
      });
    });
    // Drivers keep the PWA open for a whole shift, so re-check for a deploy
    // periodically rather than only on navigation.
    setInterval(() => reg.update().catch(() => {}), 30 * 60 * 1000);
  }).catch(() => {});
}

// Persistent "Update available" bar (no auto-dismiss). Tapping Refresh activates
// the waiting worker; the controllerchange handler above then reloads once.
// Self-contained styling so it works regardless of app CSS.
function showUpdateBar(onRefresh) {
  if (document.getElementById('sw-update-bar')) return;
  const bar = document.createElement('div');
  bar.id = 'sw-update-bar';
  bar.style.cssText =
    'position:fixed;left:50%;bottom:calc(16px + env(safe-area-inset-bottom));' +
    'transform:translateX(-50%);z-index:99999;display:flex;align-items:center;' +
    'gap:12px;background:#1f2937;color:#fff;padding:10px 12px 10px 16px;' +
    'border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.35);' +
    'font:500 14px system-ui,-apple-system,sans-serif;max-width:92vw;';
  const msg = document.createElement('span');
  msg.textContent = 'A new version is available.';
  const btn = document.createElement('button');
  btn.textContent = 'Refresh';
  btn.style.cssText =
    'background:#3b82f6;color:#fff;border:0;border-radius:8px;padding:8px 16px;' +
    'font:600 14px system-ui,-apple-system,sans-serif;cursor:pointer;flex:none;';
  btn.addEventListener('click', () => {
    btn.disabled = true;
    btn.textContent = 'Updating…';
    onRefresh();
  });
  bar.append(msg, btn);
  document.body.appendChild(bar);
}

// ─── Manual refresh fallback ─────────────────────────────────────────────────
// The controllerchange handler above auto-reloads when sw.js bumps its
// CACHE_VERSION. But if the SW didn't change yet the UI looks stale (e.g.
// a hotfix shipped without a version bump, or the SW hasn't re-checked),
// users in standalone PWA mode have no pull-to-refresh. This button forces
// an SW update check, purges caches, then reloads from network.
document.getElementById('btn-refresh-app')?.addEventListener('click', async function () {
  const original = this.textContent;
  this.disabled  = true;
  this.innerHTML = '<span class="spinner"></span> Refreshing…';
  try {
    if ('serviceWorker' in navigator) {
      const reg = await navigator.serviceWorker.getRegistration();
      if (reg) await reg.update().catch(() => {});
    }
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map(k => caches.delete(k)));
    }
  } catch { /* ignore — reload is still useful */ }
  window.location.reload();
  // Keep the button in its loading state until the reload happens
  setTimeout(() => { this.disabled = false; this.textContent = original; }, 5000);
});

// ─── Boot ─────────────────────────────────────────────────────────────────────
// Try to load the profile using the existing session cookie.
// Success → routeDriver() picks the right screen based on account state.
// Failure (401 / network error) → show the login screen.
window.__APP_CONFIG__ = { billingEnabled: true }; // safe default until fetched
(async () => {
  // Load server-side feature flags first so routeDriver() has them available
  try {
    window.__APP_CONFIG__ = await api('/api/config');
  } catch { /* keep default */ }
  const params   = new URLSearchParams(window.location.search);
  const resetTok = params.get('reset');
  const verified = params.get('verified');
  const billing  = params.get('billing');

  // Clean query string from URL bar so Back button doesn't re-trigger
  if (resetTok || verified || billing) {
    window.history.replaceState({}, '', window.location.pathname);
  }

  // ── ?reset=TOKEN — show set-new-password form ──────────────────────────────
  if (resetTok) {
    document.getElementById('reset-token').value = resetTok;
    showView('view-reset-password');
    return;
  }

  // ── Check existing session ─────────────────────────────────────────────────
  try {
    const profile = await api('/api/driver/profile');

    // ?verified=success — email just verified, patch local state then re-route
    if (verified === 'success') {
      profile.email_verified_at = profile.email_verified_at || new Date().toISOString();
      showToast('✅ Email verified! Setting up billing…', 'success');
    } else if (verified === 'expired') {
      showToast('Verification link expired. Please request a new one.', 'error');
    }

    // ?billing=success — Stripe checkout just completed. Don't gamble on the
    // webhook having landed: ask the server to verify the subscription against
    // Stripe directly and sync the row now. Only if that fails do we fall back
    // to the old profile poll (webhook race).
    if (billing === 'success') {
      let resolved = ['trialing', 'active'].includes(profile.subscription_status);
      if (!resolved) {
        try {
          const sync = await api('/api/auth/driver/sync-subscription', { method: 'POST' });
          if (sync.subscription_status) profile.subscription_status = sync.subscription_status;
          resolved = ['trialing', 'active'].includes(profile.subscription_status);
        } catch { /* fall back to polling below */ }
      }
      if (!resolved) {
        for (let i = 0; i < 4 && !resolved; i++) {
          await new Promise(r => setTimeout(r, 2000));
          try {
            const fresh = await api('/api/driver/profile');
            Object.assign(profile, fresh);
            resolved = ['trialing', 'active'].includes(profile.subscription_status);
          } catch { break; }
        }
      }
      if (resolved) {
        showToast('🎉 Subscription active — welcome to SAN Queue!', 'success');
      } else {
        showToast('Billing is being processed — if access is still blocked in a minute, refresh the page.', 'success');
      }
    } else if (billing === 'canceled') {
      showToast('Billing setup was canceled. You can try again any time.', 'error');
    } else if (billing === 'portal-return') {
      // Back from the Stripe Billing Portal. Two cases to self-heal without a
      // manual refresh, neither of which may depend on a webhook landing:
      //   • card update while past_due → the open invoice must be charged. Ask
      //     the server to sync against Stripe, which settles the balance on the
      //     new card synchronously (syncSubscriptionFromStripe) and flips the
      //     driver active — covers the "card updated but not charged" lockout
      //     even when payment_method.attached never arrives.
      //   • immediate cancel → status flips the other way; routing on the synced
      //     status drops them onto the lockout screen right away.
      (async () => {
        try {
          const sync = await api('/api/auth/driver/sync-subscription', { method: 'POST' });
          if (['trialing', 'active'].includes(sync.subscription_status)) {
            const fresh = await api('/api/driver/profile');
            showToast('🎉 Subscription active — welcome to SAN Queue!', 'success');
            routeDriver(fresh);
            return;
          }
        } catch { /* fall through to the status-change poll below */ }
        for (let i = 0; i < 4; i++) {
          await new Promise(r => setTimeout(r, 1500));
          try {
            const fresh = await api('/api/driver/profile');
            if (fresh.subscription_status !== profile.subscription_status) {
              routeDriver(fresh);
              return;
            }
          } catch { return; }
        }
      })();
    }

    routeDriver(profile);
  } catch {
    // Not logged in
    if (verified === 'success') {
      showView('view-login');
      showToast('✅ Email verified! Please log in to set up billing.', 'success');
    } else if (verified === 'expired') {
      showView('view-login');
      showToast('Verification link expired. Log in and request a new one.', 'error');
    } else if (verified === 'inactive') {
      // Email was verified but the account is deactivated — skip the login
      // step entirely and route straight to the contact-admin page.
      showView('view-inactive');
      showToast('Email verified. Your account is currently inactive — please contact the admin.', 'info', 8000);
    } else {
      showView('view-login');
    }
  }
})();
