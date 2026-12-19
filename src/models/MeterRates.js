const db = require('../config/database');

const TABLE = 'meter_rates';

// 2026 MTS standard maximums + the airport flat rate. Used to seed the single
// config row if it is somehow missing (e.g. a fresh DB that skipped the seed).
const DEFAULTS = {
  base_fare:        4.00,
  per_mile:         4.30,
  per_hour:        34.00,
  airport_fee:      2.98,
  flat_rate_amount: 28.00,
  flat_rate_miles:   5.00,
};

class MeterRates {
  /** The current rates (single row, id=1). Self-heals if the row is missing. */
  static async get() {
    let row = await db(TABLE).where({ id: 1 }).first();
    if (!row) {
      [row] = await db(TABLE).insert({ id: 1, ...DEFAULTS }).returning('*');
    }
    return row;
  }

  /** Apply a partial update (only the columns in `patch`) and stamp the editor. */
  static async update(patch, adminId) {
    await MeterRates.get(); // ensure the row exists
    const [row] = await db(TABLE)
      .where({ id: 1 })
      .update({ ...patch, updated_by: adminId ?? null, updated_at: db.fn.now() })
      .returning('*');
    return row;
  }
}

MeterRates.DEFAULTS = DEFAULTS;
module.exports = MeterRates;
