'use strict';

// ─── Admin Meter-Trip controller ─────────────────────────────────────────────
// Read-only, all-drivers view of the Taxi Meter trip history for the admin SPA.
// Lists every completed meter trip (joined to the driver's name + vehicle
// number), with the same year/month/search filters as the driver page plus an
// aggregate summary (trip count, revenue, distance, waiting time) for whatever
// filter is active. Mounted under /api/admin, which runs `restrictInsuranceRole`
// — so the confined 'insurance' role is 403'd and only super_admins reach here.

const MeterTrip = require('../models/MeterTrip');
const { reverseGeocode } = require('../services/geocodingService');

// pg returns DECIMAL columns as strings; convert them back to numbers.
const NUMERIC_FIELDS = [
  'total_miles', 'billed_miles', 'start_lat', 'start_lng', 'end_lat', 'end_lng',
  'base_fare', 'per_mile', 'per_hour', 'airport_fee',
  'fare_flag', 'fare_mileage', 'fare_time', 'fare_fees', 'fare_total',
];

function serialize(row) {
  if (!row) return row;
  const out = { ...row };
  for (const f of NUMERIC_FIELDS) if (out[f] != null) out[f] = Number(out[f]);
  return out;
}

async function list(req, res, next) {
  try {
    const limit  = Math.min(parseInt(req.query.limit, 10) || 25, 200);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

    const yearRaw  = parseInt(req.query.year, 10);
    const monthRaw = parseInt(req.query.month, 10);
    const filters = {
      year:  Number.isInteger(yearRaw) ? yearRaw : undefined,
      month: (Number.isInteger(monthRaw) && monthRaw >= 1 && monthRaw <= 12) ? monthRaw : undefined,
      q:     (typeof req.query.q === 'string' && req.query.q.trim()) ? req.query.q.trim().slice(0, 120) : undefined,
    };

    const [trips, countRow, summaryRow] = await Promise.all([
      MeterTrip.findAll({ limit, offset, ...filters }),
      MeterTrip.countAll(filters),
      MeterTrip.summaryAll(filters),
    ]);

    res.json({
      trips: trips.map(serialize),
      total: parseInt(countRow.count, 10),
      limit,
      offset,
      summary: {
        trips:           Number(summaryRow.trips)           || 0,
        revenue:         Number(summaryRow.revenue)         || 0,
        total_miles:     Number(summaryRow.total_miles)     || 0,
        billed_miles:    Number(summaryRow.billed_miles)    || 0,
        waiting_seconds: Number(summaryRow.waiting_seconds) || 0,
      },
    });
  } catch (err) { next(err); }
}

// Distinct years that have trips (across all drivers) — for the year dropdown.
async function years(req, res, next) {
  try {
    res.json({ years: await MeterTrip.yearsAll() });
  } catch (err) { next(err); }
}

// ─── Reverse geocode (Live Meter demo) ───────────────────────────────────────
// Turns a lat/lng into a human address via the server-side geocoder (Mapbox
// first, Nominatim fallback — the token stays on the server). Used by the admin
// Live Meter so a presenter can show real pickup/drop-off addresses from the
// device's GPS. Returns { address } (null when the geocoder has nothing).
async function geocode(req, res, next) {
  try {
    const lat = parseFloat(req.query.lat);
    const lng = parseFloat(req.query.lng);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)
      || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
      return res.status(400).json({ error: 'invalid_coords' });
    }
    const address = await reverseGeocode(lat, lng);
    res.json({ address: address || null, lat, lng });
  } catch (err) {
    next(err);
  }
}

module.exports = { list, years, geocode };
