// ─── Meter add-on subscription controller ─────────────────────────────────────
// Buy / drop the $16-a-month Taxi Meter add-on. The add-on is a LINE ITEM on the
// driver's existing main subscription (see stripeService.addMeterItem), so it
// cannot exist without an active main subscription and it shares one invoice +
// renewal with the main plan.
//
// These routes sit behind authenticateDriver + requireSubscription (an active
// main subscription is required) but NOT requireMeterAccess (you call /subscribe
// precisely because you don't have access yet).

const Driver        = require('../models/Driver');
const stripeService = require('../services/stripeService');

const LIVE = ['active', 'trialing'];

/**
 * POST /api/driver/meter/subscribe
 * Add the meter add-on to the driver's subscription and charge the prorated
 * amount on the card already on file. Access is granted ONLY when that charge
 * settles; a non-settling charge is rolled back so the shared subscription is
 * never left carrying an unpaid add-on (which could drag it to past_due).
 */
async function subscribe(req, res, next) {
  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) return res.status(401).json({ error: 'Driver not found' });

    // Already unlocked — idempotent success (double-tap / stale UI).
    if (driver.meter_access) {
      return res.json({ ok: true, meter_access: true, already: true });
    }

    if (!stripeService.meterPriceId()) {
      return res.status(503).json({
        error:   'meter_not_configured',
        message: 'The meter add-on is not available right now. Please try again later.',
      });
    }

    // Must have a live main subscription to attach the add-on onto. (The route
    // is already behind requireSubscription, but this guards the raw Stripe call
    // against a race where the sub lapsed between gate and handler.)
    if (!driver.stripe_subscription_id || !LIVE.includes(driver.subscription_status)) {
      return res.status(402).json({
        error:   'subscription_required',
        message: 'An active subscription is required before adding the meter.',
      });
    }

    // Add the item + charge the card on file. error_if_incomplete means a
    // decline THROWS here and Stripe rolls the add back atomically (no money
    // taken, no item left) — so a throw is an unambiguous "payment failed", and
    // a return means the money was collected. We NEVER grant on a throw and
    // NEVER lock on a return.
    let result;
    try {
      result = await stripeService.addMeterItem(driver.stripe_subscription_id);
    } catch (err) {
      // Only a genuine CARD decline is a "try another card" paywall message.
      const isCardError = err
        && (err.type === 'StripeCardError' || err.code === 'card_declined' || !!err.decline_code);
      if (!isCardError) {
        // Config / API / network error — surface it (500 + logs) rather than
        // mislabel it as a decline, so a real misconfiguration is visible.
        return next(err);
      }
      const reason = stripeService.formatDeclineReason({
        message:     err.message,
        declineCode: err.decline_code,
        brand:       err.payment_method?.card?.brand,
        last4:       err.payment_method?.card?.last4,
      });
      // Nothing was charged and nothing added — leave the driver locked.
      await Driver.update(driver.id, { meter_access: false });
      console.warn(`[Meter] Driver ${driver.id} add-on charge declined — nothing charged: ${reason}`);
      return res.status(402).json({ error: 'meter_charge_failed', message: reason });
    }

    const { subscription, invoice, added } = result;

    // Item was already present (retry / out-of-band) — no new charge. Mirror
    // Stripe's truth.
    if (!added) {
      const live = LIVE.includes(subscription.status)
        && stripeService.subscriptionHasMeter(subscription);
      await Driver.update(driver.id, { meter_access: live });
      return res.json({ ok: live, meter_access: live, already: true });
    }

    // We got here WITHOUT throwing ⇒ the proration was collected. Grant, unless
    // the invoice is DEFINITIVELY failed (a belt-and-suspenders check that should
    // never fire, since error_if_incomplete would have thrown). Crucially this is
    // biased toward GRANT: "paid" or "still settling" both unlock, so a driver
    // whose money was taken is NEVER bounced back to the paywall.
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
      await Driver.update(driver.id, { meter_access: true });
      console.log(`[Meter] Driver ${driver.id} unlocked the meter add-on`);
      return res.json({ ok: true, meter_access: true });
    }

    // Extremely unlikely safety net: charge not settled despite no throw. Undo so
    // the shared subscription isn't left carrying an unpaid add-on.
    try {
      if (invoice && invoice.id && invoice.status === 'open') {
        await stripeService.voidInvoice(invoice.id);
      }
    } catch (e) {
      console.error(`[Meter] Driver ${driver.id} — could not void unpaid add-on invoice: ${e.message}`);
    }
    try {
      await stripeService.removeMeterItem(driver.stripe_subscription_id);
    } catch (e) {
      console.error(`[Meter] Driver ${driver.id} — rollback removeMeterItem failed: ${e.message}`);
    }
    await Driver.update(driver.id, { meter_access: false });

    const reason = pi?.last_payment_error?.message
      || 'We couldn’t charge your card for the meter add-on. Please update your card and try again.';
    console.warn(`[Meter] Driver ${driver.id} add-on charge did not settle — rolled back (${reason})`);
    return res.status(402).json({ error: 'meter_charge_failed', message: reason });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/driver/meter/cancel
 * Drop the meter add-on. Removes the line item from the subscription (the plan
 * item always remains) and clears meter_access. The main subscription is
 * untouched. Idempotent.
 */
async function cancel(req, res, next) {
  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) return res.status(401).json({ error: 'Driver not found' });

    // Meter is their only paid service → dropping it = cancelling the account.
    // Send them to the dedicated cancellation flow instead of nuking the sub here
    // (symmetric with queue/cancel). A "both" driver keeps the queue item. Only
    // guard when they ACTUALLY hold the meter and nothing else; with no meter to
    // drop this stays an idempotent 200 no-op.
    if (driver.meter_access && !driver.queue_access) {
      return res.status(409).json({
        error:   'last_service',
        message: 'The meter is your only service. To stop it, cancel your subscription from Billing.',
      });
    }

    if (driver.stripe_subscription_id) {
      try {
        await stripeService.removeMeterItem(driver.stripe_subscription_id, { prorate: false });
      } catch (e) {
        console.error(`[Meter] Driver ${driver.id} — removeMeterItem on cancel failed: ${e.message}`);
      }
    }
    await Driver.update(driver.id, { meter_access: false });
    console.log(`[Meter] Driver ${driver.id} dropped the meter add-on`);
    return res.json({ ok: true, meter_access: false });
  } catch (err) {
    next(err);
  }
}

module.exports = { subscribe, cancel };
