/**
 * Integration tests — admin-managed Rates of fare + the flat airport rate.
 *
 * Rates now live in a single-row `meter_rates` table. Admins edit them; drivers
 * read them (read-only). Trips can also be billed on a flat airport rate, whose
 * amount + beyond-mileage charge are stored on the meter_trips row.
 *
 * Run independently: npx jest tests/api/meter-rates.test.js --runInBand
 */

const request   = require('supertest');
const createApp = require('../helpers/createApp');
const { db, migrateUp, truncateAll } = require('../helpers/db');
const { createDriver, createAdmin, driverCookie, adminCookie } = require('../helpers/fixtures');

const app = createApp();

let admin, aCookie, driver, dCookie;

beforeAll(async () => { await migrateUp(); });
beforeEach(async () => {
  admin   = await createAdmin();
  aCookie = adminCookie(admin.id);
  driver  = await createDriver();           // queue_access + meter_access by default
  dCookie = driverCookie(driver.id);
  // meter_rates is a single-row config table that truncateAll does NOT reset and
  // that persists across test runs — pin it back to the known defaults each time.
  await db('meter_rates')
    .insert({ id: 1, base_fare: 4, per_mile: 4.3, per_hour: 34, airport_fee: 2.98, flat_rate_amount: 28, flat_rate_miles: 5, updated_by: null })
    .onConflict('id').merge();
});
afterEach(async () => { await truncateAll(); });

// ─── GET rates ────────────────────────────────────────────────────────────────
describe('rates of fare — read', () => {
  test('GET /api/admin/meter/rates returns the seeded defaults', async () => {
    const res = await request(app).get('/api/admin/meter/rates').set('Cookie', aCookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      baseFare: 4,
      perMile: 4.3,
      perHour: 34,
      airportFee: 2.98,
      flatRateAmount: 28,
      flatRateMiles: 5,
    });
  });

  test('GET /api/driver/meter/rates returns the same config to a driver', async () => {
    const res = await request(app).get('/api/driver/meter/rates').set('Cookie', dCookie);
    expect(res.status).toBe(200);
    expect(res.body.flatRateAmount).toBe(28);
    expect(res.body.perMile).toBe(4.3);
  });

  test('both rate endpoints require auth', async () => {
    expect((await request(app).get('/api/admin/meter/rates')).status).toBe(401);
    expect((await request(app).get('/api/driver/meter/rates')).status).toBe(401);
  });
});

// ─── PUT rates ────────────────────────────────────────────────────────────────
describe('rates of fare — admin update', () => {
  test('PUT updates the shared config and the driver sees the new values', async () => {
    const put = await request(app).put('/api/admin/meter/rates')
      .set('Cookie', aCookie)
      .send({ perMile: 4.5, flatRateAmount: 30, flatRateMiles: 6 });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ perMile: 4.5, flatRateAmount: 30, flatRateMiles: 6 });
    // untouched fields keep their defaults
    expect(put.body.baseFare).toBe(4);

    const drv = await request(app).get('/api/driver/meter/rates').set('Cookie', dCookie);
    expect(drv.body.perMile).toBe(4.5);
    expect(drv.body.flatRateAmount).toBe(30);
    expect(drv.body.flatRateMiles).toBe(6);
  });

  test('records which admin made the change (updated_by)', async () => {
    await request(app).put('/api/admin/meter/rates').set('Cookie', aCookie).send({ perHour: 36 });
    const row = await db('meter_rates').where({ id: 1 }).first();
    expect(Number(row.per_hour)).toBe(36);
    expect(row.updated_by).toBe(admin.id);
  });

  test('rejects a non-numeric value with 400', async () => {
    const res = await request(app).put('/api/admin/meter/rates')
      .set('Cookie', aCookie).send({ perMile: 'abc' });
    expect(res.status).toBe(400);
  });

  test('rejects an out-of-range value with 400', async () => {
    const res = await request(app).put('/api/admin/meter/rates')
      .set('Cookie', aCookie).send({ flatRateMiles: 0 }); // below the 0.1 floor
    expect(res.status).toBe(400);
  });

  test('rejects an empty patch with 400', async () => {
    const res = await request(app).put('/api/admin/meter/rates').set('Cookie', aCookie).send({});
    expect(res.status).toBe(400);
  });

  test('a driver cannot update rates (PUT is admin-only)', async () => {
    const before = await db('meter_rates').where({ id: 1 }).first();
    const res = await request(app).put('/api/driver/meter/rates')
      .set('Cookie', dCookie).send({ perMile: 9 });
    expect([401, 403, 404]).toContain(res.status); // no such driver route
    const after = await db('meter_rates').where({ id: 1 }).first();
    expect(Number(after.per_mile)).toBe(Number(before.per_mile)); // unchanged
  });
});

// ─── flat-rate trip persistence ───────────────────────────────────────────────
describe('flat-rate fields on a synced trip', () => {
  const baseTrip = (over = {}) => ({
    client_trip_id: 'flat-' + Date.now(),
    started_at: new Date(Date.now() - 600000).toISOString(),
    ended_at:   new Date().toISOString(),
    duration_seconds: 600,
    total_miles: 7,
    billed_miles: 7,
    waiting_seconds: 0,
    base_fare: 4, per_mile: 4.3, per_hour: 34, airport_fee: 2.98,
    airport_applied: false,
    fare_flag: 4, fare_mileage: 30.1, fare_time: 0, fare_fees: 0, fare_total: 38.6,
    ...over,
  });

  test('stores flat_applied / flat_amount / flat_beyond on the trip', async () => {
    const trip = baseTrip({
      flat_applied: true, flat_amount: 28, flat_beyond: 10.6, fare_total: 38.6,
    });
    const res = await request(app).post('/api/driver/meter/trips')
      .set('Cookie', dCookie).send(trip);
    expect(res.status).toBe(201);

    const row = await db('meter_trips').where({ client_trip_id: trip.client_trip_id }).first();
    expect(row.flat_applied).toBe(true);
    expect(Number(row.flat_amount)).toBe(28);
    expect(Number(row.flat_beyond)).toBeCloseTo(10.6, 2);
  });

  test('a normal (non-flat) trip defaults flat fields off', async () => {
    const trip = baseTrip();
    await request(app).post('/api/driver/meter/trips').set('Cookie', dCookie).send(trip);
    const row = await db('meter_trips').where({ client_trip_id: trip.client_trip_id }).first();
    expect(row.flat_applied).toBe(false);
    expect(Number(row.flat_amount)).toBe(0);
    expect(Number(row.flat_beyond)).toBe(0);
  });
});
