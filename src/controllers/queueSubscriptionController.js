// ─── Queue service subscription controller ────────────────────────────────────
// Add / drop the $16-a-month Queue Management service on an EXISTING subscription
// — the mirror of meterSubscriptionController. Used when a driver who signed up
// for the meter only later adds the queue (and vice-versa for dropping it). Queue
// is a LINE ITEM (see stripeService.addQueueItem), so it shares one invoice +
// renewal with whatever other service the subscription already carries.
//
// These routes sit behind authenticateDriver + requireSubscription (an active
// subscription is required to attach onto) but NOT requireQueueAccess (you call
// /subscribe precisely because you don't have queue access yet).

const Driver        = require('../models/Driver');
const stripeService = require('../services/stripeService');

const LIVE = ['active', 'trialing'];

/**
 * POST /api/driver/queue/subscribe
 * Add the queue service to the driver's subscription and charge the prorated
 * amount on the card already on file. Access is granted ONLY when that charge
 * settles; a non-settling charge is rolled back so the shared subscription is
 * never left carrying an unpaid item (which could drag it to past_due).
 */
async function subscribe(req, res, next) {
  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) return res.status(401).json({ error: 'Driver not found' });

    // Already unlocked — idempotent success (double-tap / stale UI).
    if (driver.queue_access) {
      return res.json({ ok: true, queue_access: true, already: true });
    }

    if (!stripeService.queuePriceId()) {
      return res.status(503).json({
        error:   'queue_not_configured',
        message: 'Queue Management is not available right now. Please try again later.',
      });
    }

    // Must have a live subscription to attach the item onto. (The route is already
    // behind requireSubscription, but this guards the raw Stripe call against a
    // race where the sub lapsed between gate and handler.)
    if (!driver.stripe_subscription_id || !LIVE.includes(driver.subscription_status)) {
      return res.status(402).json({
        error:   'subscription_required',
        message: 'An active subscription is required before adding queue management.',
      });
    }

    // Add the item + charge the card on file. error_if_incomplete means a decline
    // THROWS here and Stripe rolls the add back atomically (no money taken, no item
    // left) — so a throw is an unambiguous "payment failed", a return means the
    // money was collected. We NEVER grant on a throw and NEVER lock on a return.
    let result;
    try {
      result = await stripeService.addQueueItem(driver.stripe_subscription_id);
    } catch (err) {
      const isCardError = err
        && (err.type === 'StripeCardError' || err.code === 'card_declined' || !!err.decline_code);
      if (!isCardError) {
        // Config / API / network error — surface it rather than mislabel it.
        return next(err);
      }
      const reason = stripeService.formatDeclineReason({
        message:     err.message,
        declineCode: err.decline_code,
        brand:       err.payment_method?.card?.brand,
        last4:       err.payment_method?.card?.last4,
      });
      await Driver.update(driver.id, { queue_access: false });
      console.warn(`[Queue] Driver ${driver.id} queue charge declined — nothing charged: ${reason}`);
      return res.status(402).json({ error: 'queue_charge_failed', message: reason });
    }

    const { subscription, invoice, added } = result;

    // Item already present (retry / out-of-band) — no new charge. Mirror Stripe.
    if (!added) {
      const live = LIVE.includes(subscription.status)
        && stripeService.subscriptionHasQueue(subscription);
      await Driver.update(driver.id, { queue_access: live });
      return res.json({ ok: live, queue_access: live, already: true });
    }

    // Got here WITHOUT throwing ⇒ the proration was collected. Grant, unless the
    // invoice is DEFINITIVELY failed (belt-and-suspenders; error_if_incomplete
    // would have thrown). Biased toward GRANT so a charged driver is never bounced.
    const pi = invoice && typeof invoice.payment_intent === 'object' ? invoice.payment_intent : null;
    const paid = !invoice
      || invoice.status === 'paid'
      || invoice.paid === true
      || invoice.amount_remaining === 0
      || invoice.amount_due === 0;
    const definitelyFailed = !paid && (
      invoice.status === 'uncollectible'
      || (pi && ['requires_payment_method', 'canceled'].includes(pi.status))
      || (pi && pi.last_payment_error)
    );

    if (!definitelyFailed) {
      await Driver.update(driver.id, { queue_access: true });
      console.log(`[Queue] Driver ${driver.id} added queue management`);
      return res.json({ ok: true, queue_access: true });
    }

    // Safety net: charge not settled despite no throw. Undo so the shared
    // subscription isn't left carrying an unpaid item.
    try {
      if (invoice && invoice.id && invoice.status === 'open') {
        await stripeService.voidInvoice(invoice.id);
      }
    } catch (e) {
      console.error(`[Queue] Driver ${driver.id} — could not void unpaid queue invoice: ${e.message}`);
    }
    try {
      await stripeService.removeQueueItem(driver.stripe_subscription_id);
    } catch (e) {
      console.error(`[Queue] Driver ${driver.id} — rollback removeQueueItem failed: ${e.message}`);
    }
    await Driver.update(driver.id, { queue_access: false });

    const reason = pi?.last_payment_error?.message
      || 'We couldn’t charge your card for queue management. Please update your card and try again.';
    console.warn(`[Queue] Driver ${driver.id} queue charge did not settle — rolled back (${reason})`);
    return res.status(402).json({ error: 'queue_charge_failed', message: reason });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/driver/queue/cancel
 * Drop the queue service from the subscription and clear queue_access. If the
 * driver still carries another service (the meter), only the queue item is
 * removed. If queue is their ONLY service this would cancel the whole
 * subscription — we refuse that here and point them at the account-cancellation
 * flow (which uses the period-end grace window) so a whole-account cancel never
 * happens silently through a "drop service" tap. Idempotent.
 */
async function cancel(req, res, next) {
  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) return res.status(401).json({ error: 'Driver not found' });

    // Queue is their only paid service → dropping it = cancelling the account.
    // Send them to the dedicated cancellation flow instead of nuking the sub here.
    // Only guard when they ACTUALLY hold queue and nothing else; with no queue to
    // drop this stays an idempotent 200 no-op.
    if (driver.queue_access && !driver.meter_access) {
      return res.status(409).json({
        error:   'last_service',
        message: 'Queue is your only service. To stop it, cancel your subscription from Billing.',
      });
    }

    if (driver.stripe_subscription_id) {
      try {
        await stripeService.removeQueueItem(driver.stripe_subscription_id, { prorate: false });
      } catch (e) {
        console.error(`[Queue] Driver ${driver.id} — removeQueueItem on cancel failed: ${e.message}`);
      }
    }
    await Driver.update(driver.id, { queue_access: false });
    console.log(`[Queue] Driver ${driver.id} dropped queue management`);
    return res.json({ ok: true, queue_access: false });
  } catch (err) {
    next(err);
  }
}

module.exports = { subscribe, cancel };
