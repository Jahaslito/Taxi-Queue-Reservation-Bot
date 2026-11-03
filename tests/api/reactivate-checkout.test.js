/**
 * Integration tests — POST /api/auth/driver/reactivate-checkout
 *
 * Regression cover for the "declined card → add new card → still paywalled"
 * lockout. A driver whose subscription aged past_due → canceled/unpaid via
 * Stripe's dunning kept the customer/subscription ids on their row, so the old
 * code always routed them to a setup-mode Checkout that had no payable invoice:
 * the card saved but nothing charged and nothing reactivated them.
 *
 * The flow must now route by LIVE Stripe status, resolved on demand:
 *   • already live (active/trialing) → let them straight in (no new session)
 *   • live & past_due                → setup-mode Checkout (settle open invoice)
 *   • canceled / unpaid / none       → fresh subscription Checkout, charged now
 *
 * Run independently: npx jest tests/api/reactivate-checkout.test.js
 */

// botService must be mocked before any require (Jest hoists this) — mounting the
// driver routes pulls it in, and we never want a real headless browser here.
jest.mock('../../src/services/botService', () => ({
  addToQueue:        jest.fn().mockResolvedValue({ success: true }),
  verifyCredentials: jest.fn().mockResolvedValue({ verified: true, durationMs: 50 }),
}));

// Mock the Stripe service wholesale so no real Stripe API calls fire. We stub
// only what reactivateCheckout + syncSubscriptionFromStripe touch; the chooser
// is kept trivial (one sub in, that sub out).
jest.mock('../../src/services/stripeService', () => ({
  listSubscriptions:        jest.fn(),
  pickRelevantSubscription: jest.fn((subs = []) => subs[0] || null),
  createSetupSession:       jest.fn().mockResolvedValue({ url: 'https://stripe.test/setup' }),
  createCheckoutSession:    jest.fn().mockResolvedValue({ url: 'https://stripe.test/checkout' }),
  createCustomer:           jest.fn().mockResolvedValue({ id: 'cus_new_test' }),
}));

const request    = require('supertest');
const createApp  = require('../helpers/createApp');
const { db, migrateUp, truncateAll }   = require('../helpers/db');
const { createDriver, driverCookie }   = require('../helpers/fixtures');
const stripeService = require('../../src/services/stripeService');

const app = createApp();

const PATH = '/api/auth/driver/reactivate-checkout';

// Build a Stripe subscription object as listSubscriptions would return it.
const sub = (status, id = 'sub_test') => ({ id, status, created: 1, trial_end: null, cancel_at_period_end: false, cancel_at: null });

beforeAll(async () => {
  await migrateUp();
});

beforeEach(() => {
  jest.clearAllMocks();
  stripeService.pickRelevantSubscription.mockImplementation((subs = []) => subs[0] || null);
});

afterEach(async () => {
  await truncateAll();
});

describe('POST /api/auth/driver/reactivate-checkout — routing by live Stripe status', () => {
  test('live active subscription → already_subscribed, no new Checkout session', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_active',
      stripe_subscription_id: 'sub_active',
      subscription_status:    'past_due', // stale row; Stripe is the truth
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('active', 'sub_active')]);

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ already_subscribed: true, subscription_status: 'active' });
    expect(stripeService.createSetupSession).not.toHaveBeenCalled();
    expect(stripeService.createCheckoutSession).not.toHaveBeenCalled();

    // Row synced back to the live status.
    const row = await db('drivers').where({ id: driver.id }).first();
    expect(row.subscription_status).toBe('active');
  });

  test('live past_due subscription → setup-mode Checkout (settle in place)', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_pastdue',
      stripe_subscription_id: 'sub_pastdue',
      subscription_status:    'past_due',
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('past_due', 'sub_pastdue')]);

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://stripe.test/setup');
    expect(stripeService.createSetupSession).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_pastdue', driverId: driver.id }),
    );
    expect(stripeService.createCheckoutSession).not.toHaveBeenCalled();
  });

  test('canceled subscription → fresh Checkout charged now (skipTrial), NOT setup-mode', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_canceled',
      stripe_subscription_id: 'sub_canceled', // still on the row after dunning
      subscription_status:    'canceled',
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('canceled', 'sub_canceled')]);

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://stripe.test/checkout');
    // The whole bug: a canceled driver must NOT be sent to the dead-end setup flow.
    expect(stripeService.createSetupSession).not.toHaveBeenCalled();
    expect(stripeService.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_canceled', driverId: driver.id, skipTrial: true }),
    );
  });

  test('unpaid subscription → fresh Checkout charged now (skipTrial)', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_unpaid',
      stripe_subscription_id: 'sub_unpaid',
      subscription_status:    'unpaid',
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('unpaid', 'sub_unpaid')]);

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://stripe.test/checkout');
    expect(stripeService.createSetupSession).not.toHaveBeenCalled();
    expect(stripeService.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ skipTrial: true }),
    );
  });

  test('no Stripe customer at all → creates customer, then fresh Checkout', async () => {
    const driver = await createDriver({
      stripe_customer_id:     null,
      stripe_subscription_id: null,
      subscription_status:    'canceled',
    });

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body.url).toBe('https://stripe.test/checkout');
    expect(stripeService.listSubscriptions).not.toHaveBeenCalled(); // no customer to query
    expect(stripeService.createCustomer).toHaveBeenCalled();
    expect(stripeService.createCheckoutSession).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_new_test', skipTrial: true }),
    );

    const row = await db('drivers').where({ id: driver.id }).first();
    expect(row.stripe_customer_id).toBe('cus_new_test');
  });

  test('unverified email → 403, no Stripe calls', async () => {
    const driver = await createDriver({
      email_verified_at:  null,
      stripe_customer_id: 'cus_x',
    });

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(403);
    expect(stripeService.listSubscriptions).not.toHaveBeenCalled();
    expect(stripeService.createSetupSession).not.toHaveBeenCalled();
    expect(stripeService.createCheckoutSession).not.toHaveBeenCalled();
  });
});
