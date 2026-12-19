/**
 * Add a per-driver "paid for Queue Management" flag — the mirror of
 * `meter_access`.
 *
 * Background: historically EVERY driver's subscription was the queue plan
 * (STRIPE_PRICE_ID), and the Taxi Meter was an add-on item on top. "Has a live
 * subscription" therefore meant "has queue access". We now sell the two services
 * independently — a subscription can carry the queue price, the meter price, or
 * both — so access must be derived PER LINE ITEM, exactly like `meter_access`.
 *
 * Semantics:
 *   queue_access = false → no queue plan; the queue/bot routes return 402 and the
 *                          app hides the queue UI (meter-only drivers)
 *   queue_access = true  → the live subscription carries the queue price item;
 *                          queue management + the bot are unlocked
 *
 * Like meter_access this column is DERIVED, never hand-set: recomputed from Stripe
 * truth (does the live subscription contain the queue price?) by the webhook and
 * by syncSubscriptionFromStripe.
 *
 * Back-fill: every pre-existing driver signed up under the old model where the
 * only option was the queue plan, so every driver with a currently LIVE
 * subscription already has queue access — grant it so nobody is locked out on
 * deploy. Non-live drivers are left false and will re-derive on their next
 * sync/webhook.
 */
exports.up = async function up(knex) {
  await knex.schema.alterTable('drivers', (table) => {
    table.boolean('queue_access').notNullable().defaultTo(false);
  });

  // Grant queue access to everyone who currently holds a live subscription
  // (under the old model that subscription IS the queue plan).
  await knex('drivers')
    .whereIn('subscription_status', ['active', 'trialing'])
    .update({ queue_access: true });
};

exports.down = async function down(knex) {
  await knex.schema.alterTable('drivers', (table) => {
    table.dropColumn('queue_access');
  });
};
