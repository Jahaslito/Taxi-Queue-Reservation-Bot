/**
 * Integration tests — Queue Management as an independent service.
 *
 * Queue and the Taxi Meter are now separate $16/mo line items. These tests cover
 * the queue-access gate (requireQueueAccess) that locks a meter-only driver out
 * of the queue/bot routes, and the queue subscribe/cancel guards that return
 * before any Stripe network call.
 *
 * Run independently: npx jest tests/api/queue-service.test.js --runInBand
 */

const request   = require('supertest');
const createApp = require('../helpers/createApp');
const { db, migrateUp, truncateAll } = require('../helpers/db');
const { createDriver, createAdmin, driverCookie, adminCookie } = require('../helpers/fixtures');

const app = createApp();

let driver, dCookie;

beforeAll(async () => { await migrateUp(); });
beforeEach(async () => {
  driver  = await createDriver();            // default: queue_access + meter_access
  dCookie = driverCookie(driver.id);
});
afterEach(async () => { await truncateAll(); });

// ─── requireQueueAccess gate ──────────────────────────────────────────────────
describe('queue access gate (requireQueueAccess)', () => {
  // All behind requireSubscription THEN requireQueueAccess.
  const QUEUE_ROUTES = [
    ['get',  '/api/driver/logs'],
    ['get',  '/api/driver/status/today'],
    ['post', '/api/driver/trigger'],
    ['post', '/api/driver/remove-queue'],
    ['post', '/api/driver/redzone-remove'],
  ];

  test.each(QUEUE_ROUTES)('%s %s — meter-only driver → 402 queue_access_required', async (method, path) => {
    const meterOnly = await createDriver({ queue_access: false, meter_access: true });
    const res = await request(app)[method](path).set('Cookie', driverCookie(meterOnly.id));
    expect(res.status).toBe(402);
    expect(res.body.error).toBe('queue_access_required');
  });

  test('GET /logs — a driver WITH queue access is not gated', async () => {
    const res = await request(app).get('/api/driver/logs').set('Cookie', dCookie);
    expect(res.status).toBe(200);
  });

  test('a meter-only driver can still reach the meter routes', async () => {
    const meterOnly = await createDriver({ queue_access: false, meter_access: true });
    const res = await request(app).get('/api/driver/meter/trips')
      .set('Cookie', driverCookie(meterOnly.id));
    expect(res.status).toBe(200); // requireMeterAccess passes; requireQueueAccess never runs here
  });
});

// ─── queue subscribe/cancel guards (no Stripe network) ────────────────────────
describe('queue subscribe/cancel guards (no Stripe network)', () => {
  test('POST /queue/subscribe — already has access → idempotent success', async () => {
    const res = await request(app).post('/api/driver/queue/subscribe').set('Cookie', dCookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, queue_access: true, already: true });
  });

  test('POST /queue/subscribe — no queue price configured → 503 queue_not_configured', async () => {
    const prev = process.env.STRIPE_PRICE_ID;
    delete process.env.STRIPE_PRICE_ID;
    // Meter-only driver (lacks queue) so the handler gets past the "already" check.
    const meterOnly = await createDriver({ queue_access: false, meter_access: true });
    try {
      const res = await request(app).post('/api/driver/queue/subscribe')
        .set('Cookie', driverCookie(meterOnly.id));
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('queue_not_configured');
    } finally {
      if (prev === undefined) delete process.env.STRIPE_PRICE_ID;
      else process.env.STRIPE_PRICE_ID = prev;
    }
  });

  test('POST /queue/subscribe — price set but no live sub → 402 subscription_required', async () => {
    process.env.STRIPE_PRICE_ID = 'price_test_queue';
    const noSub = await createDriver({
      queue_access: false,
      meter_access: false,
      subscription_status: 'canceled',
      stripe_subscription_id: null,
    });
    try {
      const res = await request(app).post('/api/driver/queue/subscribe')
        .set('Cookie', driverCookie(noSub.id));
      expect(res.status).toBe(402);
      expect(res.body.error).toBe('subscription_required');
    } finally {
      delete process.env.STRIPE_PRICE_ID;
    }
  });

  test('POST /queue/cancel — queue is the only service → 409 last_service', async () => {
    const queueOnly = await createDriver({ queue_access: true, meter_access: false });
    const res = await request(app).post('/api/driver/queue/cancel')
      .set('Cookie', driverCookie(queueOnly.id));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('last_service');
    // Not dropped — they must use the account-cancellation flow instead.
    const row = await db('drivers').where({ id: queueOnly.id }).first();
    expect(row.queue_access).toBe(true);
  });

  test('POST /queue/cancel — a "both" driver drops queue, keeps meter', async () => {
    const both = await createDriver({ queue_access: true, meter_access: true, stripe_subscription_id: null });
    const res = await request(app).post('/api/driver/queue/cancel')
      .set('Cookie', driverCookie(both.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, queue_access: false });
    const row = await db('drivers').where({ id: both.id }).first();
    expect(row.queue_access).toBe(false);
    expect(row.meter_access).toBe(true); // meter untouched
  });
});

// ─── meter/cancel symmetric last-service guard ────────────────────────────────
describe('meter/cancel last-service guard (symmetric)', () => {
  test('POST /meter/cancel — meter is the only service → 409 last_service', async () => {
    const meterOnly = await createDriver({ queue_access: false, meter_access: true });
    const res = await request(app).post('/api/driver/meter/cancel')
      .set('Cookie', driverCookie(meterOnly.id));
    expect(res.status).toBe(409);
    expect(res.body.error).toBe('last_service');
    const row = await db('drivers').where({ id: meterOnly.id }).first();
    expect(row.meter_access).toBe(true);
  });
});

// ─── auth barrier parity ──────────────────────────────────────────────────────
describe('queue service — auth barrier', () => {
  test('POST /queue/subscribe — no cookie → 401', async () => {
    const res = await request(app).post('/api/driver/queue/subscribe');
    expect(res.status).toBe(401);
  });
  test('POST /queue/subscribe — admin cookie → 403', async () => {
    const admin = await createAdmin();
    const res = await request(app).post('/api/driver/queue/subscribe').set('Cookie', adminCookie(admin.id));
    expect(res.status).toBe(403);
  });
});
