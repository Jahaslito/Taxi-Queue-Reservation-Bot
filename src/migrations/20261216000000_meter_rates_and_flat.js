/**
 * Admin-managed meter rates + the $28 flat airport rate.
 *
 * 1. `meter_rates` — a single config row (id=1) holding the current MTS rates and
 *    the flat-airport-rate settings. Admins edit these from the Taxi Meter page so
 *    that when MTS updates its approved maximums, the change lands in one place and
 *    every driver's meter picks it up. Previously these numbers lived only as
 *    client-side defaults in the driver app.
 *
 * 2. `meter_trips` gains flat-rate columns so a completed flat-rate ride's receipt
 *    stays coherent (shows the $28 flat + any metered amount charged beyond the
 *    flat mileage, instead of loose flag/mileage/time lines that don't sum to the
 *    total).
 *
 * Defaults are the 2026 MTS standard maximums + the airport flat rate ($28 / 5 mi).
 */
exports.up = async function up(knex) {
  await knex.schema.createTable('meter_rates', (t) => {
    t.integer('id').primary();                                   // always 1 (single row)
    t.decimal('base_fare',        6, 2).notNullable().defaultTo(4.00);
    t.decimal('per_mile',         6, 2).notNullable().defaultTo(4.30);
    t.decimal('per_hour',         6, 2).notNullable().defaultTo(34.00);
    t.decimal('airport_fee',      6, 2).notNullable().defaultTo(2.98);
    t.decimal('flat_rate_amount', 7, 2).notNullable().defaultTo(28.00);
    t.decimal('flat_rate_miles',  5, 2).notNullable().defaultTo(5.00);
    t.integer('updated_by').nullable();                          // admin_users.id (no FK — audit only)
    t.timestamp('updated_at').notNullable().defaultTo(knex.fn.now());
  });
  await knex('meter_rates').insert({ id: 1 }); // column defaults fill the rest

  await knex.schema.alterTable('meter_trips', (t) => {
    t.boolean('flat_applied').notNullable().defaultTo(false);
    t.decimal('flat_amount', 7, 2).notNullable().defaultTo(0); // the flat rate charged ($28)
    t.decimal('flat_beyond', 7, 2).notNullable().defaultTo(0); // metered charge accrued past the flat mileage
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('meter_trips', (t) => {
    t.dropColumn('flat_applied');
    t.dropColumn('flat_amount');
    t.dropColumn('flat_beyond');
  });
  await knex.schema.dropTableIfExists('meter_rates');
};
