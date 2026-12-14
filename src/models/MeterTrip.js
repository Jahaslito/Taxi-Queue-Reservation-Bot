const db = require('../config/database');

const TABLE = 'meter_trips';

class MeterTrip {
  /** A driver's trip by its device-generated idempotency key (or undefined). */
  static findByClient(driverId, clientTripId) {
    return db(TABLE).where({ driver_id: driverId, client_trip_id: clientTripId }).first();
  }

  static async create(data) {
    const [row] = await db(TABLE).insert(data).returning('*');
    return row;
  }

  // Build a filtered query (a fresh builder each call — never share across
  // count/select). Filters: year, month (1-12), q (address substring). Month and
  // year are evaluated in Pacific Time to match how the app presents dates.
  static filtered(driverId, { year, month, q } = {}) {
    const qb = db(TABLE).where({ driver_id: driverId });
    if (year)  qb.whereRaw("EXTRACT(YEAR  FROM ended_at AT TIME ZONE 'America/Los_Angeles') = ?", [year]);
    if (month) qb.whereRaw("EXTRACT(MONTH FROM ended_at AT TIME ZONE 'America/Los_Angeles') = ?", [month]);
    if (q) {
      const pat = `%${q}%`;
      qb.where(function () {
        this.where('start_address', 'ilike', pat).orWhere('end_address', 'ilike', pat);
      });
    }
    return qb;
  }

  static findByDriver(driverId, { limit = 50, offset = 0, ...filters } = {}) {
    return MeterTrip.filtered(driverId, filters)
      .orderBy('ended_at', 'desc')
      .limit(limit)
      .offset(offset);
  }

  static countByDriver(driverId, filters = {}) {
    return MeterTrip.filtered(driverId, filters).count('* as count').first();
  }

  // Distinct years present (Pacific), newest first — powers the year dropdown.
  static async years(driverId) {
    const rows = await db(TABLE)
      .where({ driver_id: driverId })
      .select(db.raw("DISTINCT EXTRACT(YEAR FROM ended_at AT TIME ZONE 'America/Los_Angeles')::int AS year"))
      .orderBy('year', 'desc');
    return rows.map((r) => r.year);
  }

  // ─── Admin (all-drivers) views ──────────────────────────────────────────────
  // Same filters as the per-driver list, but across every driver and joined to
  // the drivers table so results carry the driver's name + vehicle number. `q`
  // matches the trip's addresses OR the driver's name OR their vehicle number,
  // so the admin search box doubles as a driver/cab filter.
  static filteredAll({ year, month, q } = {}) {
    const qb = db(`${TABLE} as mt`).join('drivers as d', 'd.id', 'mt.driver_id');
    if (year)  qb.whereRaw("EXTRACT(YEAR  FROM mt.ended_at AT TIME ZONE 'America/Los_Angeles') = ?", [year]);
    if (month) qb.whereRaw("EXTRACT(MONTH FROM mt.ended_at AT TIME ZONE 'America/Los_Angeles') = ?", [month]);
    if (q) {
      const pat = `%${q}%`;
      qb.where(function () {
        this.where('mt.start_address', 'ilike', pat)
          .orWhere('mt.end_address', 'ilike', pat)
          .orWhere('d.name', 'ilike', pat)
          .orWhere('d.vehicle_number', 'ilike', pat);
      });
    }
    return qb;
  }

  static findAll({ limit = 25, offset = 0, ...filters } = {}) {
    return MeterTrip.filteredAll(filters)
      .select('mt.*', 'd.name as driver_name', 'd.vehicle_number')
      .orderBy('mt.ended_at', 'desc')
      .limit(limit)
      .offset(offset);
  }

  static countAll(filters = {}) {
    return MeterTrip.filteredAll(filters).count('* as count').first();
  }

  // Aggregate totals for the WHOLE filtered set (not just the current page):
  // trip count, revenue, distance and waiting time. Powers the summary row.
  static summaryAll(filters = {}) {
    return MeterTrip.filteredAll(filters)
      .select(
        db.raw('COUNT(*)::int                          AS trips'),
        db.raw('COALESCE(SUM(mt.fare_total), 0)        AS revenue'),
        db.raw('COALESCE(SUM(mt.total_miles), 0)       AS total_miles'),
        db.raw('COALESCE(SUM(mt.billed_miles), 0)      AS billed_miles'),
        db.raw('COALESCE(SUM(mt.waiting_seconds), 0)::int AS waiting_seconds'),
      )
      .first();
  }

  // Distinct years across ALL drivers (Pacific), newest first.
  static async yearsAll() {
    const rows = await db(TABLE)
      .select(db.raw("DISTINCT EXTRACT(YEAR FROM ended_at AT TIME ZONE 'America/Los_Angeles')::int AS year"))
      .orderBy('year', 'desc');
    return rows.map((r) => r.year);
  }
}

module.exports = MeterTrip;
