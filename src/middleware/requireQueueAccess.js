// ─── requireQueueAccess middleware ────────────────────────────────────────────
// Gate for Queue Management ($16/mo). Applied to the queue/bot routes AFTER
// requireSubscription, so by the time we get here the driver already has an
// active subscription — this checks that the subscription actually includes the
// QUEUE service (vs. a meter-only subscription).
//
// queue_access is derived from Stripe truth (the live subscription carries the
// queue price item) by the webhook + syncSubscriptionFromStripe; here we just
// read the mirrored flag off the driver row. It is the mirror of
// requireMeterAccess.
//
// Honors the same BILLING_ENABLED=false bypass as requireSubscription so staging
// / soft-launch isn't gated.
//
// Returns:
//   402 { error: 'queue_access_required' } — queue service not purchased

const Driver = require('../models/Driver');

const BILLING_ENABLED = process.env.BILLING_ENABLED !== 'false';

async function requireQueueAccess(req, res, next) {
  if (!BILLING_ENABLED) return next();

  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) return res.status(401).json({ error: 'Driver not found' });

    if (!driver.queue_access) {
      return res.status(402).json({
        error:   'queue_access_required',
        message: 'Queue Management is a paid service. Add it to use the queue.',
      });
    }

    next();
  } catch (err) {
    next(err);
  }
}

module.exports = requireQueueAccess;
