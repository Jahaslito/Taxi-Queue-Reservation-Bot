'use strict';

// ─── Meter Trip controller ──────────────────────────────────────────────────────
// Persists completed Taxi Meter trips and lists a driver's trip history.
//
// Writes are idempotent on (driver_id, client_trip_id): the device generates a
// client_trip_id and may POST the same trip more than once (offline queue, retry
// after a dropped connection), so a repeat POST returns the already-stored row
// rather than duplicating it.
//
// Start/end coordinates are reverse-geocoded to street addresses server-side at
// save time (Mapbox, with a Nominatim fallback — see geocodingService). Geocoding
// is best-effort: on failure the trip is still stored with coordinates and a null
// address, so history never fails to save because a lookup timed out.

const MeterTrip = require('../models/MeterTrip');
const { reverseGeocode, forwardGeocode, suggestPlaces, retrievePlace, routeEstimate } = require('../services/geocodingService');

const MI_PER_M = 1 / 1609.344;

// pg returns DECIMAL columns as strings; convert them back to numbers for the client.
const NUMERIC_FIELDS = [
  'total_miles', 'billed_miles', 'start_lat', 'start_lng', 'end_lat', 'end_lng',
  'base_fare', 'per_mile', 'per_hour', 'airport_fee',
  'fare_flag', 'fare_mileage', 'fare_time', 'fare_fees', 'fare_total',
  'flat_amount', 'flat_beyond',
];

function serialize(row) {
  if (!row) return row;
  const out = { ...row };
  for (const f of NUMERIC_FIELDS) if (out[f] != null) out[f] = Number(out[f]);
  return out;
}

const num = (v, def = 0) => { const n = Number(v); return Number.isFinite(n) ? n : def; };
const nn  = (v) => Math.max(0, num(v));              // non-negative number
const coord = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

async function create(req, res, next) {
  try {
    const b = req.body || {};
    const clientTripId = String(b.client_trip_id || '').slice(0, 64);

    // Idempotency — already stored → return it, don't duplicate.
    const existing = await MeterTrip.findByClient(req.driverId, clientTripId);
    if (existing) return res.status(200).json(serialize(existing));

    const start_lat = coord(b.start_lat), start_lng = coord(b.start_lng);
    const end_lat   = coord(b.end_lat),   end_lng   = coord(b.end_lng);

    // Best-effort reverse geocode of both endpoints (null on failure).
    const [start_address, end_address] = await Promise.all([
      (start_lat != null && start_lng != null) ? reverseGeocode(start_lat, start_lng) : null,
      (end_lat   != null && end_lng   != null) ? reverseGeocode(end_lat,   end_lng)   : null,
    ]);

    const row = {
      driver_id:        req.driverId,
      client_trip_id:   clientTripId,
      started_at:       new Date(b.started_at),
      ended_at:         new Date(b.ended_at),
      duration_seconds: Math.round(nn(b.duration_seconds)),
      total_miles:      nn(b.total_miles),
      billed_miles:     nn(b.billed_miles),
      waiting_seconds:  Math.round(nn(b.waiting_seconds)),
      start_lat, start_lng, end_lat, end_lng,
      start_address, end_address,
      base_fare:        nn(b.base_fare),
      per_mile:         nn(b.per_mile),
      per_hour:         nn(b.per_hour),
      airport_fee:      nn(b.airport_fee),
      airport_applied:  !!b.airport_applied,
      fare_flag:        nn(b.fare_flag),
      fare_mileage:     nn(b.fare_mileage),
      fare_time:        nn(b.fare_time),
      fare_fees:        nn(b.fare_fees),
      fare_total:       nn(b.fare_total),
      flat_applied:     !!b.flat_applied,
      flat_amount:      nn(b.flat_amount),
      flat_beyond:      nn(b.flat_beyond),
    };

    let saved;
    try {
      saved = await MeterTrip.create(row);
    } catch (err) {
      // Unique (driver_id, client_trip_id) race with a concurrent sync — the
      // other request won; return the stored row instead of erroring.
      if (err.code === '23505') saved = await MeterTrip.findByClient(req.driverId, clientTripId);
      else throw err;
    }
    res.status(201).json(serialize(saved));
  } catch (err) { next(err); }
}

async function list(req, res, next) {
  try {
    const limit  = Math.min(parseInt(req.query.limit, 10) || 20, 200);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);

    // Filters (all optional). year/month filter by Pacific calendar; q is a
    // case-insensitive substring match on the start/end addresses.
    const yearRaw  = parseInt(req.query.year, 10);
    const monthRaw = parseInt(req.query.month, 10);
    const filters = {
      year:  Number.isInteger(yearRaw) ? yearRaw : undefined,
      month: (Number.isInteger(monthRaw) && monthRaw >= 1 && monthRaw <= 12) ? monthRaw : undefined,
      q:     (typeof req.query.q === 'string' && req.query.q.trim()) ? req.query.q.trim().slice(0, 120) : undefined,
    };

    const [trips, countRow] = await Promise.all([
      MeterTrip.findByDriver(req.driverId, { limit, offset, ...filters }),
      MeterTrip.countByDriver(req.driverId, filters),
    ]);
    res.json({ trips: trips.map(serialize), total: parseInt(countRow.count, 10), limit, offset });
  } catch (err) { next(err); }
}

// Distinct years that have trips — for the history year dropdown.
async function years(req, res, next) {
  try {
    res.json({ years: await MeterTrip.years(req.driverId) });
  } catch (err) { next(err); }
}

// ─── Address autocomplete (two-step: suggest → retrieve) ──────────────────────
// GET /meter/geocode-suggest?q&session&lat&lng — typeahead candidates (id+label)
// for the estimate's From/To boxes. lat/lng (current location) bias local results.
async function geocodeSuggest(req, res, next) {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) return res.json({ suggestions: [] });
    const lat = coord(req.query.lat), lng = coord(req.query.lng);
    const bias = (lat != null && lng != null) ? { lat, lng } : null;
    const session = String(req.query.session || '').slice(0, 64);
    const list = await suggestPlaces(q, bias, session, 6);
    res.json({ suggestions: list.map((s) => ({ id: s.id, label: s.label })) });
  } catch (err) { next(err); }
}

// GET /meter/geocode-retrieve?id&session — resolve a picked suggestion to coords.
async function geocodeRetrieve(req, res, next) {
  try {
    const id = String(req.query.id || '').trim();
    if (!id) return res.status(400).json({ error: 'missing_id' });
    const session = String(req.query.session || '').slice(0, 64);
    const place = await retrievePlace(id, session);
    if (!place) return res.status(404).json({ error: 'place_not_found' });
    res.json({ lat: place.lat, lng: place.lng, address: place.address });
  } catch (err) { next(err); }
}

// ─── Upfront fare estimate ────────────────────────────────────────────────────
// GET /meter/estimate — resolves a FROM and a TO point (each given as either
// coordinates, from a picked suggestion, or free text to geocode) and routes
// between them, returning distance + duration. lat/lng (current location) biases
// any text geocoding. The client applies the current rates so the quote matches
// the meter. The Mapbox token stays server-side.
//
// Resolve a point from coords-or-text; returns { lat, lng, address } or null.
async function resolvePoint(latQ, lngQ, textQ, bias) {
  const lat = coord(latQ), lng = coord(lngQ);
  if (lat != null && lng != null) return { lat, lng, address: null };
  const text = String(textQ || '').trim();
  if (!text) return null;
  return forwardGeocode(text, bias);
}

async function estimate(req, res, next) {
  try {
    const bLat = coord(req.query.lat), bLng = coord(req.query.lng);
    const bias = (bLat != null && bLng != null) ? { lat: bLat, lng: bLng } : null;

    const from = await resolvePoint(req.query.fromLat, req.query.fromLng, req.query.from, bias);
    if (!from) return res.status(400).json({ error: 'origin_not_found' });

    const to = await resolvePoint(req.query.toLat, req.query.toLng, req.query.to, bias || from);
    if (!to) return res.status(404).json({ error: 'destination_not_found' });

    const route = await routeEstimate(from.lat, from.lng, to.lat, to.lng);
    if (!route || route.distanceMeters == null) return res.status(502).json({ error: 'route_unavailable' });

    res.json({
      distance_miles:   Math.round(route.distanceMeters * MI_PER_M * 1000) / 1000,
      duration_seconds: route.durationSeconds,
      approx:           !!route.approx,
      from_address:     from.address,
      from_lat:         from.lat,
      from_lng:         from.lng,
      to_address:       to.address,
      to_lat:           to.lat,
      to_lng:           to.lng,
    });
  } catch (err) { next(err); }
}

module.exports = { create, list, years, estimate, geocodeSuggest, geocodeRetrieve };
