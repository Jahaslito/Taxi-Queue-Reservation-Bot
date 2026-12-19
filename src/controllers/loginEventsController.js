'use strict';

// ─── Admin Login Activity controller ─────────────────────────────────────────
// Read-only list of every driver/admin login attempt (login_events), newest
// first, with server-side search, filters, pagination and a summary for the
// active filter. Mounted under /api/admin, whose restrictInsuranceRole 403's the
// confined 'insurance' role — only super_admins reach here.

const LoginEvent = require('../models/LoginEvent');

function str(v, max) {
  return (typeof v === 'string' && v.trim()) ? v.trim().slice(0, max) : undefined;
}

function filtersFrom(query) {
  const result = str(query.result, 10);
  return {
    q:           str(query.q, 120),
    success:     result === 'success' ? true : result === 'failed' ? false : undefined,
    accountType: LoginEvent.ACCOUNT_TYPES.includes(query.type) ? query.type : undefined,
    reason:      LoginEvent.REASONS.includes(query.reason) ? query.reason : undefined,
    country:     str(query.country, 8),
    from:        str(query.from, 10),
    to:          str(query.to, 10),
  };
}

async function list(req, res, next) {
  try {
    const limit  = Math.min(parseInt(req.query.limit, 10) || 50, 200);
    const offset = Math.max(0, parseInt(req.query.offset, 10) || 0);
    const filters = filtersFrom(req.query);

    const [events, summary] = await Promise.all([
      LoginEvent.findAll({ limit, offset, ...filters }),
      LoginEvent.summary(filters),
    ]);

    res.json({ events, total: summary.total, limit, offset, summary });
  } catch (err) { next(err); }
}

async function countries(req, res, next) {
  try {
    res.json({ countries: await LoginEvent.countries() });
  } catch (err) { next(err); }
}

module.exports = { list, countries };
