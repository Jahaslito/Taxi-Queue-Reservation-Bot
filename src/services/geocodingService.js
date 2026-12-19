'use strict';

// ─── Geocoding Service ────────────────────────────────────────────────────────
// Reverse-geocodes lat/lng → human-readable place name. Server-side only —
// calling from the browser would require relaxing the app's CSP and would leak
// driver location to a third party from the user's device, which we'd rather not
// do. Keeping the token server-side also keeps it out of the client bundle.
//
// Providers (tried in order):
//   1. Mapbox  — used when MAPBOX_TOKEN is set. Primary, higher-quality US
//      addresses (returns a full street address). Geocoding API v6 reverse.
//   2. Nominatim (OpenStreetMap) — free, no key; the fallback when Mapbox is not
//      configured or fails. Still powers SOS when no token is present.
//
// Nominatim ToS notes:
//   • Max 1 request/second per source IP. We're well under that.
//   • Requires a unique User-Agent identifying the app + a contact address.
//   • Heavy users (>tens of thousands of req/day) should self-host.
//
// Cache (shared across providers):
//   • Keyed by `lat.toFixed(4),lng.toFixed(4)` (~11 m precision) — collapses
//     repeated calls near the same point.
//   • In-memory only; capped at MAX_CACHE entries; oldest evicted first.

const { fetch: ufetch } = require('undici');

const CACHE_TTL_MS  = 24 * 60 * 60 * 1000;
const MAX_CACHE     = 500;
const FETCH_TIMEOUT = 6000;
const NOMINATIM_URL = process.env.NOMINATIM_URL || 'https://nominatim.openstreetmap.org/reverse';
const MAPBOX_TOKEN  = process.env.MAPBOX_TOKEN || process.env.MAPBOX_ACCESS_TOKEN || null;
const MAPBOX_URL    = 'https://api.mapbox.com/search/geocode/v6/reverse';
// Search Box (not geocode/v6): POI/landmark-aware, so "San Diego Zoo" or "La
// Jolla Cove" resolve, not just street addresses. `forward` is one-shot (returns
// coords); `suggest`+`retrieve` is the interactive typeahead (suggest returns
// named candidates, retrieve returns the chosen one's coords), billed as one
// session when they share a session_token.
const MAPBOX_FWD_URL      = 'https://api.mapbox.com/search/searchbox/v1/forward';
const MAPBOX_SUGGEST_URL  = 'https://api.mapbox.com/search/searchbox/v1/suggest';
const MAPBOX_RETRIEVE_URL = 'https://api.mapbox.com/search/searchbox/v1/retrieve';
const MAPBOX_DIR_URL   = 'https://api.mapbox.com/directions/v5/mapbox/driving-traffic';
const NOMINATIM_SEARCH = process.env.NOMINATIM_SEARCH_URL || 'https://nominatim.openstreetmap.org/search';

// Nominatim asks for a UA that identifies the app + a contact.
const USER_AGENT = `SAN-Queue-SOS/1.0 (${process.env.VAPID_SUBJECT || 'admin@sanqueue.com'})`;

const cache = new Map(); // key → { name, ts }

function cacheKey(lat, lng) {
  return `${Number(lat).toFixed(4)},${Number(lng).toFixed(4)}`;
}

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.ts > CACHE_TTL_MS) { cache.delete(key); return null; }
  return hit.name;
}

function cacheSet(key, name) {
  if (cache.size >= MAX_CACHE) {
    // Drop the oldest entry (Map iteration is insertion-ordered).
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { name, ts: Date.now() });
}

/**
 * Build a short, human-readable label from Nominatim's response. We prefer
 * the first 3 comma-separated segments of display_name — that usually yields
 * something like "Tom Mboya St, CBD, Nairobi" rather than a 90-char string.
 */
function shortenDisplayName(raw) {
  if (!raw) return null;
  const parts = String(raw).split(',').map((p) => p.trim()).filter(Boolean);
  if (!parts.length) return null;
  return parts.slice(0, 3).join(', ');
}

/**
 * Mapbox Geocoding API v6 reverse lookup. Returns a full street address, or null
 * when the token is unset or the request fails (so the caller can fall back).
 */
async function mapboxReverse(lat, lng, key) {
  if (!MAPBOX_TOKEN) return null;

  const url = `${MAPBOX_URL}?longitude=${encodeURIComponent(lng)}`
            + `&latitude=${encodeURIComponent(lat)}&limit=1&access_token=${encodeURIComponent(MAPBOX_TOKEN)}`;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) {
      console.warn(`[Geocode] Mapbox ${res.status} for ${key}`); // never logs the token
      return null;
    }
    const json = await res.json();
    const props = json?.features?.[0]?.properties;
    return props?.full_address || props?.place_formatted || props?.name || null;
  } catch (err) {
    if (err.name !== 'AbortError') console.warn(`[Geocode] Mapbox failed for ${key}:`, err.message);
    return null;
  } finally {
    clearTimeout(t);
  }
}

/** Nominatim (OpenStreetMap) reverse lookup — the no-key fallback. */
async function nominatimReverse(lat, lng, key) {
  const url = `${NOMINATIM_URL}?format=jsonv2&lat=${encodeURIComponent(lat)}&lon=${encodeURIComponent(lng)}&zoom=16&addressdetails=0`;

  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'en' },
      signal: controller.signal,
    });
    if (!res.ok) {
      console.warn(`[Geocode] Nominatim ${res.status} for ${key}`);
      return null;
    }
    const json = await res.json();
    return shortenDisplayName(json?.display_name) || json?.name || null;
  } catch (err) {
    if (err.name !== 'AbortError') console.warn(`[Geocode] Nominatim failed for ${key}:`, err.message);
    return null;
  } finally {
    clearTimeout(t);
  }
}

/**
 * Reverse-geocode a coordinate to a human-readable address. Tries Mapbox first
 * (when MAPBOX_TOKEN is set), then Nominatim. Returns null if both fail or the
 * coordinate is missing — callers should treat a null address as "coordinates
 * only" rather than an error.
 *
 * @returns {Promise<string|null>}
 */
async function reverseGeocode(lat, lng) {
  if (lat == null || lng == null) return null;
  const key = cacheKey(lat, lng);
  const cached = cacheGet(key);
  if (cached !== null) return cached;

  const name = (await mapboxReverse(lat, lng, key)) || (await nominatimReverse(lat, lng, key));
  if (name) cacheSet(key, name);
  return name;
}

// ─── Forward geocoding (address text → coordinates) ──────────────────────────
// Used by the upfront fare estimate to resolve a typed destination. Mapbox first
// (when a token is set), then Nominatim. `proximity` ({lat,lng}) biases results
// toward the pickup point so "Balboa Park" resolves locally. Returns
// { lat, lng, address } or null.
async function mapboxForwardList(query, proximity, limit = 1) {
  if (!MAPBOX_TOKEN) return [];
  let url = `${MAPBOX_FWD_URL}?q=${encodeURIComponent(query)}&limit=${Math.max(1, Math.min(10, limit))}&country=us`
          + `&access_token=${encodeURIComponent(MAPBOX_TOKEN)}`;
  if (proximity && proximity.lat != null && proximity.lng != null) {
    url += `&proximity=${encodeURIComponent(proximity.lng + ',' + proximity.lat)}`;
    // Bound results to a local radius (~50 mi) around the pickup so a bare place
    // name ("La Jolla Cove") resolves to the nearby one instead of a same-named
    // place elsewhere. A taxi fare estimate is always a local trip.
    const d = 0.75; // degrees (~50 mi); min/max clamped to valid lat/lng ranges
    const minLng = Math.max(-180, proximity.lng - d), maxLng = Math.min(180, proximity.lng + d);
    const minLat = Math.max(-90,  proximity.lat - d), maxLat = Math.min(90,  proximity.lat + d);
    url += `&bbox=${minLng},${minLat},${maxLng},${maxLat}`;
  }
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) { console.warn(`[Geocode] Mapbox forward ${res.status}`); return []; }
    const json = await res.json();
    const feats = Array.isArray(json?.features) ? json.features : [];
    return feats.map((f) => {
      const c = f?.geometry?.coordinates; // [lng, lat]
      if (!c || c.length < 2) return null;
      const p = f?.properties || {};
      return { lat: c[1], lng: c[0], address: p.full_address || p.place_formatted || p.name || null };
    }).filter(Boolean);
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('[Geocode] Mapbox forward failed:', err.message);
    return [];
  } finally { clearTimeout(t); }
}

async function mapboxForward(query, proximity) {
  const list = await mapboxForwardList(query, proximity, 1);
  return list[0] || null;
}

async function nominatimForward(query, proximity) {
  let url = `${NOMINATIM_SEARCH}?format=jsonv2&limit=1&countrycodes=us&q=${encodeURIComponent(query)}`;
  if (proximity && proximity.lat != null && proximity.lng != null) {
    const d = 0.3; // ~30km viewbox around the pickup
    url += `&viewbox=${proximity.lng - d},${proximity.lat + d},${proximity.lng + d},${proximity.lat - d}&bounded=0`;
  }
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, {
      headers: { 'User-Agent': USER_AGENT, Accept: 'application/json', 'Accept-Language': 'en' },
      signal: controller.signal,
    });
    if (!res.ok) { console.warn(`[Geocode] Nominatim search ${res.status}`); return null; }
    const json = await res.json();
    const hit = Array.isArray(json) ? json[0] : null;
    if (!hit || hit.lat == null || hit.lon == null) return null;
    return { lat: Number(hit.lat), lng: Number(hit.lon), address: shortenDisplayName(hit.display_name) || hit.name || null };
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('[Geocode] Nominatim search failed:', err.message);
    return null;
  } finally { clearTimeout(t); }
}

async function forwardGeocode(query, proximity) {
  if (!query || !String(query).trim()) return null;
  return (await mapboxForward(query, proximity)) || (await nominatimForward(query, proximity));
}

// Typeahead for an address box: named candidates (POIs, addresses, places) for a
// partial query via Mapbox Search Box /suggest. Returns [{ id, label }] — id is a
// mapbox_id to pass to retrievePlace() for coordinates (suggest carries none).
// `sessionToken` ties suggest + retrieve into one billed session.
async function suggestPlaces(query, proximity, sessionToken, limit = 6) {
  if (!MAPBOX_TOKEN || !query || String(query).trim().length < 2) return [];
  let url = `${MAPBOX_SUGGEST_URL}?q=${encodeURIComponent(query)}&limit=${Math.max(1, Math.min(10, limit))}`
          + `&country=us&session_token=${encodeURIComponent(sessionToken || 'anon')}&access_token=${encodeURIComponent(MAPBOX_TOKEN)}`;
  if (proximity && proximity.lat != null && proximity.lng != null) {
    url += `&proximity=${encodeURIComponent(proximity.lng + ',' + proximity.lat)}`;
  }
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) { console.warn(`[Suggest] Mapbox ${res.status}`); return []; }
    const json = await res.json();
    const sugg = Array.isArray(json?.suggestions) ? json.suggestions : [];
    return sugg
      .filter((s) => s && s.mapbox_id)
      .map((s) => ({ id: s.mapbox_id, label: s.full_address || [s.name, s.place_formatted].filter(Boolean).join(', ') }));
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('[Suggest] Mapbox failed:', err.message);
    return [];
  } finally { clearTimeout(t); }
}

// Resolve a suggestion (its mapbox_id) to coordinates + address. Must share the
// sessionToken used for the suggest call.
async function retrievePlace(mapboxId, sessionToken) {
  if (!MAPBOX_TOKEN || !mapboxId) return null;
  const url = `${MAPBOX_RETRIEVE_URL}/${encodeURIComponent(mapboxId)}`
            + `?session_token=${encodeURIComponent(sessionToken || 'anon')}&access_token=${encodeURIComponent(MAPBOX_TOKEN)}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) { console.warn(`[Retrieve] Mapbox ${res.status}`); return null; }
    const json = await res.json();
    const feat = json?.features?.[0];
    const c = feat?.geometry?.coordinates; // [lng, lat]
    if (!c || c.length < 2) return null;
    const p = feat?.properties || {};
    return { lat: c[1], lng: c[0], address: p.full_address || p.place_formatted || p.name || null };
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('[Retrieve] Mapbox failed:', err.message);
    return null;
  } finally { clearTimeout(t); }
}

// ─── Driving directions (route distance + duration) ──────────────────────────
// Mapbox driving-traffic. Returns { distanceMeters, durationSeconds, approx:false },
// or a straight-line fallback ({ approx:true, durationSeconds:null }) when Mapbox
// is unavailable so an estimate can still be produced.
const EARTH_M = 6371000;
function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1), dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(a)));
}

async function routeEstimate(fromLat, fromLng, toLat, toLng) {
  const fallback = () => ({ distanceMeters: haversineMeters(fromLat, fromLng, toLat, toLng) * 1.3, durationSeconds: null, approx: true });
  if (!MAPBOX_TOKEN) return fallback();
  const url = `${MAPBOX_DIR_URL}/${fromLng},${fromLat};${toLng},${toLat}`
            + `?overview=false&access_token=${encodeURIComponent(MAPBOX_TOKEN)}`;
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), FETCH_TIMEOUT);
  try {
    const res = await ufetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal });
    if (!res.ok) { console.warn(`[Directions] Mapbox ${res.status}`); return fallback(); }
    const json = await res.json();
    const route = json?.routes?.[0];
    if (!route || route.distance == null) return fallback();
    return { distanceMeters: route.distance, durationSeconds: route.duration ?? null, approx: false };
  } catch (err) {
    if (err.name !== 'AbortError') console.warn('[Directions] Mapbox failed:', err.message);
    return fallback();
  } finally { clearTimeout(t); }
}

module.exports = { reverseGeocode, forwardGeocode, suggestPlaces, retrievePlace, routeEstimate };
