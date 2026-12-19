const db = require('../config/database');

const TABLE = 'login_events';

const ACCOUNT_TYPES = ['driver', 'admin'];

// Every failure_reason the capture layer (middleware/loginAudit.js) can write.
// Mirrors the real exits of loginDriver / loginAdmin plus the middleware in
// front of them (validator → 400, loginLimiter → 429).
const REASONS = [
  'unknown_account',   // no driver/admin matched the identifier
  'bad_password',      // account matched, password did not
  'inactive',          // driver: right password, account deactivated by an admin (403)
  'invalid_request',   // request failed validation (missing password, bad email format)
  'rate_limited',      // blocked by loginLimiter (429) before credentials were checked
  'server_error',      // unexpected 5xx
  'aborted',           // client disconnected before the response was sent
];

// Escape LIKE wildcards so a search for "50%" or "a_b" matches literally.
function likePattern(q) {
  return `%${String(q).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

// pg returns DECIMAL as strings.
function serialize(row) {
  if (!row) return row;
  return {
    ...row,
    lat: row.lat != null ? Number(row.lat) : null,
    lng: row.lng != null ? Number(row.lng) : null,
  };
}

class LoginEvent {
  /**
   * Insert one attempt. Never throws — a logging failure must not affect the
   * login it records. Returns true on success, false if the write failed.
   */
  static async record(event) {
    try {
      await db(TABLE).insert({
        created_at:     event.createdAt || new Date(),
        account_type:   event.accountType,
        account_id:     Number.isInteger(event.accountId) ? event.accountId : null,
        identifier:     event.identifier ?? null,
        success:        !!event.success,
        failure_reason: event.success ? null : (event.failureReason || null),
        ip:             event.ip ?? null,
        user_agent:     event.userAgent ?? null,
        country:        event.country ?? null,
        region:         event.region ?? null,
        city:           event.city ?? null,
        lat:            Number.isFinite(event.lat) ? event.lat : null,
        lng:            Number.isFinite(event.lng) ? event.lng : null,
      });
      return true;
    } catch (err) {
      console.warn('[LoginEvent] could not record login attempt:', err.message);
      return false;
    }
  }

  /**
   * Base query for the admin list: login_events joined (polymorphically) to the
   * driver or admin it matched, with every filter applied.
   *
   *   q            free text — identifier, driver name/email/vehicle #, admin
   *                username, IP, city, region, country
   *   success      true | false
   *   accountType  'driver' | 'admin'
   *   reason       one of REASONS
   *   country      2-letter code (exact)
   *   from / to    YYYY-MM-DD, inclusive, Pacific calendar days
   */
  static filtered({ q, success, accountType, reason, country, from, to } = {}) {
    const qb = db(`${TABLE} as le`)
      .leftJoin('drivers as d', function () {
        this.on('d.id', '=', 'le.account_id').andOnVal('le.account_type', '=', 'driver');
      })
      .leftJoin('admin_users as a', function () {
        this.on('a.id', '=', 'le.account_id').andOnVal('le.account_type', '=', 'admin');
      });

    if (success === true || success === false) qb.where('le.success', success);
    if (accountType) qb.where('le.account_type', accountType);
    if (reason)      qb.where('le.failure_reason', reason);
    if (country)     qb.where('le.country', String(country).toUpperCase());
    if (from) qb.whereRaw("le.created_at >= (?::date)::timestamp AT TIME ZONE 'America/Los_Angeles'", [from]);
    if (to)   qb.whereRaw("le.created_at <  ((?::date) + 1)::timestamp AT TIME ZONE 'America/Los_Angeles'", [to]);

    if (q) {
      const pat = likePattern(q);
      qb.where(function () {
        this.where('le.identifier', 'ilike', pat)
          .orWhere('le.ip', 'ilike', pat)
          .orWhere('le.city', 'ilike', pat)
          .orWhere('le.region', 'ilike', pat)
          .orWhere('le.country', 'ilike', pat)
          .orWhere('d.name', 'ilike', pat)
          .orWhere('d.email', 'ilike', pat)
          .orWhere('d.vehicle_number', 'ilike', pat)
          .orWhere('a.username', 'ilike', pat);
      });
    }
    return qb;
  }

  static async findAll({ limit = 50, offset = 0, ...filters } = {}) {
    const rows = await LoginEvent.filtered(filters)
      .select(
        'le.*',
        'd.name as driver_name',
        'd.email as driver_email',
        'd.vehicle_number as driver_vehicle',
        'a.username as admin_username',
      )
      .orderBy([{ column: 'le.created_at', order: 'desc' }, { column: 'le.id', order: 'desc' }])
      .limit(limit)
      .offset(offset);
    return rows.map(serialize);
  }

  /** Totals for the WHOLE filtered set (not just the page). */
  static async summary(filters = {}) {
    const row = await LoginEvent.filtered(filters)
      .select(
        db.raw('COUNT(*)::int                                   AS total'),
        db.raw('COUNT(*) FILTER (WHERE le.success)::int         AS succeeded'),
        db.raw('COUNT(*) FILTER (WHERE NOT le.success)::int     AS failed'),
        db.raw('COUNT(DISTINCT le.ip)::int                      AS unique_ips'),
      )
      .first();
    return {
      total:      row?.total      || 0,
      succeeded:  row?.succeeded  || 0,
      failed:     row?.failed     || 0,
      unique_ips: row?.unique_ips || 0,
    };
  }

  /** Countries seen, most attempts first — powers the country dropdown. */
  static async countries() {
    const rows = await db(TABLE)
      .select('country')
      .count('* as attempts')
      .whereNotNull('country')
      .groupBy('country')
      .orderBy([{ column: 'attempts', order: 'desc' }, { column: 'country', order: 'asc' }])
      .limit(250);
    return rows.map((r) => ({ country: r.country, attempts: Number(r.attempts) }));
  }
}

LoginEvent.ACCOUNT_TYPES = ACCOUNT_TYPES;
LoginEvent.REASONS = REASONS;

module.exports = LoginEvent;
