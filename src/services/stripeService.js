// ─── Stripe Service ───────────────────────────────────────────────────────────
// Thin wrapper around the Stripe SDK.
// Lazy-initialised so the server doesn't crash at boot when the key is absent
// in dev (tests can still run; billing routes will simply 500 if called).

const { appUrl } = require('../config/env');

let _stripe = null;

function getStripe() {
  if (!_stripe) {
    const key = process.env.STRIPE_SECRET_KEY;
    if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
    const Stripe = require('stripe');
    _stripe = new Stripe(key, { apiVersion: '2024-04-10' });
  }
  return _stripe;
}

/**
 * Create a Stripe Customer for a driver.
 * Called the first time a driver initiates checkout.
 */
async function createCustomer(driver) {
  return getStripe().customers.create({
    email:    driver.email,
    name:     driver.name,
    metadata: {
      driver_id:      String(driver.id),
      vehicle_number: driver.vehicle_number || '',
    },
  });
}

// Length of the free trial for NEW sign-ups, in days. Env-driven (read at
// call-time) so the trial can be turned off (or restored) without a code deploy:
//   • TRIAL_PERIOD_DAYS unset or 0 → NO free trial: the card is charged at
//     Checkout, exactly like the `skipTrial` (grandfathered/reactivation) path.
//   • TRIAL_PERIOD_DAYS=14         → the classic 14-day free trial.
// Non-numeric / negative values coerce to 0 (trial off) — the safe default.
function trialPeriodDays() {
  const n = parseInt(process.env.TRIAL_PERIOD_DAYS ?? '0', 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Compute the trial config for a Checkout Session.
 *
 * Trial OFF (`TRIAL_PERIOD_DAYS` unset/0, the current default): behaves exactly
 * like `skipTrialConfig` — the card is charged at Checkout, with the first
 * charge deferred only if a billing pause is active. This is how the free
 * trial is "turned off" for new customers.
 *
 * Trial ON (`TRIAL_PERIOD_DAYS > 0`): an N-day trial via `trial_period_days`.
 * Stripe collects card details upfront but charges nothing until day N+1.
 *
 * Pause-window override (trial ON only): when `STRIPE_PAUSE_UNTIL` is set to a
 * future epoch (seconds), we run the script-style billing pause for existing
 * subscribers. To keep NEW sign-ups consistent with that — no charges inside
 * the pause window — we extend their trial only as far as needed to clear it.
 * Specifically: `trial_end = max(pauseUntil, now + N days)`. So:
 *   • A driver signing up at the start of a 21-day pause → 21-day trial
 *   • A driver signing up halfway → still gets their normal N-day trial
 *     (their natural end-date falls after pause expiry, no extension needed)
 *
 * Pure / no I/O — exported for unit testing via `_trialConfig`.
 *
 * @param {number} nowSec       — current Unix epoch in seconds
 * @param {number} pauseUntilSec — value of STRIPE_PAUSE_UNTIL (0 = no pause)
 * @returns {{trial_end: number} | {trial_period_days: number} | null}
 */
function trialConfig(nowSec, pauseUntilSec) {
  const days = trialPeriodDays();
  // Trial disabled → charge at Checkout (still honoring any active pause).
  if (days <= 0) {
    return skipTrialConfig(nowSec, pauseUntilSec);
  }
  if (!Number.isFinite(pauseUntilSec) || pauseUntilSec <= nowSec) {
    return { trial_period_days: days };
  }
  const naturalTrialEnd = nowSec + days * 24 * 60 * 60;
  return { trial_end: Math.max(pauseUntilSec, naturalTrialEnd) };
}

/**
 * Compute the subscription config when the trial is intentionally skipped.
 *
 * Used for grandfathered drivers who already had free access and are now
 * reactivating by adding a card — they should be charged at checkout rather
 * than handed a fresh 14-day trial.
 *
 * Pause-window override: if a billing pause is active we must still NOT charge
 * inside the window (consistent with `trialConfig` and pause-subscriptions.js),
 * so we defer the first charge to exactly the pause-end via `trial_end`. No
 * extra 14 days — the moment the pause clears, billing begins.
 *
 * Returns `null` when there is nothing to set (immediate charge at checkout).
 *
 * Pure / no I/O — exported for unit testing via `_skipTrialConfig`.
 */
function skipTrialConfig(nowSec, pauseUntilSec) {
  if (Number.isFinite(pauseUntilSec) && pauseUntilSec > nowSec) {
    return { trial_end: pauseUntilSec };
  }
  return null;
}

/**
 * Create a hosted Checkout Session for a new subscription.
 * The trial period is handled on the subscription_data side so Stripe
 * collects card details upfront but charges nothing until the trial ends.
 *
 * With the free trial OFF (`TRIAL_PERIOD_DAYS` unset/0 — the default), the
 * non-skipTrial path also charges at Checkout, so `skipTrial` becomes a no-op;
 * it only matters when the trial is re-enabled (`TRIAL_PERIOD_DAYS>0`), where
 * it still charges grandfathered/reactivating drivers at Checkout.
 *
 * Pass `skipTrial: true` for grandfathered reactivations — no free trial, the
 * card is charged at checkout (still deferred if a billing pause is active).
 *
 * See `trialConfig` / `skipTrialConfig` above for the pause-window behavior.
 */
async function createCheckoutSession({ customerId, driverId, successUrl, cancelUrl, skipTrial = false, services = ['queue'] }) {
  const lineItems = buildLineItems(services);
  if (!lineItems.length) throw new Error('createCheckoutSession: no valid services selected');

  const pauseUntilSec = parseInt(process.env.STRIPE_PAUSE_UNTIL ?? '0', 10);
  const nowSec        = Math.floor(Date.now() / 1000);

  const subscriptionData = skipTrial
    ? skipTrialConfig(nowSec, pauseUntilSec)
    : trialConfig(nowSec, pauseUntilSec);

  return getStripe().checkout.sessions.create({
    customer:             customerId,
    payment_method_types: ['card'],
    mode:                 'subscription',
    line_items:           lineItems,
    // Omitted entirely when skipTrial has nothing to defer → charge at checkout.
    ...(subscriptionData ? { subscription_data: subscriptionData } : {}),
    success_url:          successUrl || `${appUrl}/?billing=success`,
    cancel_url:           cancelUrl  || `${appUrl}/?billing=canceled`,
    // Store driver_id so the webhook can identify which driver subscribed
    metadata:             { driver_id: String(driverId) },
  });
}

/**
 * Create a hosted Checkout Session in `setup` mode — collects a card on Stripe's
 * hosted page WITHOUT creating a new subscription. Used to re-collect a card for
 * a driver whose existing subscription went `past_due` after a failed payment.
 *
 * The card never touches our servers (no PCI surface). On completion Stripe
 * fires `checkout.session.completed` with `mode: 'setup'`; the webhook then
 * attaches the card and settles the open invoice (see `reactivateFromSetupIntent`).
 *
 * `purpose: 'reactivate'` in metadata lets the webhook distinguish this from any
 * other future setup-mode session.
 */
async function createSetupSession({ customerId, driverId, successUrl, cancelUrl }) {
  return getStripe().checkout.sessions.create({
    customer:             customerId,
    payment_method_types: ['card'],
    mode:                 'setup',
    success_url:          successUrl || `${appUrl}/app/?billing=success`,
    cancel_url:           cancelUrl  || `${appUrl}/app/?billing=canceled`,
    metadata:             { driver_id: String(driverId), purpose: 'reactivate' },
  });
}

// Friendly fallbacks for common decline codes when Stripe supplies no message.
// Stripe's own `message` is already cardholder-appropriate, so these are only
// used when it's absent.
const DECLINE_CODE_TEXT = {
  insufficient_funds: 'Your card has insufficient funds.',
  expired_card:       'Your card has expired.',
  incorrect_cvc:      "Your card's security code is incorrect.",
  card_declined:      'Your card was declined.',
  do_not_honor:       'Your card was declined by your bank.',
  generic_decline:    'Your card was declined.',
};

/**
 * Build the human-readable payment-failure reason we store on the driver row
 * and show on the Payment Required screen / email. Accepts the fields of a
 * PaymentIntent's `last_payment_error` or of a thrown Stripe card error:
 *   { message, declineCode, brand, last4 }
 * Always returns a non-empty string.
 *
 * Pure / no I/O — exported for unit testing via `_formatDeclineReason`.
 */
function formatDeclineReason({ message, declineCode, brand, last4 } = {}) {
  const reason = message
    || DECLINE_CODE_TEXT[declineCode]
    || 'Your card was declined.';
  const card = last4
    ? `${brand ? brand.charAt(0).toUpperCase() + brand.slice(1) : 'Card'} •••• ${last4}: `
    : '';
  // Column is varchar(300) — keep well under it.
  return (card + reason).slice(0, 280);
}

/**
 * Retrieve a PaymentIntent (used by the invoice.payment_failed webhook to read
 * `last_payment_error` — the decline reason shown to the driver).
 */
async function retrievePaymentIntent(paymentIntentId) {
  return getStripe().paymentIntents.retrieve(paymentIntentId);
}

/**
 * Pay EVERY open (finalized, awaiting-payment) invoice for a customer, on the
 * given card. This is the single money-recovery primitive shared by both
 * card-add paths (in-app reactivate + Billing-Portal card swap).
 *
 * Why "all open" and not just the subscription's latest_invoice: a driver can
 * owe more than one missed renewal, and by the time they re-add a card the
 * past_due invoice is often no longer `latest_invoice`. Collecting only the
 * latest silently forgives the rest — the exact leak that gifted a free month.
 *
 * Per-invoice failures are caught and reported (not thrown) so one decline
 * doesn't abandon the others; `allSettled` tells the caller whether the balance
 * is now fully cleared. Idempotent: a paid invoice leaves the `open` set, so
 * re-running is a safe no-op.
 *
 * @returns {{ attempted: number, paidCount: number, amountPaid: number, failed: number, allSettled: boolean }}
 */
async function payAllOpenInvoices(customerId, paymentMethodId) {
  const stripe = getStripe();
  const open   = await stripe.invoices.list({ customer: customerId, status: 'open', limit: 100 });

  const result = { attempted: open.data.length, paidCount: 0, amountPaid: 0, failed: 0, lastFailureReason: null };
  for (const invoice of open.data) {
    try {
      const paid = await stripe.invoices.pay(
        invoice.id,
        paymentMethodId ? { payment_method: paymentMethodId } : {},
      );
      result.paidCount  += 1;
      result.amountPaid += paid.amount_paid || 0;
    } catch (err) {
      result.failed += 1;
      // Card errors carry the cardholder-facing reason — keep it so callers can
      // store/show it (drivers shouldn't retry a bad card blind).
      result.lastFailureReason = formatDeclineReason({
        message:     err.message,
        declineCode: err.decline_code,
      });
      console.error(`[Stripe] Failed to pay invoice ${invoice.id} for ${customerId}: ${err.message}`);
    }
  }
  result.allSettled = result.failed === 0;
  return result;
}

/**
 * Settle a past_due subscription using the card just collected via a setup-mode
 * Checkout Session. Called from the webhook on `checkout.session.completed`.
 *
 * Steps:
 *   1. Resolve the new payment method from the completed SetupIntent.
 *   2. Make it the customer + subscription default (so future renewals use it).
 *   3. Pay ALL outstanding invoices IMMEDIATELY — we don't wait for Stripe's
 *      dunning retries, the driver is charged the moment they add a card.
 *
 * Paying the open invoices transitions the subscription past_due → active, which
 * fires `invoice.payment_succeeded` + `customer.subscription.updated` — both
 * already handled to re-activate the driver. Never throws on a decline; the
 * result reports what settled so the caller/webhook can log it (the subscription
 * simply stays past_due until the balance clears, as before).
 *
 * @returns {{ paymentMethodId: string, invoicePaid: boolean, attempted: number, paidCount: number, amountPaid: number, failed: number, allSettled: boolean }}
 */
async function reactivateFromSetupIntent({ customerId, subscriptionId, setupIntentId }) {
  const stripe = getStripe();

  const si = await stripe.setupIntents.retrieve(setupIntentId);
  const paymentMethodId = si.payment_method;
  if (!paymentMethodId) throw new Error('Setup intent has no payment method attached');

  // Make this card the default for all future charges on the customer.
  await stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: paymentMethodId },
  });

  if (subscriptionId) {
    await stripe.subscriptions.update(subscriptionId, {
      default_payment_method: paymentMethodId,
    });
  }

  // Settle the entire outstanding balance now, on this card.
  const result = await payAllOpenInvoices(customerId, paymentMethodId);

  // Re-read the subscription AFTER settling so the webhook can reactivate the
  // driver directly from this status instead of waiting on the async
  // invoice.payment_succeeded event — which NEVER fires when there was no open
  // invoice to pay. Best-effort: a lookup failure leaves it null.
  let subscriptionStatus = null;
  if (subscriptionId) {
    try {
      const sub = await stripe.subscriptions.retrieve(subscriptionId);
      subscriptionStatus = sub.status;
    } catch (err) {
      console.error(`[Stripe] Could not re-read subscription ${subscriptionId} after reactivation: ${err.message}`);
    }
  }

  return { paymentMethodId, invoicePaid: result.paidCount > 0, subscriptionStatus, ...result };
}

/**
 * Settle a customer's open (past-due) invoices SYNCHRONOUSLY, using the newest
 * card on file — WITHOUT waiting for the `checkout.session.completed` /
 * `payment_method.attached` webhook.
 *
 * This is the webhook-independent recovery path. The reactivate flow collects a
 * card in setup-mode Checkout, which only SAVES the card — the actual charge was
 * deferred entirely to the async `checkout.session.completed` webhook. When that
 * webhook lagged, dropped, or wasn't delivered, the card was saved but never
 * charged and the driver stayed stranded on the paywall ("card updated but not
 * charged"). This settles the balance the moment the driver returns to the
 * paywall (called from syncSubscriptionFromStripe), so reactivation no longer
 * depends on a webhook arriving.
 *
 * Guard against re-charging an already-declined card on every paywall refresh:
 * only attempts payment when the newest card looks genuinely new — it differs
 * from the subscription/customer's current default PM, or it was attached at/after
 * the oldest open invoice was finalized. Otherwise it's the same card that already
 * failed, so we skip and let the driver add a different one.
 *
 * Never throws on a decline; the result reports what settled so the caller can
 * log it and surface the reason.
 *
 * @returns {{ attempted, settled, paidCount, failed, amountPaid, allSettled,
 *   lastFailureReason, newStatus, paymentMethodId, skipped }}
 */
async function settleOpenBalanceNow({ customerId, subscriptionId }) {
  const stripe = getStripe();
  const none = {
    attempted: 0, settled: false, paidCount: 0, failed: 0, amountPaid: 0,
    allSettled: true, lastFailureReason: null, newStatus: null,
    paymentMethodId: null, skipped: null,
  };

  const open = await stripe.invoices.list({ customer: customerId, status: 'open', limit: 100 });
  if (!open.data.length) return { ...none, skipped: 'no_open_invoice' };

  // Newest card on file.
  const pms = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 20 });
  const newestCard = [...pms.data].sort((a, b) => (b.created || 0) - (a.created || 0))[0];
  if (!newestCard) return { ...none, attempted: open.data.length, allSettled: false, skipped: 'no_card' };

  // Skip if this is the same card that already failed (so a refresh loop doesn't
  // re-hammer a declined card). "New" = not the current default, OR attached
  // at/after the oldest open invoice was finalized.
  const customer       = await stripe.customers.retrieve(customerId);
  const currentDefault = customer?.invoice_settings?.default_payment_method || null;
  const oldestFinalized = Math.min(
    ...open.data.map((i) => i.status_transitions?.finalized_at || i.created || 0),
  );
  const looksNew = newestCard.id !== currentDefault || (newestCard.created || 0) >= oldestFinalized;
  if (!looksNew) {
    return { ...none, attempted: open.data.length, allSettled: false, paymentMethodId: newestCard.id, skipped: 'card_already_tried' };
  }

  // Make the new card the default for the customer + subscription so BOTH this
  // settlement and future renewals use it.
  await stripe.customers.update(customerId, {
    invoice_settings: { default_payment_method: newestCard.id },
  });
  if (subscriptionId) {
    try {
      await stripe.subscriptions.update(subscriptionId, { default_payment_method: newestCard.id });
    } catch (err) {
      console.error(`[Stripe] settleOpenBalanceNow — could not set sub ${subscriptionId} default PM: ${err.message}`);
    }
  }

  const result = await payAllOpenInvoices(customerId, newestCard.id);

  // Re-read status so the caller can reactivate directly off the post-settlement
  // truth instead of waiting on invoice.payment_succeeded.
  let newStatus = null;
  if (subscriptionId) {
    try {
      newStatus = (await stripe.subscriptions.retrieve(subscriptionId)).status;
    } catch (err) {
      console.error(`[Stripe] settleOpenBalanceNow — could not re-read sub ${subscriptionId}: ${err.message}`);
    }
  }

  return { ...result, settled: result.paidCount > 0, newStatus, paymentMethodId: newestCard.id, skipped: null };
}

/**
 * Retrieve a Checkout Session (used by the webhook to read its setup_intent).
 */
async function retrieveCheckoutSession(sessionId) {
  return getStripe().checkout.sessions.retrieve(sessionId);
}

/**
 * Open the Stripe Customer Portal for an existing subscriber.
 * Used for updating payment method, cancelling, or viewing invoices.
 */
async function createPortalSession(customerId, returnUrl) {
  return getStripe().billingPortal.sessions.create({
    customer:   customerId,
    // ?billing=portal-return lets the app re-check the subscription on arrival
    // so a just-scheduled cancellation (or a resubscribe) reflects without a
    // manual refresh.
    return_url: returnUrl || `${appUrl}/app/?billing=portal-return`,
  });
}

/**
 * Retrieve a subscription object (used by the webhook after checkout.session.completed).
 */
async function retrieveSubscription(subscriptionId) {
  return getStripe().subscriptions.retrieve(subscriptionId);
}

/**
 * List every subscription (any status) for a customer, newest first.
 * Used to verify payment state directly against Stripe when webhook delivery
 * can't be relied on (the paywall return path), and to guard Checkout against
 * creating a duplicate subscription for a driver who already paid.
 */
async function listSubscriptions(customerId) {
  const res = await getStripe().subscriptions.list({
    customer: customerId,
    status:   'all',
    limit:    20,
  });
  return res.data;
}

// Ranking for pickRelevantSubscription: lower = more authoritative about the
// driver's real access state. A live paid sub always beats a dead one, no
// matter how recently the dead one was created.
const SUB_STATUS_RANK = {
  active:     0,
  trialing:   1,
  past_due:   2,
  unpaid:     3,
  incomplete: 4,
  canceled:   5,
};

/**
 * Pick the single subscription that best represents the customer's access
 * state: best status first (see SUB_STATUS_RANK), most recently created among
 * ties. Returns null for an empty list.
 *
 * Pure / no I/O — exported for unit testing via `_pickRelevantSubscription`.
 */
function pickRelevantSubscription(subscriptions = []) {
  if (!subscriptions.length) return null;
  return [...subscriptions].sort((a, b) => {
    const rank = (s) => SUB_STATUS_RANK[s.status] ?? 9;
    return rank(a) - rank(b) || (b.created || 0) - (a.created || 0);
  })[0];
}

/**
 * Remove a scheduled "cancel at period end" from a still-live subscription — the
 * driver changed their mind during the grace window. No new charge: the existing
 * subscription simply keeps running. Returns the updated subscription so the
 * caller can read back its status. The resulting customer.subscription.updated
 * webhook clears subscription_cancel_at.
 */
async function resumeSubscription(subscriptionId) {
  return getStripe().subscriptions.update(subscriptionId, { cancel_at_period_end: false });
}

/**
 * Schedule a subscription to stop at the end of the current paid period.
 * No further charge is attempted after the period ends, and the driver keeps
 * the time they already paid for. Idempotent — safe to call on a subscription
 * that is already scheduled to cancel. Returns the updated subscription.
 *
 * Used when an admin deactivates or deletes a driver so we stop billing an
 * account that will no longer be serviced.
 */
async function scheduleCancelAtPeriodEnd(subscriptionId) {
  return getStripe().subscriptions.update(subscriptionId, { cancel_at_period_end: true });
}

// ─── Taxi Meter add-on ($16/mo subscription ITEM) ─────────────────────────────
// The meter is a paid add-on sold ON TOP of the main queue subscription. It is
// a second LINE ITEM on the driver's EXISTING subscription (price =
// STRIPE_METER_PRICE_ID), never a separate subscription — so the main
// subscription-status logic (pickRelevantSubscription) is untouched and the
// add-on cannot exist without an active main subscription. meter_access on the
// driver row is DERIVED from "the live subscription carries this item".

// Read at call-time so the price can be set without a code deploy (env
// authority: docker-compose.yml).
function meterPriceId() {
  return process.env.STRIPE_METER_PRICE_ID || null;
}

/** The queue-management plan price ($16/mo). Read at call-time (env authority). */
function queuePriceId() {
  return process.env.STRIPE_PRICE_ID || null;
}

/** Map a service key ('queue' | 'meter') to its configured Stripe price id. */
function priceIdForService(service) {
  if (service === 'queue') return queuePriceId();
  if (service === 'meter') return meterPriceId();
  return null;
}

/**
 * Build Checkout line_items from a list of service keys (['queue'], ['meter'],
 * or both). Deduped and order-preserving. Throws if a selected service has no
 * configured price, so a misconfiguration surfaces instead of a half-built sub.
 */
function buildLineItems(services) {
  const keys = [...new Set((services || []).filter(Boolean))];
  return keys.map((svc) => {
    const price = priceIdForService(svc);
    if (!price) throw new Error(`No Stripe price configured for service "${svc}"`);
    return { price, quantity: 1 };
  });
}

/**
 * Does this subscription object carry the meter add-on price as a line item?
 * `sub.items.data` is included by default on retrieved/listed subscriptions and
 * on customer.subscription.* webhook event objects (first 10 items — a driver
 * sub has at most the plan + the meter item, well within that).
 * Pure / no I/O — exported for unit testing via `_subscriptionHasMeter`.
 */
function subscriptionHasItem(sub, priceId) {
  if (!priceId || !sub || !sub.items || !Array.isArray(sub.items.data)) return false;
  return sub.items.data.some((it) => it && it.price && it.price.id === priceId);
}

/** The subscription-item id for a given price on a subscription, or null. */
function subscriptionItemId(sub, priceId) {
  if (!priceId || !sub || !sub.items || !Array.isArray(sub.items.data)) return null;
  const it = sub.items.data.find((i) => i && i.price && i.price.id === priceId);
  return it ? it.id : null;
}

function subscriptionHasMeter(sub) { return subscriptionHasItem(sub, meterPriceId()); }
function subscriptionHasQueue(sub) { return subscriptionHasItem(sub, queuePriceId()); }

/** The subscription-item id of the meter add-on on a subscription, or null. */
function meterItemId(sub) { return subscriptionItemId(sub, meterPriceId()); }
/** The subscription-item id of the queue plan on a subscription, or null. */
function queueItemId(sub) { return subscriptionItemId(sub, queuePriceId()); }

/**
 * Add the meter add-on as a line item on an EXISTING subscription, invoicing +
 * charging the prorated amount IMMEDIATELY on the card already on file
 * (`proration_behavior: 'always_invoice'`). The driver necessarily has a working
 * card (they hold an active main subscription), so this normally settles at once.
 *
 * Idempotent: if the item is already present it is a no-op (added:false).
 *
 * `payment_behavior: 'error_if_incomplete'` is the crux of the "pay ⇒ unlocked,
 * fail ⇒ locked, never charged-but-locked" guarantee: Stripe invoices + charges
 * the proration on the card on file SYNCHRONOUSLY and, if it cannot be paid in
 * full right now (decline or authentication required), THROWS a StripeCardError
 * and rolls the item-add back atomically — no money captured, no item left on the
 * subscription. So:
 *   • the call THROWS  ⇒ nothing was charged and nothing added ⇒ caller shows the
 *     decline and keeps the driver locked;
 *   • the call RETURNS ⇒ the proration was collected ⇒ caller grants access.
 *
 * Returns { subscription, invoice, added }. `invoice` (latest, with its
 * payment_intent expanded) is only a belt-and-suspenders signal for the caller;
 * with error_if_incomplete a returned call already means the charge settled.
 */
async function addServiceItem(subscriptionId, priceId) {
  const stripe = getStripe();
  if (!priceId)        throw new Error('addServiceItem: price id is not set');
  if (!subscriptionId) throw new Error('addServiceItem: subscriptionId required');

  const current = await stripe.subscriptions.retrieve(subscriptionId);
  if (subscriptionHasItem(current, priceId)) {
    return { subscription: current, invoice: null, added: false };
  }

  // Throws on decline / auth-required and rolls back atomically (see above).
  await stripe.subscriptionItems.create({
    subscription:       subscriptionId,
    price:              priceId,
    quantity:           1,
    proration_behavior: 'always_invoice',
    payment_behavior:   'error_if_incomplete',
  });

  const subscription = await stripe.subscriptions.retrieve(subscriptionId, {
    expand: ['latest_invoice.payment_intent'],
  });
  const invoice = (subscription.latest_invoice && typeof subscription.latest_invoice === 'object')
    ? subscription.latest_invoice
    : null;
  return { subscription, invoice, added: true };
}

/** Add the meter add-on item, charging the prorated amount on the card on file. */
async function addMeterItem(subscriptionId) {
  const priceId = meterPriceId();
  if (!priceId) throw new Error('STRIPE_METER_PRICE_ID is not set');
  return addServiceItem(subscriptionId, priceId);
}

/** Add the queue-management plan item, charging the prorated amount now. */
async function addQueueItem(subscriptionId) {
  const priceId = queuePriceId();
  if (!priceId) throw new Error('STRIPE_PRICE_ID is not set');
  return addServiceItem(subscriptionId, priceId);
}

/**
 * Remove the meter add-on item from a subscription (driver cancelled the add-on,
 * or we're rolling back a charge that didn't settle). The plan item always
 * remains, so deleting the meter item never hits Stripe's "can't delete the last
 * item" rule. No proration credit by default (`none`) — a rollback forgives
 * nothing because nothing was successfully collected, and a voluntary cancel
 * simply keeps the time already paid. Idempotent (removed:false if absent).
 */
async function removeServiceItem(subscriptionId, priceId, { prorate = false } = {}) {
  const stripe  = getStripe();
  const current = await stripe.subscriptions.retrieve(subscriptionId);
  const items   = (current.items && Array.isArray(current.items.data)) ? current.items.data : [];
  const target  = items.find((i) => i && i.price && i.price.id === priceId);
  if (!target) return { subscription: current, removed: false, canceled: false };

  // Stripe forbids an empty subscription, and a driver dropping their ONLY
  // service means they want to stop paying — cancel the whole subscription
  // instead of trying to delete the last remaining item.
  if (items.length <= 1) {
    const canceled = await stripe.subscriptions.cancel(subscriptionId);
    return { subscription: canceled, removed: true, canceled: true };
  }

  await stripe.subscriptionItems.del(target.id, {
    proration_behavior: prorate ? 'create_prorations' : 'none',
  });
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  return { subscription, removed: true, canceled: false };
}

/** Remove the meter add-on item (or cancel the sub if it's the only service). */
async function removeMeterItem(subscriptionId, { prorate = false } = {}) {
  return removeServiceItem(subscriptionId, meterPriceId(), { prorate });
}

/** Remove the queue plan item (or cancel the sub if it's the only service). */
async function removeQueueItem(subscriptionId, { prorate = false } = {}) {
  return removeServiceItem(subscriptionId, queuePriceId(), { prorate });
}

/** Void an open (unpaid) invoice — used to clean up a meter proration charge
 *  that didn't settle, so Stripe doesn't keep dunning it. Best-effort. */
async function voidInvoice(invoiceId) {
  if (!invoiceId) return null;
  return getStripe().invoices.voidInvoice(invoiceId);
}

/**
 * Verify the Stripe-Signature header and reconstruct the event.
 * Throws if the signature is invalid.
 */
function constructWebhookEvent(rawBody, signature, secret) {
  return getStripe().webhooks.constructEvent(rawBody, signature, secret);
}

module.exports = {
  createCustomer,
  createCheckoutSession,
  createSetupSession,
  payAllOpenInvoices,
  reactivateFromSetupIntent,
  settleOpenBalanceNow,
  retrieveCheckoutSession,
  createPortalSession,
  retrieveSubscription,
  retrievePaymentIntent,
  listSubscriptions,
  pickRelevantSubscription,
  formatDeclineReason,
  resumeSubscription,
  scheduleCancelAtPeriodEnd,
  constructWebhookEvent,
  // Queue + Meter services (per-line-item)
  meterPriceId,
  queuePriceId,
  priceIdForService,
  subscriptionHasItem,
  subscriptionHasMeter,
  subscriptionHasQueue,
  meterItemId,
  queueItemId,
  addMeterItem,
  addQueueItem,
  removeMeterItem,
  removeQueueItem,
  voidInvoice,
  // Exported for unit testing — not called by route handlers.
  _trialConfig:              trialConfig,
  _skipTrialConfig:          skipTrialConfig,
  _pickRelevantSubscription: pickRelevantSubscription,
  _formatDeclineReason:      formatDeclineReason,
  _subscriptionHasMeter:     subscriptionHasMeter,
  _subscriptionHasQueue:     subscriptionHasQueue,
};
