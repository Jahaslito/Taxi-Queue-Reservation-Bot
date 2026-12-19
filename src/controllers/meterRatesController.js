// ─── Meter Rates Controller ──────────────────────────────────────────────────
// The meter's rates of fare are admin-managed (MTS updates them), stored in one
// `meter_rates` row. Drivers READ them (their meter runs off these, read-only);
// super-admins read + write them from the Taxi Meter page.
const MeterRates = require('../models/MeterRates');

// DB row → client shape (camelCase + numbers; pg returns DECIMAL as strings).
function shape(row) {
  return {
    baseFare:       Number(row.base_fare),
    perMile:        Number(row.per_mile),
    perHour:        Number(row.per_hour),
    airportFee:     Number(row.airport_fee),
    flatRateAmount: Number(row.flat_rate_amount),
    flatRateMiles:  Number(row.flat_rate_miles),
    updatedAt:      row.updated_at,
  };
}

// Sanity caps (NOT MTS caps — MTS can raise its maximums, and the admin updates
// these when that happens; these only block fat-finger values).
const FIELDS = {
  baseFare:       { col: 'base_fare',        min: 0,   max: 100 },
  perMile:        { col: 'per_mile',         min: 0,   max: 100 },
  perHour:        { col: 'per_hour',         min: 0,   max: 500 },
  airportFee:     { col: 'airport_fee',      min: 0,   max: 100 },
  flatRateAmount: { col: 'flat_rate_amount', min: 0,   max: 1000 },
  flatRateMiles:  { col: 'flat_rate_miles',  min: 0.1, max: 200 },
};

async function getForDriver(req, res, next) {
  try { res.json(shape(await MeterRates.get())); } catch (err) { next(err); }
}

async function adminGet(req, res, next) {
  try { res.json(shape(await MeterRates.get())); } catch (err) { next(err); }
}

async function adminUpdate(req, res, next) {
  try {
    const b = req.body || {};
    const patch = {};
    for (const [key, { col, min, max }] of Object.entries(FIELDS)) {
      if (b[key] === undefined || b[key] === null || b[key] === '') continue;
      const v = Number(b[key]);
      if (!Number.isFinite(v)) {
        return res.status(400).json({ error: `${key} must be a number` });
      }
      if (v < min || v > max) {
        return res.status(400).json({ error: `${key} must be between ${min} and ${max}` });
      }
      patch[col] = Number(v.toFixed(2));
    }
    if (!Object.keys(patch).length) {
      return res.status(400).json({ error: 'No valid rate fields provided' });
    }
    const row = await MeterRates.update(patch, req.adminId);
    res.json(shape(row));
  } catch (err) { next(err); }
}

module.exports = { getForDriver, adminGet, adminUpdate, shape };
