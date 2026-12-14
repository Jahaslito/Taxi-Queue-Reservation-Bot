/**
 * Integration tests — Taxi Meter trip history
 *   Driver: /api/driver/meter/trips, /meter/trips/years
 *   Admin:  /api/admin/meter/trips, /meter/trips/years
 *
 * Run independently: npx jest tests/api/meter.test.js --runInBand
 *
 * Covers: auth barriers, create + idempotency, validation, serialization,
 * pagination, year/month/q filters (Pacific-time), driver isolation, the
 * admin all-drivers view + aggregate summary + driver/cab search, and the
 * insurance-role 403 gate.
 */

const request   = require('supertest');
const createApp = require('../helpers/createApp');
const { db, migrateUp, truncateAll } = require('../helpers/db');
const { createDriver, createAdmin, driverCookie, adminCookie } = require('../helpers/fixtures');

const app = createApp();

// Seed a meter_trips row directly (deterministic; bypasses geocoding).
function seedTrip(driverId, overrides = {}) {
  const defaults = {
    driver_id:        driverId,
    client_trip_id:   `seed_${Math.random().toString(36).slice(2, 12)}`,
    started_at:       new Date('2026-06-15T19:30:00Z'),
    ended_at:         new Date('2026-06-15T20:00:00Z'), // 13:00 PT → 2026-06
    duration_seconds: 1800,
    total_miles:      5.0,
    billed_miles:     4.5,
    waiting_seconds:  120,
    start_address:    'Gaslamp Quarter, San Diego',
    end_address:      'La Jolla, San Diego',
    base_fare:        4, per_mile: 4.30, per_hour: 34, airport_fee: 2.98,
    airport_applied:  false,
    fare_flag:        4, fare_mileage: 19.35, fare_time: 1.13, fare_fees: 0,
    fare_total:       24.48,
  };
  return db('meter_trips').insert({ ...defaults, ...overrides }).returning('*').then(r => r[0]);
}

const validBody = (over = {}) => ({
  client_trip_id:   'trip-abc',
  started_at:       '2026-06-15T19:30:00.000Z',
  ended_at:         '2026-06-15T20:00:00.000Z',
  duration_seconds: 1800,
  total_miles:      5.2,
  billed_miles:     4.8,
  waiting_seconds:  90,
  base_fare: 4, per_mile: 4.3, per_hour: 34, airport_fee: 2.98, airport_applied: false,
  fare_flag: 4, fare_mileage: 20.64, fare_time: 0.85, fare_fees: 0, fare_total: 25.49,
  ...over,
});

let driver, dCookie;

beforeAll(async () => { await migrateUp(); });
beforeEach(async () => {
  driver  = await createDriver();
  dCookie = driverCookie(driver.id);
});
afterEach(async () => { await truncateAll(); });

// ───────────────────────── DRIVER ─────────────────────────
describe('driver meter — auth barrier', () => {
  const ENDPOINTS = [
    ['post', '/api/driver/meter/trips'],
    ['get',  '/api/driver/meter/trips'],
    ['get',  '/api/driver/meter/trips/years'],
  ];
  test.each(ENDPOINTS)('%s %s — no cookie → 401', async (method, path) => {
    const res = await request(app)[method](path);
    expect(res.status).toBe(401);
  });
  test.each(ENDPOINTS)('%s %s — admin cookie → 403', async (method, path) => {
    const admin = await createAdmin();
    const res = await request(app)[method](path).set('Cookie', adminCookie(admin.id));
    expect(res.status).toBe(403);
  });
});

describe('driver meter — add-on paywall gate (requireMeterAccess)', () => {
  const ENDPOINTS = [
    ['post', '/api/driver/meter/trips'],
    ['get',  '/api/driver/meter/trips'],
    ['get',  '/api/driver/meter/trips/years'],
  ];

  test.each(ENDPOINTS)('%s %s — no meter add-on → 402 meter_access_required', async (method, path) => {
    const locked  = await createDriver({ meter_access: false });
    const cookie  = driverCookie(locked.id);
    const req     = request(app)[method](path).set('Cookie', cookie);
    const res     = method === 'post' ? await req.send(validBody()) : await req;
    expect(res.status).toBe(402);
    expect(res.body.error).toBe('meter_access_required');
  });

  test('with the add-on → trips work (not gated)', async () => {
    // Default fixture driver has meter_access: true.
    const res = await request(app).post('/api/driver/meter/trips')
      .set('Cookie', dCookie).send(validBody());
    expect(res.status).toBe(201);
  });

  test('a locked driver cannot read another driver’s trips either', async () => {
    await seedTrip(driver.id); // driver has access + a trip
    const locked = await createDriver({ meter_access: false });
    const res = await request(app).get('/api/driver/meter/trips')
      .set('Cookie', driverCookie(locked.id));
    expect(res.status).toBe(402);
  });
});

describe('driver meter — subscribe/cancel guards (no Stripe network)', () => {
  test('POST /meter/subscribe — already has access → idempotent success', async () => {
    const res = await request(app).post('/api/driver/meter/subscribe').set('Cookie', dCookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, meter_access: true, already: true });
  });

  test('POST /meter/subscribe — no meter price configured → 503 meter_not_configured', async () => {
    const prev = process.env.STRIPE_METER_PRICE_ID;
    delete process.env.STRIPE_METER_PRICE_ID;
    const locked = await createDriver({ meter_access: false });
    try {
      const res = await request(app).post('/api/driver/meter/subscribe')
        .set('Cookie', driverCookie(locked.id));
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('meter_not_configured');
    } finally {
      if (prev === undefined) delete process.env.STRIPE_METER_PRICE_ID;
      else process.env.STRIPE_METER_PRICE_ID = prev;
    }
  });

  test('POST /meter/subscribe — price set but no live main sub → 402 subscription_required', async () => {
    process.env.STRIPE_METER_PRICE_ID = 'price_test_meter';
    const locked = await createDriver({
      meter_access: false,
      subscription_status: 'canceled',
      stripe_subscription_id: null,
    });
    try {
      const res = await request(app).post('/api/driver/meter/subscribe')
        .set('Cookie', driverCookie(locked.id));
      expect(res.status).toBe(402);
      expect(res.body.error).toBe('subscription_required');
    } finally {
      delete process.env.STRIPE_METER_PRICE_ID;
    }
  });

  test('POST /meter/cancel — clears meter_access (idempotent, no sub)', async () => {
    const d = await createDriver({ meter_access: true, stripe_subscription_id: null });
    const res = await request(app).post('/api/driver/meter/cancel').set('Cookie', driverCookie(d.id));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, meter_access: false });
    const row = await db('drivers').where({ id: d.id }).first();
    expect(row.meter_access).toBe(false);
  });
});

describe('driver meter — create + idempotency', () => {
  test('POST creates a trip (201, serialized numbers, scoped to driver)', async () => {
    const res = await request(app).post('/api/driver/meter/trips')
      .set('Cookie', dCookie).send(validBody());
    expect(res.status).toBe(201);
    expect(res.body.id).toBeGreaterThan(0);
    expect(res.body.driver_id).toBe(driver.id);
    expect(typeof res.body.fare_total).toBe('number');
    expect(res.body.fare_total).toBeCloseTo(25.49, 2);
    expect(typeof res.body.billed_miles).toBe('number');
  });

  test('POST with same client_trip_id is idempotent (200, no duplicate)', async () => {
    const first  = await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(validBody());
    const second = await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(validBody({ fare_total: 999 }));
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.fare_total).toBeCloseTo(25.49, 2); // original kept, not overwritten

    const list = await request(app).get('/api/driver/meter/trips').set('Cookie', dCookie);
    expect(list.body.total).toBe(1);
  });

  test('same client_trip_id for a DIFFERENT driver is a separate trip', async () => {
    const d2 = await createDriver();
    await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(validBody());
    const r2 = await request(app).post('/api/driver/meter/trips').set('Cookie', driverCookie(d2.id)).send(validBody());
    expect(r2.status).toBe(201);
    const c1 = await db('meter_trips').where({ driver_id: driver.id }).count('* as c').first();
    const c2 = await db('meter_trips').where({ driver_id: d2.id }).count('* as c').first();
    expect(Number(c1.c)).toBe(1);
    expect(Number(c2.c)).toBe(1);
  });
});

describe('driver meter — validation', () => {
  test('missing client_trip_id → 400', async () => {
    const { client_trip_id, ...body } = validBody();
    const res = await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(body);
    expect(res.status).toBe(400);
  });
  test('non-ISO ended_at → 400', async () => {
    const res = await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(validBody({ ended_at: 'not-a-date' }));
    expect(res.status).toBe(400);
  });
  test('out-of-range start_lat → 400', async () => {
    const res = await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(validBody({ start_lat: 200 }));
    expect(res.status).toBe(400);
  });
});

describe('driver meter — list, pagination, filters', () => {
  test('list returns {trips,total,limit,offset}; default limit 20; newest first', async () => {
    // 3 trips with increasing ended_at
    await seedTrip(driver.id, { ended_at: new Date('2026-06-01T20:00:00Z') });
    await seedTrip(driver.id, { ended_at: new Date('2026-06-10T20:00:00Z') });
    await seedTrip(driver.id, { ended_at: new Date('2026-06-20T20:00:00Z') });
    const res = await request(app).get('/api/driver/meter/trips').set('Cookie', dCookie);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(3);
    expect(res.body.limit).toBe(20);
    expect(res.body.trips).toHaveLength(3);
    const dates = res.body.trips.map(t => new Date(t.ended_at).getTime());
    expect(dates).toEqual([...dates].sort((a, b) => b - a)); // desc
  });

  test('pagination: limit + offset slice the set', async () => {
    for (let i = 0; i < 25; i++) {
      await seedTrip(driver.id, { ended_at: new Date(2026, 5, 1 + i, 20, 0, 0) });
    }
    const p1 = await request(app).get('/api/driver/meter/trips?limit=10&offset=0').set('Cookie', dCookie);
    const p3 = await request(app).get('/api/driver/meter/trips?limit=10&offset=20').set('Cookie', dCookie);
    expect(p1.body.total).toBe(25);
    expect(p1.body.trips).toHaveLength(10);
    expect(p3.body.trips).toHaveLength(5);
  });

  test('year filter (Pacific)', async () => {
    await seedTrip(driver.id, { ended_at: new Date('2025-03-10T20:00:00Z') });
    await seedTrip(driver.id, { ended_at: new Date('2026-03-10T20:00:00Z') });
    const res = await request(app).get('/api/driver/meter/trips?year=2025').set('Cookie', dCookie);
    expect(res.body.total).toBe(1);
    expect(new Date(res.body.trips[0].ended_at).getUTCFullYear()).toBe(2025);
  });

  test('month filter (Pacific)', async () => {
    await seedTrip(driver.id, { ended_at: new Date('2026-03-10T20:00:00Z') });
    await seedTrip(driver.id, { ended_at: new Date('2026-07-10T20:00:00Z') });
    const res = await request(app).get('/api/driver/meter/trips?month=7').set('Cookie', dCookie);
    expect(res.body.total).toBe(1);
  });

  test('q matches start/end address (ILIKE)', async () => {
    await seedTrip(driver.id, { start_address: 'SAN Airport Terminal 2', end_address: 'Hillcrest' });
    await seedTrip(driver.id, { start_address: 'Balboa Park', end_address: 'Little Italy' });
    const res = await request(app).get('/api/driver/meter/trips?q=airport').set('Cookie', dCookie);
    expect(res.body.total).toBe(1);
    expect(res.body.trips[0].start_address).toMatch(/Airport/i);
  });

  test('driver isolation: a driver never sees another driver’s trips', async () => {
    const d2 = await createDriver();
    await seedTrip(d2.id);
    const res = await request(app).get('/api/driver/meter/trips').set('Cookie', dCookie);
    expect(res.body.total).toBe(0);
  });

  test('years returns distinct years, newest first', async () => {
    await seedTrip(driver.id, { ended_at: new Date('2024-05-10T20:00:00Z') });
    await seedTrip(driver.id, { ended_at: new Date('2026-05-10T20:00:00Z') });
    await seedTrip(driver.id, { ended_at: new Date('2026-08-10T20:00:00Z') });
    const res = await request(app).get('/api/driver/meter/trips/years').set('Cookie', dCookie);
    expect(res.body.years).toEqual([2026, 2024]);
  });
});

// ───────────────────────── ADMIN ─────────────────────────
describe('admin meter — auth + role gate', () => {
  test('no cookie → 401', async () => {
    const res = await request(app).get('/api/admin/meter/trips');
    expect(res.status).toBe(401);
  });
  test('driver cookie → 403', async () => {
    const res = await request(app).get('/api/admin/meter/trips').set('Cookie', dCookie);
    expect(res.status).toBe(403);
  });
  test('insurance role → 403 on both meter endpoints', async () => {
    const admin = await createAdmin();
    await db('admin_users').where({ id: admin.id }).update({ role: 'insurance' });
    const c = adminCookie(admin.id);
    expect((await request(app).get('/api/admin/meter/trips').set('Cookie', c)).status).toBe(403);
    expect((await request(app).get('/api/admin/meter/trips/years').set('Cookie', c)).status).toBe(403);
  });
});

describe('admin meter — all-drivers view, summary, filters', () => {
  let admin, aCookie, d2;
  beforeEach(async () => {
    admin   = await createAdmin();                 // defaults to super_admin
    aCookie = adminCookie(admin.id);
    d2      = await createDriver({ name: 'Ahmed Khan', vehicle_number: 'CAB747' });
  });

  test('returns every driver’s trips with driver_name + vehicle_number', async () => {
    await seedTrip(driver.id);
    await seedTrip(d2.id);
    const res = await request(app).get('/api/admin/meter/trips').set('Cookie', aCookie);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(2);
    expect(res.body.limit).toBe(25); // admin default page size
    for (const t of res.body.trips) {
      expect(typeof t.driver_name).toBe('string');
      expect(typeof t.vehicle_number).toBe('string');
      expect(typeof t.fare_total).toBe('number');
    }
  });

  test('summary aggregates the whole filtered set (not just the page)', async () => {
    await seedTrip(driver.id, { fare_total: 10, total_miles: 2, billed_miles: 1.5, waiting_seconds: 60 });
    await seedTrip(d2.id,     { fare_total: 30, total_miles: 8, billed_miles: 7.0, waiting_seconds: 240 });
    const res = await request(app).get('/api/admin/meter/trips?limit=1').set('Cookie', aCookie);
    expect(res.body.trips).toHaveLength(1);         // page limited
    expect(res.body.total).toBe(2);
    expect(res.body.summary.trips).toBe(2);         // summary covers both
    expect(res.body.summary.revenue).toBeCloseTo(40, 2);
    expect(res.body.summary.total_miles).toBeCloseTo(10, 2);
    expect(res.body.summary.billed_miles).toBeCloseTo(8.5, 2);
    expect(res.body.summary.waiting_seconds).toBe(300);
  });

  test('q matches driver name', async () => {
    await seedTrip(driver.id); // name 'Test Driver'
    await seedTrip(d2.id);     // name 'Ahmed Khan'
    const res = await request(app).get('/api/admin/meter/trips?q=ahmed').set('Cookie', aCookie);
    expect(res.body.total).toBe(1);
    expect(res.body.trips[0].driver_name).toBe('Ahmed Khan');
  });

  test('q matches vehicle number (cab filter)', async () => {
    await seedTrip(driver.id);
    await seedTrip(d2.id);
    const res = await request(app).get('/api/admin/meter/trips?q=CAB747').set('Cookie', aCookie);
    expect(res.body.total).toBe(1);
    expect(res.body.trips[0].vehicle_number).toBe('CAB747');
  });

  test('q matches address', async () => {
    await seedTrip(driver.id, { start_address: 'Petco Park', end_address: 'Seaport Village' });
    await seedTrip(d2.id,     { start_address: 'UTC Mall',   end_address: 'North Park' });
    const res = await request(app).get('/api/admin/meter/trips?q=seaport').set('Cookie', aCookie);
    expect(res.body.total).toBe(1);
  });

  test('year + month filters', async () => {
    await seedTrip(driver.id, { ended_at: new Date('2025-02-10T20:00:00Z') });
    await seedTrip(d2.id,     { ended_at: new Date('2026-02-10T20:00:00Z') });
    await seedTrip(d2.id,     { ended_at: new Date('2026-09-10T20:00:00Z') });
    const byYear  = await request(app).get('/api/admin/meter/trips?year=2026').set('Cookie', aCookie);
    const byMonth = await request(app).get('/api/admin/meter/trips?year=2026&month=9').set('Cookie', aCookie);
    expect(byYear.body.total).toBe(2);
    expect(byMonth.body.total).toBe(1);
  });

  test('pagination across drivers', async () => {
    for (let i = 0; i < 30; i++) {
      await seedTrip(i % 2 ? driver.id : d2.id, { ended_at: new Date(2026, 4, 1 + i, 20) });
    }
    const p1 = await request(app).get('/api/admin/meter/trips?limit=25&offset=0').set('Cookie', aCookie);
    const p2 = await request(app).get('/api/admin/meter/trips?limit=25&offset=25').set('Cookie', aCookie);
    expect(p1.body.total).toBe(30);
    expect(p1.body.trips).toHaveLength(25);
    expect(p2.body.trips).toHaveLength(5);
  });

  test('years spans all drivers', async () => {
    await seedTrip(driver.id, { ended_at: new Date('2024-01-10T20:00:00Z') });
    await seedTrip(d2.id,     { ended_at: new Date('2026-01-10T20:00:00Z') });
    const res = await request(app).get('/api/admin/meter/trips/years').set('Cookie', aCookie);
    expect(res.body.years).toEqual([2026, 2024]);
  });
});
