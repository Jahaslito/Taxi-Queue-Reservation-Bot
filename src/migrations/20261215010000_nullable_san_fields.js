/**
 * Make the SAN eDispatch fields nullable so a meter-only driver can register
 * without them.
 *
 * Historically every driver was a queue driver, so `san_username`,
 * `san_password` and `vehicle_number` were NOT NULL. Now a driver can sign up for
 * the Taxi Meter alone — they have no SAN queue login and no SAN cab — so these
 * must be optional. Queue signups still require them (enforced in the register
 * controller, not the column).
 *
 * Raw `DROP NOT NULL` is used so ONLY the null constraint changes — the column
 * types are left exactly as they are. Existing rows are unaffected (a value that
 * was there stays there).
 */
exports.up = async function up(knex) {
  await knex.raw('ALTER TABLE drivers ALTER COLUMN san_username DROP NOT NULL');
  await knex.raw('ALTER TABLE drivers ALTER COLUMN san_password DROP NOT NULL');
  await knex.raw('ALTER TABLE drivers ALTER COLUMN vehicle_number DROP NOT NULL');
};

exports.down = async function down(knex) {
  // Best-effort restore. This will fail if any meter-only rows carry NULLs in
  // these columns (expected once meter-only drivers exist) — that's correct:
  // the constraint genuinely no longer holds, so the down-migration can't lie.
  await knex.raw('ALTER TABLE drivers ALTER COLUMN san_username SET NOT NULL');
  await knex.raw('ALTER TABLE drivers ALTER COLUMN san_password SET NOT NULL');
  await knex.raw('ALTER TABLE drivers ALTER COLUMN vehicle_number SET NOT NULL');
};
