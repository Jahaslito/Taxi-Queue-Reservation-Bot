'use strict';

// ─── Login audit (Login Activity page) ───────────────────────────────────────
// Records every driver/admin login attempt — success and every failure exit —
// into login_events. Mounted FIRST on the two login routes (before loginLimiter
// and the validator) so it also sees attempts those reject:
//
//   router.post('/driver/login', auditLogin('driver'), loginLimiter, [...], validate, loginDriver)
//
// How it works:
//   • The middleware only subscribes to the response's `finish` / `close`
//     events and calls next(). Nothing runs before the response is on the wire,
//     so it adds no latency and can never change a login response.
//   • The login controller tags the outcome it knows about with noteLogin(res,
//     { accountId, reason }) — which account matched and why it failed.
//   • On finish, success = 2xx. A failure without a controller tag (validator
//     400, limiter 429, crash 5xx) gets its reason from the status code.
//   • The DB write is fire-and-forget inside try/catch; LoginEvent.record never
//     throws either. Passwords are never read.
//
// Client IP: production is Cloudflare → nginx → Express with `trust proxy` 1,
// so req.ip is the Cloudflare EDGE address, not the visitor. Cloudflare's
// CF-Connecting-IP carries the real client IP (Cloudflare overwrites any
// client-supplied value, and the origin firewall only admits Cloudflare), so it
// wins; req.ip (which already honours X-Forwarded-For per `trust proxy`) is the
// fallback for direct/dev traffic. The leftmost X-Forwarded-For entry is NOT
// used — it is whatever the client chose to send.
//
// Location comes only from Cloudflare's request headers — no third-party
// geo-IP lookup. CF-IPCountry is always present behind Cloudflare; cf-ipcity /
// cf-region / cf-iplatitude / cf-iplongitude need the "Add visitor location
// headers" Managed Transform turned on in the Cloudflare dashboard.

const net        = require('net');
const LoginEvent = require('../models/LoginEvent');

const UA_MAX         = 512;
const IDENTIFIER_MAX = 255;

// A blocked (429) client can hammer the endpoint; log at most one rate_limited
// row per client IP + form per window so a brute-force burst can't turn into
// a write flood. Every other outcome is already bounded by loginLimiter.
const RATE_LIMITED_LOG_WINDOW_MS = 60 * 1000;
const rateLimitedSeen = new Map(); // `${type}|${ip}` → last logged ms

// In-flight writes, so tests (and a graceful shutdown) can wait for them.
const pending = new Set();

// ─── Request → fields ────────────────────────────────────────────────────────

function header(req, name) {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0];
  return typeof v === 'string' ? v : undefined;
}

// Node decodes header bytes as latin1; Cloudflare sends city/region names as
// UTF-8 (e.g. "São Paulo"). Re-decode when the bytes look like UTF-8.
function decodeHeaderText(v) {
  if (!v) return null;
  let s = String(v).trim();
  if (/[\u0080-ÿ]/.test(s)) {
    const utf8 = Buffer.from(s, 'latin1').toString('utf8');
    if (!utf8.includes('�')) s = utf8;
  }
  return s ? s.slice(0, 100) : null;
}

function normalizeIp(ip) {
  if (!ip) return null;
  let s = String(ip).trim();
  if (s.startsWith('::ffff:') && net.isIPv4(s.slice(7))) s = s.slice(7); // IPv4-mapped IPv6
  return s ? s.slice(0, 64) : null;
}

function clientIp(req) {
  const cf = header(req, 'cf-connecting-ip');
  if (cf && net.isIP(cf.trim())) return normalizeIp(cf);
  return normalizeIp(req.ip || req.socket?.remoteAddress);
}

function coord(v, max) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && Math.abs(n) <= max ? n : null;
}

function geoFromHeaders(req) {
  let country = (header(req, 'cf-ipcountry') || '').trim().toUpperCase();
  if (!/^[A-Z0-9]{2}$/.test(country) || country === 'XX') country = null; // XX = unknown; T1 (Tor) kept
  return {
    country,
    region: decodeHeaderText(header(req, 'cf-region')),
    city:   decodeHeaderText(header(req, 'cf-ipcity')),
    lat:    coord(header(req, 'cf-iplatitude'), 90),
    lng:    coord(header(req, 'cf-iplongitude'), 180),
  };
}

// What the person typed into the login field. Drivers sign in with an email
// (normalised the same way loginDriver does) or a vehicle number; admins with
// a username. Passwords are never touched.
function identifierFrom(accountType, body) {
  const b = body && typeof body === 'object' ? body : {};
  let v;
  if (accountType === 'admin') v = b.username;
  else v = (b.email != null && b.email !== '') ? String(b.email).toLowerCase() : b.vehicleNumber;
  if (v == null || typeof v === 'object') return null;
  const s = String(v).trim();
  return s ? s.slice(0, IDENTIFIER_MAX) : null;
}

function reasonFromStatus(status) {
  if (status === 429) return 'rate_limited';
  if (status === 400 || status === 422) return 'invalid_request';
  if (status === 401) return 'bad_password';   // controller normally tags the exact reason
  if (status === 403) return 'inactive';
  return 'server_error';
}

function shouldSkipRateLimited(accountType, ip) {
  const key = `${accountType}|${ip || '?'}`;
  const now = Date.now();
  const last = rateLimitedSeen.get(key);
  if (last && now - last < RATE_LIMITED_LOG_WINDOW_MS) return true;
  rateLimitedSeen.set(key, now);
  if (rateLimitedSeen.size > 5000) {            // keep the map bounded
    for (const [k, t] of rateLimitedSeen) {
      if (now - t >= RATE_LIMITED_LOG_WINDOW_MS) rateLimitedSeen.delete(k);
    }
  }
  return false;
}

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Called by the login controllers at each exit to say which account matched
 * and why the attempt failed. Safe to call any number of times (last wins).
 */
function noteLogin(res, { accountId, reason } = {}) {
  try {
    res.locals.loginAudit = { accountId: accountId ?? null, reason: reason || null };
  } catch { /* never affect the login */ }
}

function buildEvent(accountType, req, res, startedAt, aborted) {
  const tag     = res.locals?.loginAudit || {};
  const status  = res.statusCode;
  const success = !aborted && status >= 200 && status < 300;
  const geo     = geoFromHeaders(req);
  const ua      = header(req, 'user-agent');
  return {
    createdAt:     startedAt,
    accountType,
    accountId:     Number.isInteger(tag.accountId) ? tag.accountId : null,
    identifier:    identifierFrom(accountType, req.body),
    success,
    failureReason: success ? null : (aborted ? 'aborted' : (tag.reason || reasonFromStatus(status))),
    ip:            clientIp(req),
    userAgent:     ua ? ua.slice(0, UA_MAX) : null,
    ...geo,
  };
}

function record(event) {
  if (event.failureReason === 'rate_limited' && shouldSkipRateLimited(event.accountType, event.ip)) return;
  const p = Promise.resolve()
    .then(() => LoginEvent.record(event))
    .catch((err) => console.warn('[LoginAudit] write failed:', err && err.message));
  pending.add(p);
  p.finally(() => pending.delete(p));
}

/** Express middleware factory — `accountType` is 'driver' or 'admin'. */
function auditLogin(accountType) {
  return function loginAuditMiddleware(req, res, next) {
    try {
      const startedAt = new Date();
      let done = false;
      const finalize = (aborted) => {
        if (done) return;
        done = true;
        try {
          record(buildEvent(accountType, req, res, startedAt, aborted));
        } catch (err) {
          console.warn('[LoginAudit] could not build login event:', err && err.message);
        }
      };
      res.once('finish', () => finalize(false));
      // `close` without `finish` = the client went away before we answered.
      res.once('close', () => { if (!res.writableFinished) finalize(true); });
    } catch { /* never block a login */ }
    next();
  };
}

/** Resolves once every queued login_events write has settled (tests / shutdown). */
async function flushLoginAudit() {
  while (pending.size) await Promise.allSettled([...pending]);
}

/** Test hook: forget the rate_limited de-dup window. */
function _resetLoginAuditState() {
  rateLimitedSeen.clear();
}

module.exports = {
  auditLogin,
  noteLogin,
  flushLoginAudit,
  clientIp,
  geoFromHeaders,
  _resetLoginAuditState,
};
