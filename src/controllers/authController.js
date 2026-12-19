const bcrypt            = require('bcryptjs');
const crypto            = require('crypto');
const Driver            = require('../models/Driver');
const Admin             = require('../models/Admin');
const { encrypt }       = require('../services/cryptoService');
const { generateToken } = require('../middleware/auth');
const { nodeEnv, appUrl: APP_URL_ENV } = require('../config/env');
const { sendVerificationEmail, sendPasswordResetEmail, APP_URL } = require('../services/emailService');
const stripeService     = require('../services/stripeService');
const { noteLogin }     = require('../middleware/loginAudit');

// ─── Token helpers ────────────────────────────────────────────────────────────
function makeToken()  { return crypto.randomBytes(32).toString('hex'); }
function hoursFromNow(h) { return new Date(Date.now() + h * 60 * 60 * 1000); }

// 'lax' lets the JWT cookie ride along on top-level navigations from external
// sites (e.g. when Stripe Checkout redirects back to /?billing=success).
// 'strict' would block the cookie on that redirect, sending the user to the
// login screen and breaking the post-checkout flow.
// CSRF protection is still preserved — 'lax' blocks cross-site embedded
// contexts (iframes, image tags, etc.).
const COOKIE_OPTS = {
  httpOnly: true,
  sameSite: 'lax',
  secure:   nodeEnv === 'production',
};

// ─── Public SAN credential check (used by the registration form) ──────────────
// Lets a prospective driver test their SAN eDispatch username/password before
// signing up. Unauthenticated but rate-limited (loginLimiter on the route) and
// it performs the same login-only round-trip the bot uses. No driverId, so it
// only classifies — it never touches the per-driver lockout breaker.
async function verifySanCredentials(req, res, next) {
  try {
    const { sanUsername, sanPassword, vehicleNumber } = req.body;
    const { verifyCredentials } = require('../services/botService');
    const check = await verifyCredentials({
      sanUsername:   String(sanUsername).trim(),
      sanPassword:   String(sanPassword),
      vehicleNumber: vehicleNumber ? String(vehicleNumber).trim() : undefined,
    });
    const message = check.verified === true
      ? 'SAN eDispatch login confirmed — these credentials work.'
      : check.verified === false
        ? 'SAN eDispatch rejected this username or password.'
        : "Couldn't reach SAN eDispatch to verify — please try again in a moment.";
    res.json({ ...check, message });
  } catch (err) {
    next(err);
  }
}

async function registerDriver(req, res, next) {
  try {
    const { name, phone, appPassword, sanUsername, sanPassword, vehicleNumber, scheduledTime, scheduledDays, daySchedules, smsOptIn } = req.body;
    const email = req.body.email ? req.body.email.toLowerCase().trim() : null;

    // Which service(s) the driver picked at the top of registration. Queue signups
    // need SAN eDispatch credentials; a meter-only signup has no SAN login/cab and
    // supplies none.
    const services   = normalizeServices(req.body.services);
    const wantsQueue = services.includes('queue');

    if (email) {
      const existing = await Driver.findByEmail(email);
      if (existing) {
        const err = new Error('Email already registered');
        err.statusCode = 409;
        throw err;
      }
    }

    // Queue signups must supply SAN eDispatch credentials + a vehicle number;
    // meter-only signups don't use the SAN queue, so those fields are skipped.
    if (wantsQueue && (!sanUsername || !sanPassword || !vehicleNumber)) {
      const err = new Error('SAN eDispatch username, password and vehicle number are required for Queue Management.');
      err.statusCode = 400;
      throw err;
    }

    // Vehicle-number uniqueness only applies when one was supplied (queue signups).
    if (vehicleNumber) {
      const existingVehicle = await Driver.findByVehicleNumber(vehicleNumber);
      if (existingVehicle) {
        const err = new Error('Vehicle number already registered');
        err.statusCode = 409;
        throw err;
      }
    }

    // Authoritative SAN credential check — the client gates the Register button
    // on this same test, but never trust the client. A confirmed rejection
    // blocks signup (no point creating an account the bot can never log into);
    // an unreachable SAN does NOT block (don't strand a real driver over our own
    // connectivity blip — they can fix/verify later from the dashboard). Skipped
    // entirely for a meter-only signup (no SAN login to check).
    if (wantsQueue) {
      try {
        const { verifyCredentials } = require('../services/botService');
        const check = await verifyCredentials({ sanUsername, sanPassword, vehicleNumber });
        if (check.verified === false) {
          const err = new Error('SAN eDispatch rejected these credentials — check your username and password.');
          err.statusCode = 400;
          throw err;
        }
      } catch (err) {
        if (err.statusCode) throw err; // our 400 above — propagate
        console.warn('[Auth] SAN verify could not run during registration:', err.message); // unreachable → allow
      }
    }

    // Schedule fields are configured after registration via the dashboard
    // (drivers pick time-based OR position-based mode). Only build a
    // day_schedules payload here if the caller actually supplied one — we
    // explicitly do NOT default to "all days at 05:00" because that turned
    // into a real bug: drivers who later set up a position schedule could
    // still get auto-checked-in at 5 AM if the time fields weren't cleared
    // by a subsequent edit.
    let daySchedulesJson = null;
    if (daySchedules) {
      daySchedulesJson = daySchedules; // already a JSON string from frontend
    } else if (scheduledTime) {
      const activeDays = (scheduledDays || '0,1,2,3,4,5,6').split(',').map(String);
      const ds = {};
      for (let d = 0; d < 7; d++) {
        ds[String(d)] = activeDays.includes(String(d)) ? scheduledTime : null;
      }
      daySchedulesJson = JSON.stringify(ds);
    }

    // Build verification token if email supplied
    const verificationToken   = email ? makeToken()       : null;
    const verificationExpires = email ? hoursFromNow(24)  : null;

    const driver = await Driver.create({
      name,
      phone:                          phone        || null,
      email:                          email        || null,
      app_password:                   await bcrypt.hash(appPassword, 10),
      san_username:                   wantsQueue ? sanUsername : null,
      san_password:                   wantsQueue ? encrypt(sanPassword) : null,
      vehicle_number:                 wantsQueue ? vehicleNumber : null,
      scheduled_time:                 scheduledTime || null,
      scheduled_days:                 scheduledTime ? (scheduledDays || '0,1,2,3,4,5,6') : null,
      day_schedules:                  daySchedulesJson,
      email_verification_token:       verificationToken,
      email_verification_expires_at:  verificationExpires,
      // Telnyx compliance: SMS only goes to drivers who explicitly checked the
      // opt-in box at signup. Anything else (omitted, false, "no") → false.
      sms_opt_in:                     smsOptIn === true || smsOptIn === 'true',
    });

    // Send verification email (non-blocking — a failure here shouldn't break registration)
    if (email && verificationToken) {
      sendVerificationEmail(driver, verificationToken).catch((err) =>
        console.error('[Email] Failed to send verification email:', err.message),
      );
    }

    const token = generateToken(driver.id, 'driver');
    res.cookie('token', token, { ...COOKIE_OPTS, maxAge: 30 * 24 * 60 * 60 * 1000 });
    res.status(201).json({ driver });
  } catch (err) {
    next(err);
  }
}

async function loginDriver(req, res, next) {
  try {
    const { vehicleNumber, appPassword } = req.body;
    const email = req.body.email ? req.body.email.toLowerCase().trim() : null;

    const record = email
      ? await Driver.findByEmail(email)
      : await Driver.findByVehicleNumber(vehicleNumber);

    // Fetch full record (with hashed password) only after we know the driver exists
    const driver = record ? await Driver.findByIdWithCredentials(record.id) : null;

    const passwordMatch = driver && await bcrypt.compare(appPassword, driver.app_password);
    if (!driver || !passwordMatch) {
      noteLogin(res, driver
        ? { accountId: driver.id, reason: 'bad_password' }
        : { reason: 'unknown_account' });
      const err = new Error('Invalid credentials');
      err.statusCode = 401;
      throw err;
    }

    // Refuse to issue a token for an inactive account. The credentials WERE
    // valid (so 401 would be misleading), but the account is not authorized
    // to use the app. 403 + accountInactive flag lets the client render a
    // dedicated "contact admin" screen instead of looping back to login.
    //
    // Exception: a billing-locked driver (deactivated by the card-enforcement
    // sweep — carries a card_required_by stamp) CAN log in, so they can add a
    // card and self-reactivate. requireSubscription keeps them confined to the
    // billing screen until they pay.
    if (!driver.is_active && !driver.card_required_by) {
      console.log(`[Auth] Login blocked — driver ${driver.id} (#${driver.vehicle_number}) is inactive`);
      noteLogin(res, { accountId: driver.id, reason: 'inactive' });
      return res.status(403).json({
        error: 'Your account is inactive. Please contact the admin to reactivate it.',
        accountInactive: true,
      });
    }

    noteLogin(res, { accountId: driver.id });
    const token = generateToken(driver.id, 'driver');
    const { app_password, san_password, ...safeDriver } = driver;
    res.cookie('token', token, { ...COOKIE_OPTS, maxAge: 30 * 24 * 60 * 60 * 1000 });
    res.json({ driver: safeDriver });
  } catch (err) {
    next(err);
  }
}

async function loginAdmin(req, res, next) {
  try {
    const { username, password } = req.body;

    const admin = await Admin.findByUsername(username);
    const passwordMatch = admin && await bcrypt.compare(password, admin.password_hash);

    if (!admin || !passwordMatch) {
      noteLogin(res, admin
        ? { accountId: admin.id, reason: 'bad_password' }
        : { reason: 'unknown_account' });
      const err = new Error('Invalid admin credentials');
      err.statusCode = 401;
      throw err;
    }

    noteLogin(res, { accountId: admin.id });
    const token = generateToken(admin.id, 'admin', '7d');
    res.cookie('token', token, { ...COOKIE_OPTS, maxAge: 7 * 24 * 60 * 60 * 1000 });
    res.json({ admin: { id: admin.id, username: admin.username, role: admin.role || 'super_admin' } });
  } catch (err) {
    next(err);
  }
}

// ─── Forgot password — send reset link via email ──────────────────────────────
async function forgotPassword(req, res, next) {
  try {
    const email = req.body.email ? req.body.email.toLowerCase().trim() : '';
    const driver = await Driver.findByEmail(email);

    // Always return the same response — protects against email enumeration
    // by attackers and avoids hinting that a deactivated account exists.
    const genericOk = { message: 'If that email is registered, you will receive a reset link shortly.' };

    if (!driver) return res.json(genericOk);

    // Skip the reset email for inactive drivers — the reset path can't help
    // them, and sending a "click to reset" link gives them false hope that
    // they'll be able to log in afterwards. Admin sees it in logs so they
    // can reach out if the deactivation was a mistake.
    if (!driver.is_active) {
      console.log(`[Auth] forgotPassword: skipped reset email for inactive driver ${driver.id} (#${driver.vehicle_number})`);
      return res.json(genericOk);
    }

    const resetToken   = makeToken();
    const resetExpires = hoursFromNow(1);

    await Driver.update(driver.id, {
      password_reset_token:      resetToken,
      password_reset_expires_at: resetExpires,
    });

    sendPasswordResetEmail(driver, resetToken).catch((err) =>
      console.error('[Email] Failed to send reset email:', err.message),
    );

    res.json(genericOk);
  } catch (err) {
    next(err);
  }
}

// ─── Reset password — confirm with token + new password ──────────────────────
async function resetDriverPassword(req, res, next) {
  try {
    const { token, newPassword } = req.body;

    const driver = token ? await Driver.findByResetToken(token) : null;

    if (!driver || !driver.password_reset_expires_at || new Date() > new Date(driver.password_reset_expires_at)) {
      const err = new Error('Reset link is invalid or has expired.');
      err.statusCode = 400;
      throw err;
    }

    await Driver.update(driver.id, {
      app_password:              await bcrypt.hash(newPassword, 10),
      password_reset_token:      null,
      password_reset_expires_at: null,
    });

    // Honest post-reset message: if the account is still inactive (e.g., admin
    // pre-staged a deactivation and the reset link was generated before),
    // tell the driver they need to contact the admin instead of luring them
    // back to a login screen that will only show the inactive page again.
    if (!driver.is_active) {
      return res.json({
        message: 'Password updated. Please contact the admin to reactivate your account before logging in.',
        accountInactive: true,
      });
    }
    res.json({ message: 'Password updated successfully. You can now log in.' });
  } catch (err) {
    next(err);
  }
}

// ─── Verify email — called via link in the verification email ─────────────────
async function verifyEmail(req, res) {
  const { token } = req.query;
  const driver = token ? await Driver.findByVerificationToken(token) : null;

  if (!driver || !driver.email_verification_expires_at || new Date() > new Date(driver.email_verification_expires_at)) {
    return res.redirect(`${APP_URL}/?verified=expired`);
  }

  await Driver.update(driver.id, {
    email_verified_at:              new Date(),
    email_verification_token:       null,
    email_verification_expires_at:  null,
  });

  // Different post-verify state for inactive drivers — the client renders a
  // "verified, but account is inactive" message instead of the celebratory
  // success state that implies they can now use the app.
  const verifiedState = driver.is_active ? 'success' : 'inactive';
  res.redirect(`${APP_URL}/?verified=${verifiedState}`);
}

// ─── Resend verification email (requires driver to be logged in) ──────────────
async function resendVerification(req, res, next) {
  try {
    const driver = await Driver.findById(req.driverId);

    if (!driver.email) {
      const err = new Error('No email address on your account.');
      err.statusCode = 400;
      throw err;
    }
    if (driver.email_verified_at) {
      return res.json({ message: 'Email is already verified.' });
    }

    const verificationToken   = makeToken();
    const verificationExpires = hoursFromNow(24);

    await Driver.update(driver.id, {
      email_verification_token:      verificationToken,
      email_verification_expires_at: verificationExpires,
    });

    await sendVerificationEmail(driver, verificationToken);
    res.json({ message: 'Verification email sent.' });
  } catch (err) {
    next(err);
  }
}

// ─── Sync a driver's subscription state directly from Stripe ─────────────────
// Webhooks are the normal write path for subscription_status, but the paywall
// return flow can't depend on them alone: delivery can lag past the boot poll,
// and in the installed PWA the Stripe redirect can land in a different browser
// context entirely. This reads Stripe truth on demand and mirrors the webhook
// handlers' update semantics onto the driver row.
//
// Returns the fresh Stripe status (string), or null when the driver has no
// Stripe customer / no subscription at all (row left untouched).
async function syncSubscriptionFromStripe(driver) {
  if (!driver.stripe_customer_id) return null;

  const subs = await stripeService.listSubscriptions(driver.stripe_customer_id);
  let sub    = stripeService.pickRelevantSubscription(subs);
  if (!sub) return null;

  // Webhook-independent reactivation. The reactivate flow collects a card in
  // setup-mode Checkout (card SAVED, not charged); the charge was deferred to the
  // async checkout.session.completed webhook. When that webhook lagged or never
  // arrived, the card was saved but the open invoice was never paid — the driver
  // stayed past_due and stranded on the paywall ("card updated but not charged").
  // This endpoint is exactly the path the paywall hits on return / re-focus /
  // manual refresh, so settle the open balance HERE, synchronously, instead of
  // waiting on the webhook. Best-effort: never let a settle failure break sync.
  if (sub.status === 'past_due') {
    try {
      const settle = await stripeService.settleOpenBalanceNow({
        customerId:     driver.stripe_customer_id,
        subscriptionId: sub.id,
      });
      if (settle.settled) {
        console.log(`[Billing Sync] Driver ${driver.id} past_due settled synchronously — ${settle.paidCount}/${settle.attempted} invoice(s) paid ($${(settle.amountPaid / 100).toFixed(2)}), status → ${settle.newStatus || 'unknown'}`);
        if (settle.newStatus) sub = { ...sub, status: settle.newStatus };
      } else if (settle.lastFailureReason) {
        // New card declined too — record why for the Payment Required screen so
        // the driver doesn't retry the same bad card blind.
        await Driver.update(driver.id, { last_payment_error: settle.lastFailureReason });
      }
    } catch (err) {
      console.error(`[Billing Sync] Driver ${driver.id} synchronous settle failed: ${err.message}`);
    }
  }

  const isLive = ['active', 'trialing'].includes(sub.status);
  // Service access is derived from Stripe truth: the live subscription must carry
  // that service's price as a line item. A lapsed/canceled sub ⇒ no access to
  // either. Queue and meter are independent line items now.
  const meterAccess = isLive && stripeService.subscriptionHasMeter(sub);
  const queueAccess = isLive && stripeService.subscriptionHasQueue(sub);
  await Driver.update(driver.id, {
    stripe_subscription_id: sub.id,
    subscription_status:    sub.status,
    meter_access:           meterAccess,
    queue_access:           queueAccess,
    trial_ends_at:          sub.trial_end ? new Date(sub.trial_end * 1000) : null,
    subscription_cancel_at: (sub.cancel_at_period_end && sub.cancel_at)
      ? new Date(sub.cancel_at * 1000)
      : null,
    // A live subscription means a card was collected — same treatment as the
    // checkout.session.completed webhook: lift any card-enforcement lock,
    // re-activate a driver the sweep had deactivated, and drop any stale
    // decline reason from a previous failed attempt.
    ...(isLive ? { is_active: true, card_required_by: null, last_payment_error: null } : {}),
  });

  if (driver.subscription_status !== sub.status) {
    console.log(`[Billing Sync] Driver ${driver.id} subscription_status: ${driver.subscription_status || 'none'} → ${sub.status} (from Stripe)`);
  }
  return sub.status;
}

// POST /api/auth/driver/sync-subscription — called by the paywall when the
// driver returns from Checkout (billing=success boot, app re-focus, manual
// refresh button). Intentionally NOT behind requireSubscription: the caller is
// by definition locked out. Returns { subscription_status }.
async function syncSubscription(req, res, next) {
  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) {
      const err = new Error('Driver not found');
      err.statusCode = 404;
      throw err;
    }

    const status = await syncSubscriptionFromStripe(driver);
    res.json({ subscription_status: status ?? driver.subscription_status ?? null });
  } catch (err) {
    next(err);
  }
}

// Validate the service selection from the registration / checkout request down
// to the two sellable services. Unknown or empty input defaults to ['queue'] so
// an older client that doesn't send `services` behaves exactly as before.
const SELLABLE_SERVICES = ['queue', 'meter'];
function normalizeServices(input) {
  const arr = Array.isArray(input)
    ? input
    : (typeof input === 'string' ? input.split(',') : []);
  const picked = [...new Set(arr.map((s) => String(s).trim().toLowerCase()))]
    .filter((s) => SELLABLE_SERVICES.includes(s));
  return picked.length ? picked : ['queue'];
}

// ─── Create Stripe Checkout Session ──────────────────────────────────────────
// Returns { url } — the frontend redirects the driver to Stripe's hosted page.
async function createCheckoutSession(req, res, next) {
  try {
    const driver = await Driver.findByIdWithCredentials(req.driverId);
    if (!driver) {
      const err = new Error('Driver not found');
      err.statusCode = 404;
      throw err;
    }
    if (!driver.email_verified_at) {
      const err = new Error('Please verify your email address before setting up billing.');
      err.statusCode = 403;
      throw err;
    }

    // Duplicate-subscription guard: a driver stuck on a stale paywall after
    // paying (webhook lagged / PWA return gap) will tap Subscribe again. If
    // Stripe already holds a live subscription for them, don't sell a second
    // one — sync the row from Stripe truth and tell the frontend to let them in.
    if (driver.stripe_customer_id) {
      const status = await syncSubscriptionFromStripe(driver);
      if (['active', 'trialing'].includes(status)) {
        console.log(`[Billing] Driver ${driver.id} create-checkout skipped — live subscription already on Stripe (${status})`);
        return res.json({ already_subscribed: true, subscription_status: status });
      }
    }

    // Reuse existing Stripe customer or create a new one
    let customerId = driver.stripe_customer_id;
    if (!customerId) {
      const customer = await stripeService.createCustomer(driver);
      customerId = customer.id;
      await Driver.update(driver.id, { stripe_customer_id: customerId });
    }

    const session = await stripeService.createCheckoutSession({
      customerId,
      driverId: driver.id,
      // Which service(s) the driver chose at registration: queue, meter, or both.
      services: normalizeServices(req.body && req.body.services),
      // Charged at checkout instead of getting a fresh trial:
      //   • grandfathered drivers who already had free access (carry a
      //     card_required_by stamp) — they're reactivating, not signing up.
      //   • drivers whose subscription ended (canceled/unpaid) — otherwise
      //     cancel → resubscribe would mint a new 14-day trial every cycle.
      skipTrial: !!driver.card_required_by
        || ['canceled', 'unpaid'].includes(driver.subscription_status),
    });

    res.json({ url: session.url });
  } catch (err) {
    next(err);
  }
}

// ─── Reactivate after a failed payment (re-add card + immediate charge) ───────
// Routes by the driver's LIVE Stripe status (resolved on demand), never by the
// ids on our row — those persist after dunning cancels the subscription, which
// is what used to strand long-locked-out drivers on a setup-mode flow with no
// payable invoice (card saved, nothing charged, still paywalled):
//   • already active/trialing on Stripe → let them in (no new session)
//   • live & past_due                   → setup-mode Checkout; the webhook pays
//                                         the open invoice immediately
//   • canceled / unpaid / none          → fresh subscription Checkout, charged
//                                         at checkout so they're reactivated the
//                                         moment they add a valid card
async function reactivateCheckout(req, res, next) {
  try {
    const driver = await Driver.findByIdWithCredentials(req.driverId);
    if (!driver) {
      const err = new Error('Driver not found');
      err.statusCode = 404;
      throw err;
    }
    if (!driver.email_verified_at) {
      const err = new Error('Please verify your email address before setting up billing.');
      err.statusCode = 403;
      throw err;
    }

    // Resolve the driver's REAL subscription state from Stripe before choosing a
    // flow. The stripe_customer_id / stripe_subscription_id on our row PERSIST
    // after Stripe's dunning cancels the subscription, so routing off the row
    // alone sends long-locked-out drivers down a setup-mode flow that has no
    // payable invoice — the card saves but nothing charges or reactivates them.
    let liveStatus = null;
    if (driver.stripe_customer_id) {
      liveStatus = await syncSubscriptionFromStripe(driver);
      // Already paid (webhook lagged / PWA return gap) — let them straight in.
      if (['active', 'trialing'].includes(liveStatus)) {
        console.log(`[Billing] Driver ${driver.id} reactivate-checkout skipped — live subscription already on Stripe (${liveStatus})`);
        return res.json({ already_subscribed: true, subscription_status: liveStatus });
      }
    }

    // A still-live past_due subscription CAN be settled in place: collect a card
    // via setup-mode Checkout; the webhook then pays the open invoice IMMEDIATELY
    // (reactivateFromSetupIntent → payAllOpenInvoices), flipping it back to active.
    if (driver.stripe_customer_id && liveStatus === 'past_due') {
      const session = await stripeService.createSetupSession({
        customerId: driver.stripe_customer_id,
        driverId:   driver.id,
      });
      return res.json({ url: session.url });
    }

    // Everything else — no subscription at all, or one that already aged to
    // canceled / unpaid / incomplete — has no reactivatable invoice. Sell a fresh
    // subscription instead, charged at Checkout (skipTrial), so the driver is
    // charged and reactivated the moment they add a valid card.
    let customerId = driver.stripe_customer_id;
    if (!customerId) {
      const customer = await stripeService.createCustomer(driver);
      customerId = customer.id;
      await Driver.update(driver.id, { stripe_customer_id: customerId });
    }
    const checkout = await stripeService.createCheckoutSession({
      customerId,
      driverId:  driver.id,
      skipTrial: true,
    });
    res.json({ url: checkout.url });
  } catch (err) {
    next(err);
  }
}

// ─── Open Stripe Billing Portal ───────────────────────────────────────────────
// Returns { url } — the frontend redirects to Stripe's hosted portal.
async function billingPortal(req, res, next) {
  try {
    const driver = await Driver.findByIdWithCredentials(req.driverId);
    if (!driver) {
      const err = new Error('Driver not found');
      err.statusCode = 404;
      throw err;
    }

    // Grandfathered drivers (migrated from pre-billing era) have
    // subscription_status='active' but no Stripe customer record. Redirect
    // them through Checkout instead of erroring — this creates the customer
    // on first click and self-heals the account.
    if (!driver.stripe_customer_id) {
      if (!driver.email_verified_at) {
        const err = new Error('Please verify your email address before setting up billing.');
        err.statusCode = 403;
        throw err;
      }
      const customer = await stripeService.createCustomer(driver);
      await Driver.update(driver.id, { stripe_customer_id: customer.id });
      const checkout = await stripeService.createCheckoutSession({
        customerId: customer.id,
        driverId:   driver.id,
        skipTrial:  !!driver.card_required_by,
      });
      return res.json({ url: checkout.url });
    }

    const session = await stripeService.createPortalSession(
      driver.stripe_customer_id,
      // ?billing=portal-return → boot re-checks the subscription on arrival, so
      // an immediate cancel lands on the lockout screen without a refresh.
      `${APP_URL_ENV}/app/?billing=portal-return`,
    );

    res.json({ url: session.url });
  } catch (err) {
    next(err);
  }
}

// ─── Resume a subscription scheduled to cancel at period end ──────────────────
// The driver canceled but is still inside the grace window (subscription is
// live, cancel_at is in the future) and tapped "Keep my subscription". Remove
// the scheduled cancellation — no new charge, no new subscription. The Stripe
// webhook (customer.subscription.updated) clears subscription_cancel_at; we also
// clear it here so the banner disappears without waiting on webhook delivery.
async function resumeSubscription(req, res, next) {
  try {
    const driver = await Driver.findByIdWithCredentials(req.driverId);
    if (!driver) {
      const err = new Error('Driver not found');
      err.statusCode = 404;
      throw err;
    }
    // Nothing scheduled to cancel, or no live subscription to resume → the grace
    // window has already passed. Tell the client to re-check: if the sub is gone
    // they belong on the resubscribe flow, not here.
    if (!driver.subscription_cancel_at || !driver.stripe_subscription_id) {
      const err = new Error('No scheduled cancellation to undo. Please refresh and try again.');
      err.statusCode = 409;
      throw err;
    }

    const sub = await stripeService.resumeSubscription(driver.stripe_subscription_id);
    await Driver.update(driver.id, {
      subscription_status:    sub.status,
      subscription_cancel_at: null,
    });

    console.log(`[Auth] Driver ${driver.id} resumed subscription — cancellation removed (status ${sub.status})`);
    res.json({ ok: true, subscription_status: sub.status });
  } catch (err) {
    next(err);
  }
}

function logout(req, res) {
  res.clearCookie('token', { httpOnly: true, sameSite: 'lax', secure: nodeEnv === 'production' });
  res.json({ ok: true });
}

module.exports = {
  registerDriver,
  verifySanCredentials,
  loginDriver,
  loginAdmin,
  logout,
  forgotPassword,
  resetDriverPassword,
  verifyEmail,
  resendVerification,
  createCheckoutSession,
  syncSubscription,
  reactivateCheckout,
  resumeSubscription,
  billingPortal,
};
