/**
 * Add a per-driver "paid for the Taxi Meter add-on" flag.
 *
 * The Taxi Meter is a $16/month paid add-on sold ON TOP of the main queue
 * subscription. It is implemented as a SUBSCRIPTION ITEM on the driver's
 * existing Stripe subscription (price = STRIPE_METER_PRICE_ID), never as a
 * separate subscription — so the main subscription-status logic
 * (pickRelevantSubscription / syncSubscriptionFromStripe) is untouched, and a
 * driver can never hold the meter item without an active main subscription.
 *
 * Semantics:
 *   meter_access = false → no meter add-on; the meter view shows a paywall and
 *                          /api/driver/meter/* returns 402 meter_access_required
 *   meter_access = true  → the live subscription carries the meter price item;
 *                          the meter is unlocked
 *
 * This column is DERIVED, never hand-set: it is recomputed from Stripe truth
 * (does the live subscription contain the meter price?) by both the Stripe
 * webhook (customer.subscription.*) and the on-demand sync
 * (syncSubscriptionFromStripe). So cancelling the add-on, or the main
 * subscription lapsing, clears it automatically on the next sync/webhook.
 *
 * Existing drivers start with meter_access = false — nobody has paid for the
 * add-on yet, so the back-fill is simply the column default.
 */
exports.up = async function up(knex) {
  await knex.schema.alterTable('drivers', (table) => {
    table.boolean('meter_access').notNullable().defaultTo(false);
  });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('drivers', (table) => {
    table.dropColumn('meter_access');
  });
};
