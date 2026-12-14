// ─── requireMeterAccess middleware ────────────────────────────────────────────
// Gate for the Taxi Meter add-on ($16/mo). Applied to the /meter data routes
// AFTER requireSubscription, so by the time we get here the driver already has
// an active main subscription — this only checks the paid add-on on top.
//
// meter_access is derived from Stripe truth (the live subscription carries the
// meter price item) by the webhook + syncSubscriptionFromStripe; here we just
// read the mirrored flag off the driver row.
//
// Honors the same BILLING_ENABLED=false bypass as requireSubscription so staging
// / soft-launch isn't gated.
//
// Returns:
//   402 { error: 'meter_access_required' } — add-on not purchased

const Driver = require('../models/Driver');

const BILLING_ENABLED = process.env.BILLING_ENABLED !== 'false';

async function requireMeterAccess(req, res, next) {
  if (!BILLING_ENABLED) return next();

  try {
    const driver = await Driver.findById(req.driverId);
    if (!driver) return res.status(401).json({ error: 'Driver not found' });

    if (!driver.meter_access) {
      return res.status(402).json({
        error:   'meter_access_required',
        message: 'The Taxi Meter is a paid add-on. Unlock it to start metering.',
      });
    }

    next();
  } catch (err) {
    next(err);
  }
}

module.exports = requireMeterAccess;
