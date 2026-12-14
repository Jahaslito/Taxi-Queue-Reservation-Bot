/**
 * meter_trips — completed taxi-meter trips recorded by the driver app's Taxi
 * Meter. Each row is one finished ride (driver taps "End Ride"): its time span,
 * distance, waiting time, start/end location, the rates in effect, and the full
 * cost breakdown. Rows are created from the device (local-first) and synced here;
 * `client_trip_id` is a device-generated idempotency key so a trip synced late or
 * retried is never stored twice.
 *
 * Addresses are reverse-geocoded server-side from the coordinates (Mapbox) at
 * save time and stored alongside the raw lat/lng, so history stays readable even
 * if geocoding is later unavailable.
 */

exports.up = async function (knex) {
  await knex.schema.createTable('meter_trips', (table) => {
    table.increments('id').primary();
    table.integer('driver_id').notNullable()
      .references('id').inTable('drivers').onDelete('CASCADE');

    // Device-generated idempotency key (unique per driver).
    table.string('client_trip_id', 64).notNullable();

    table.timestamp('started_at', { useTz: true }).notNullable();
    table.timestamp('ended_at',   { useTz: true }).notNullable();
    table.integer('duration_seconds').notNullable().defaultTo(0);

    table.decimal('total_miles',  9, 3).notNullable().defaultTo(0); // odometer (all movement)
    table.decimal('billed_miles', 9, 3).notNullable().defaultTo(0); // above-switchover miles only
    table.integer('waiting_seconds').notNullable().defaultTo(0);

    // Trip endpoints — nullable (GPS may be denied, or a test-mode trip).
    table.decimal('start_lat', 9, 6);
    table.decimal('start_lng', 9, 6);
    table.decimal('end_lat',   9, 6);
    table.decimal('end_lng',   9, 6);
    table.text('start_address'); // reverse-geocoded (Mapbox), nullable
    table.text('end_address');

    // Rates in effect for this trip (for receipt / audit reproduction).
    table.decimal('base_fare',   10, 2).notNullable().defaultTo(0);
    table.decimal('per_mile',    10, 2).notNullable().defaultTo(0);
    table.decimal('per_hour',    10, 2).notNullable().defaultTo(0); // waiting rate, $/hour
    table.decimal('airport_fee', 10, 2).notNullable().defaultTo(0);
    table.boolean('airport_applied').notNullable().defaultTo(false);

    // Cost breakdown (sums to fare_total).
    table.decimal('fare_flag',    10, 2).notNullable().defaultTo(0);
    table.decimal('fare_mileage', 10, 2).notNullable().defaultTo(0);
    table.decimal('fare_time',    10, 2).notNullable().defaultTo(0);
    table.decimal('fare_fees',    10, 2).notNullable().defaultTo(0);
    table.decimal('fare_total',   10, 2).notNullable().defaultTo(0);

    table.timestamp('created_at', { useTz: true }).defaultTo(knex.fn.now());

    table.unique(['driver_id', 'client_trip_id'], 'uq_meter_trips_driver_client');
    table.index(['driver_id', 'ended_at'], 'idx_meter_trips_driver_ended');
  });
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('meter_trips');
};
