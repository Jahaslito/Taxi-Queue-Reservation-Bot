/**
 * Login Activity — capture (driver + admin login → login_events) and the admin
 * list endpoint (GET /api/admin/login-events).
 *
 * Rows are written after the response is sent (res 'finish'), so every test
 * awaits flushLoginAudit() before reading the table.
 */
const request   = require('supertest');
const createApp = require('../helpers/createApp');
const { db, migrateUp, truncateAll } = require('../helpers/db');
const { createAdmin, createDriver, adminCookie, DEFAULT_DRIVER_PASSWORD, DEFAULT_ADMIN_PASSWORD } = require('../helpers/fixtures');
const LoginEvent = require('../../src/models/LoginEvent');
const { flushLoginAudit, _resetLoginAuditState, clientIp, geoFromHeaders } = require('../../src/middleware/loginAudit');

const app = createApp();

async function events() {
  await flushLoginAudit();
  return db('login_events').orderBy('id', 'asc');
}

async function lastEvent() {
  const rows = await events();
  return rows[rows.length - 1];
}

beforeAll(async () => {
  await migrateUp();
});

beforeEach(async () => {
  await flushLoginAudit();
  await db('login_events').truncate();
  _resetLoginAuditState();
});

afterEach(async () => {
  jest.restoreAllMocks();
  await flushLoginAudit();
  await truncateAll();
});

// ─── Capture: driver login ───────────────────────────────────────────────────

describe('driver login capture', () => {
  test('successful login writes a success row with account, identifier, IP, device and location', async () => {
    const driver = await createDriver({ email: 'ok.driver@test.com' });

    const res = await request(app)
      .post('/api/auth/driver/login')
      .set('User-Agent', 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) Safari/604.1')
      .set('CF-Connecting-IP', '203.0.113.7')
      .set('CF-IPCountry', 'US')
      .set('cf-region', 'California')
      .set('cf-ipcity', 'San Diego')
      .set('cf-iplatitude', '32.71570')
      .set('cf-iplongitude', '-117.16110')
      .send({ email: 'OK.Driver@test.com', appPassword: DEFAULT_DRIVER_PASSWORD });

    expect(res.status).toBe(200);

    const rows = await events();
    expect(rows).toHaveLength(1);
    const e = rows[0];
    expect(e.account_type).toBe('driver');
    expect(e.account_id).toBe(driver.id);
    expect(e.identifier).toBe('ok.driver@test.com');
    expect(e.success).toBe(true);
    expect(e.failure_reason).toBeNull();
    expect(e.ip).toBe('203.0.113.7');
    expect(e.user_agent).toMatch(/iPhone OS 17_4/);
    expect(e.country).toBe('US');
    expect(e.region).toBe('California');
    expect(e.city).toBe('San Diego');
    expect(Number(e.lat)).toBeCloseTo(32.7157, 4);
    expect(Number(e.lng)).toBeCloseTo(-117.1611, 4);
    expect(e.created_at).toBeInstanceOf(Date);
  });

  test('wrong password writes a failed bad_password row tied to the account', async () => {
    const driver = await createDriver();

    const res = await request(app)
      .post('/api/auth/driver/login')
      .send({ vehicleNumber: driver.vehicle_number, appPassword: 'not-the-password' });

    expect(res.status).toBe(401);
    const e = await lastEvent();
    expect(e).toMatchObject({
      account_type:   'driver',
      account_id:     driver.id,
      identifier:     driver.vehicle_number,
      success:        false,
      failure_reason: 'bad_password',
    });
  });

  test('unknown account is logged with a null account_id', async () => {
    const res = await request(app)
      .post('/api/auth/driver/login')
      .send({ email: 'nobody@test.com', appPassword: 'whatever' });

    expect(res.status).toBe(401);
    const e = await lastEvent();
    expect(e).toMatchObject({
      account_type:   'driver',
      account_id:     null,
      identifier:     'nobody@test.com',
      success:        false,
      failure_reason: 'unknown_account',
    });
  });

  test('inactive account (403) is logged as inactive', async () => {
    const driver = await createDriver({ is_active: false });

    const res = await request(app)
      .post('/api/auth/driver/login')
      .send({ email: driver.email, appPassword: DEFAULT_DRIVER_PASSWORD });

    expect(res.status).toBe(403);
    const e = await lastEvent();
    expect(e).toMatchObject({ account_id: driver.id, success: false, failure_reason: 'inactive' });
  });

  test('a request rejected by the validator is logged as invalid_request', async () => {
    const res = await request(app)
      .post('/api/auth/driver/login')
      .send({ email: 'someone@test.com' }); // no password

    expect(res.status).toBe(400);
    const e = await lastEvent();
    expect(e).toMatchObject({
      account_type: 'driver', account_id: null, identifier: 'someone@test.com',
      success: false, failure_reason: 'invalid_request',
    });
  });

  test('the password is never stored', async () => {
    await request(app)
      .post('/api/auth/driver/login')
      .send({ email: 'nobody@test.com', appPassword: 'S3cret-Do-Not-Store' });

    const rows = await events();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('S3cret-Do-Not-Store');
  });
});

// ─── Capture: admin login ────────────────────────────────────────────────────

describe('admin login capture', () => {
  test('successful admin login is logged', async () => {
    const admin = await createAdmin();

    const res = await request(app)
      .post('/api/auth/admin/login')
      .send({ username: admin.username, password: DEFAULT_ADMIN_PASSWORD });

    expect(res.status).toBe(200);
    const e = await lastEvent();
    expect(e).toMatchObject({
      account_type: 'admin', account_id: admin.id, identifier: admin.username,
      success: true, failure_reason: null,
    });
  });

  test('wrong admin password and unknown admin are both logged', async () => {
    const admin = await createAdmin();

    await request(app).post('/api/auth/admin/login').send({ username: admin.username, password: 'nope' });
    await request(app).post('/api/auth/admin/login').send({ username: 'ghost', password: 'nope' });

    const rows = await events();
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ account_type: 'admin', account_id: admin.id, success: false, failure_reason: 'bad_password' });
    expect(rows[1]).toMatchObject({ account_type: 'admin', account_id: null, identifier: 'ghost', success: false, failure_reason: 'unknown_account' });
  });
});

// ─── Capture is best-effort ──────────────────────────────────────────────────

describe('logging never breaks login', () => {
  test('a rejected DB write leaves the login response untouched', async () => {
    const driver = await createDriver();
    jest.spyOn(LoginEvent, 'record').mockRejectedValue(new Error('db down'));
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/auth/driver/login')
      .send({ email: driver.email, appPassword: DEFAULT_DRIVER_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.driver.id).toBe(driver.id);
    expect(res.headers['set-cookie'].join(';')).toMatch(/token=/);
    await flushLoginAudit();
    expect(LoginEvent.record).toHaveBeenCalledTimes(1);
  });

  test('a synchronously throwing logger leaves the login response untouched', async () => {
    const admin = await createAdmin();
    jest.spyOn(LoginEvent, 'record').mockImplementation(() => { throw new Error('boom'); });
    jest.spyOn(console, 'warn').mockImplementation(() => {});

    const res = await request(app)
      .post('/api/auth/admin/login')
      .send({ username: admin.username, password: DEFAULT_ADMIN_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.admin.id).toBe(admin.id);
  });

  test('the real model swallows insert errors (returns false, never throws)', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(LoginEvent.record({ accountType: 'not-a-type', success: false })).resolves.toBe(false);
  });
});

// ─── Rate-limited attempts ───────────────────────────────────────────────────

describe('rate-limited attempts', () => {
  beforeAll(() => { process.env.SKIP_RATE_LIMIT = 'false'; });
  afterAll(() => { delete process.env.SKIP_RATE_LIMIT; });

  test('a 429 from loginLimiter is logged as rate_limited, at most once per IP per minute', async () => {
    const statuses = [];
    for (let i = 0; i < 12; i++) {
      const res = await request(app)
        .post('/api/auth/driver/login')
        .set('CF-Connecting-IP', '198.51.100.20')
        .send({ email: 'target@test.com', appPassword: 'guess' });
      statuses.push(res.status);
    }
    expect(statuses.filter((s) => s === 429).length).toBeGreaterThanOrEqual(2);

    const rows = await events();
    const limited = rows.filter((r) => r.failure_reason === 'rate_limited');
    expect(limited).toHaveLength(1);
    expect(limited[0]).toMatchObject({
      account_type: 'driver', identifier: 'target@test.com', ip: '198.51.100.20', success: false,
    });
    // The attempts the limiter let through are all still recorded.
    expect(rows.filter((r) => r.failure_reason === 'unknown_account').length)
      .toBe(statuses.filter((s) => s === 401).length);
  });
});

// ─── IP + location helpers ───────────────────────────────────────────────────

describe('client IP and Cloudflare location parsing', () => {
  const fakeReq = (headers, ip = '::ffff:10.0.0.5') => ({ headers, ip, socket: {} });

  test('CF-Connecting-IP wins; otherwise req.ip with IPv4-mapped prefix stripped', () => {
    expect(clientIp(fakeReq({ 'cf-connecting-ip': '2001:db8::1' }))).toBe('2001:db8::1');
    expect(clientIp(fakeReq({}))).toBe('10.0.0.5');
    expect(clientIp(fakeReq({ 'cf-connecting-ip': 'not-an-ip' }))).toBe('10.0.0.5');
  });

  test('unknown country XX is dropped, bad coordinates ignored, UTF-8 city decoded', () => {
    const latin1 = Buffer.from('São Paulo', 'utf8').toString('latin1'); // how Node sees the raw header
    const geo = geoFromHeaders(fakeReq({
      'cf-ipcountry': 'XX', 'cf-ipcity': latin1, 'cf-iplatitude': '999', 'cf-iplongitude': 'abc',
    }));
    expect(geo).toEqual({ country: null, region: null, city: 'São Paulo', lat: null, lng: null });
    expect(geoFromHeaders(fakeReq({ 'cf-ipcountry': 't1' })).country).toBe('T1');
  });
});

// ─── Admin list endpoint ─────────────────────────────────────────────────────

describe('GET /api/admin/login-events', () => {
  let admin;

  // Seed a small, known set of rows directly (bypasses capture).
  async function seed() {
    const driver = await createDriver({ name: 'Maria Lopez', email: 'maria@test.com' });
    admin = await createAdmin({ username: 'boss' });
    const rows = [
      { created_at: '2026-12-01T18:00:00Z', account_type: 'driver', account_id: driver.id, identifier: 'maria@test.com', success: true,  ip: '203.0.113.1', country: 'US', region: 'California', city: 'San Diego' },
      { created_at: '2026-12-02T18:00:00Z', account_type: 'driver', account_id: driver.id, identifier: 'maria@test.com', success: false, failure_reason: 'bad_password', ip: '203.0.113.1', country: 'US', city: 'San Diego' },
      { created_at: '2026-12-03T18:00:00Z', account_type: 'driver', account_id: null, identifier: 'intruder@evil.test', success: false, failure_reason: 'unknown_account', ip: '198.51.100.9', country: 'RU', city: 'Moscow' },
      { created_at: '2026-12-04T18:00:00Z', account_type: 'admin', account_id: admin.id, identifier: 'boss', success: true, ip: '192.0.2.44', country: 'US', city: 'La Mesa' },
      { created_at: '2026-12-05T18:00:00Z', account_type: 'admin', account_id: null, identifier: 'root', success: false, failure_reason: 'unknown_account', ip: '198.51.100.9', country: 'RU', city: 'Moscow' },
    ];
    await db('login_events').insert(rows);
    return { driver };
  }

  const get = (qs = '') => request(app).get(`/api/admin/login-events${qs}`).set('Cookie', adminCookie(admin.id));

  test('requires an admin token', async () => {
    const res = await request(app).get('/api/admin/login-events');
    expect(res.status).toBe(401);
  });

  test('insurance role gets 403 (list + countries)', async () => {
    const insurer = await createAdmin();
    await db('admin_users').where({ id: insurer.id }).update({ role: 'insurance' });

    const list = await request(app).get('/api/admin/login-events').set('Cookie', adminCookie(insurer.id));
    const ctry = await request(app).get('/api/admin/login-events/countries').set('Cookie', adminCookie(insurer.id));
    expect(list.status).toBe(403);
    expect(ctry.status).toBe(403);
  });

  test('lists newest first with joined account names and a summary', async () => {
    await seed();
    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body.total).toBe(5);
    expect(res.body.events.map((e) => e.identifier)).toEqual([
      'root', 'boss', 'intruder@evil.test', 'maria@test.com', 'maria@test.com',
    ]);
    expect(res.body.events[1].admin_username).toBe('boss');
    expect(res.body.events[3].driver_name).toBe('Maria Lopez');
    expect(res.body.events[2].driver_name).toBeNull();
    expect(res.body.summary).toEqual({ total: 5, succeeded: 2, failed: 3, unique_ips: 3 });
  });

  test('free-text search covers identifier, account name/email, IP, city and country', async () => {
    await seed();
    const ids = async (q) => (await get(`?q=${encodeURIComponent(q)}`)).body.events.map((e) => e.identifier);

    expect(await ids('intruder')).toEqual(['intruder@evil.test']);       // identifier
    expect(await ids('Maria Lopez')).toHaveLength(2);                     // driver name
    expect(await ids('BOSS')).toEqual(['boss']);                          // admin username (case-insensitive)
    expect(await ids('198.51.100')).toEqual(['root', 'intruder@evil.test']); // IP
    expect(await ids('moscow')).toHaveLength(2);                          // city
    expect(await ids('RU')).toHaveLength(2);                              // country
    expect(await ids('100%')).toEqual([]);                                // LIKE wildcards are literal
  });

  test('filters: result, account type, reason, country, date range', async () => {
    await seed();
    const ids = async (qs) => (await get(qs)).body.events.map((e) => e.identifier);

    expect(await ids('?result=success')).toEqual(['boss', 'maria@test.com']);
    expect(await ids('?result=failed&type=admin')).toEqual(['root']);
    expect(await ids('?reason=bad_password')).toEqual(['maria@test.com']);
    expect(await ids('?country=ru&type=driver')).toEqual(['intruder@evil.test']);
    // Pacific calendar days, inclusive: 12-02 10:00 PT … 12-03 10:00 PT
    expect(await ids('?from=2026-12-02&to=2026-12-03')).toEqual(['intruder@evil.test', 'maria@test.com']);
  });

  test('paginates with limit/offset and keeps the full-filter total', async () => {
    await seed();
    const p1 = await get('?limit=2&offset=0');
    const p3 = await get('?limit=2&offset=4');

    expect(p1.body.events).toHaveLength(2);
    expect(p1.body.total).toBe(5);
    expect(p3.body.events).toHaveLength(1);
    expect(p3.body.events[0].identifier).toBe('maria@test.com');
    expect(p3.body.events[0].success).toBe(true);
  });

  test('rejects invalid filter values with 400', async () => {
    await seed();
    expect((await get('?result=maybe')).status).toBe(400);
    expect((await get('?reason=hacked')).status).toBe(400);
    expect((await get('?from=12/01/2026')).status).toBe(400);
    expect((await get('?limit=1000')).status).toBe(400);
  });

  test('countries endpoint lists seen countries, most attempts first', async () => {
    await seed();
    const res = await request(app).get('/api/admin/login-events/countries').set('Cookie', adminCookie(admin.id));
    expect(res.status).toBe(200);
    expect(res.body.countries).toEqual([
      { country: 'US', attempts: 3 },
      { country: 'RU', attempts: 2 },
    ]);
  });
});
