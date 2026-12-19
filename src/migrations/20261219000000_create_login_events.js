/**
 * login_events — one row per login attempt (driver app + admin panel), success
 * or failure, for the admin "Login Activity" page.
 *
 * Captured by src/middleware/loginAudit.js on the response's `finish` event, so
 * the write never adds latency to, or changes, a login response.
 *
 *   account_type   'driver' | 'admin' — which login form was used
 *   account_id     drivers.id / admin_users.id that matched, NULL when no
 *                  account matched (unknown_account) or the attempt was blocked
 *                  before lookup (rate_limited / invalid_request). Deliberately
 *                  NOT a foreign key: it is polymorphic on account_type, and the
 *                  history must survive the account being deleted.
 *   identifier     what was typed in the login field (driver email or vehicle #,
 *                  admin username). NEVER a password.
 *   failure_reason NULL on success; otherwise one of LoginEvent.REASONS.
 *   ip / location  client IP (CF-Connecting-IP behind Cloudflare) and the
 *                  Cloudflare visitor-location headers. Country needs only
 *                  Cloudflare's IP geolocation; region/city/lat/lng need the
 *                  "Add visitor location headers" Managed Transform enabled.
 */

exports.up = async function (knex) {
  await knex.schema.createTable('login_events', (table) => {
    table.bigIncrements('id').primary();
    table.timestamp('created_at', { useTz: true }).notNullable().defaultTo(knex.fn.now());

    table.string('account_type', 16).notNullable();
    table.integer('account_id');
    table.string('identifier', 255);

    table.boolean('success').notNullable();
    table.string('failure_reason', 32);

    table.string('ip', 64);
    table.string('user_agent', 512);

    table.string('country', 8);
    table.string('region', 100);
    table.string('city', 100);
    table.decimal('lat', 9, 6);
    table.decimal('lng', 9, 6);
  });

  await knex.raw(`
    ALTER TABLE login_events
      ADD CONSTRAINT chk_login_events_account_type CHECK (account_type IN ('driver', 'admin'))
  `);

  // Newest-first list (the default view) + each filter column paired with time,
  // so a filtered page is an index range scan rather than a sort of the table.
  await knex.raw('CREATE INDEX idx_login_events_created     ON login_events (created_at DESC, id DESC)');
  await knex.raw('CREATE INDEX idx_login_events_success     ON login_events (success, created_at DESC)');
  await knex.raw('CREATE INDEX idx_login_events_type        ON login_events (account_type, created_at DESC)');
  await knex.raw('CREATE INDEX idx_login_events_reason      ON login_events (failure_reason, created_at DESC)');
  await knex.raw('CREATE INDEX idx_login_events_country     ON login_events (country, created_at DESC)');
  await knex.raw('CREATE INDEX idx_login_events_account     ON login_events (account_type, account_id, created_at DESC)');
  await knex.raw('CREATE INDEX idx_login_events_ip          ON login_events (ip, created_at DESC)');
};

exports.down = async function (knex) {
  await knex.schema.dropTableIfExists('login_events');
};
