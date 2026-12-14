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

module.exports = { reverseGeocode };
