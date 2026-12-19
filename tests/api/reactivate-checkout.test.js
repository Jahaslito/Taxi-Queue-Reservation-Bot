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
  // Webhook-independent settle attempted by syncSubscriptionFromStripe on
  // past_due. Default: no new card on file yet, so nothing settles and the
  // driver is routed to setup-mode Checkout to add one.
  settleOpenBalanceNow:     jest.fn().mockResolvedValue({ settled: false, newStatus: null, skipped: 'card_already_tried' }),
  // syncSubscriptionFromStripe derives meter_access AND queue_access from the live
  // subscription's line items. These tests don't exercise either add-on directly;
  // queue defaults to present (the historical single-plan subscription).
  subscriptionHasMeter:     jest.fn(() => false),
  subscriptionHasQueue:     jest.fn(() => true),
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
  stripeService.settleOpenBalanceNow.mockResolvedValue({ settled: false, newStatus: null, skipped: 'card_already_tried' });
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

  test('past_due with a newly-added card → settled synchronously → let straight in (no new session)', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_settle',
      stripe_subscription_id: 'sub_settle',
      subscription_status:    'past_due',
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('past_due', 'sub_settle')]);
    // The driver already added a working card; the synchronous settle pays the
    // open invoice and the subscription flips back to active — NO webhook needed.
    stripeService.settleOpenBalanceNow.mockResolvedValue({
      settled: true, paidCount: 1, attempted: 1, amountPaid: 1600, newStatus: 'active', skipped: null,
    });

    const res = await request(app).post(PATH).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ already_subscribed: true, subscription_status: 'active' });
    expect(stripeService.settleOpenBalanceNow).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_settle', subscriptionId: 'sub_settle' }),
    );
    // No new Checkout of any kind — the driver is reactivated in place.
    expect(stripeService.createSetupSession).not.toHaveBeenCalled();
    expect(stripeService.createCheckoutSession).not.toHaveBeenCalled();

    const row = await db('drivers').where({ id: driver.id }).first();
    expect(row.subscription_status).toBe('active');
    expect(row.is_active).toBe(true);
    expect(row.card_required_by).toBeNull();
    expect(row.last_payment_error).toBeNull();
  });
});

// The permanent fix, proven end-to-end at the endpoint the paywall actually
// calls on return / re-focus / manual refresh. A driver whose card update never
// got a webhook must still be charged + reactivated the moment they come back.
describe('POST /api/auth/driver/sync-subscription — webhook-independent settle', () => {
  const SYNC = '/api/auth/driver/sync-subscription';

  test('past_due + new card on file → settled synchronously → active, access restored', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_sync',
      stripe_subscription_id: 'sub_sync',
      subscription_status:    'past_due',
      is_active:              false,
      card_required_by:       new Date(),
      last_payment_error:     'Visa •••• 4242: Your card was declined.',
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('past_due', 'sub_sync')]);
    stripeService.settleOpenBalanceNow.mockResolvedValue({
      settled: true, paidCount: 1, attempted: 1, amountPaid: 1600, newStatus: 'active', skipped: null,
    });

    const res = await request(app).post(SYNC).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body.subscription_status).toBe('active');
    expect(stripeService.settleOpenBalanceNow).toHaveBeenCalledWith(
      expect.objectContaining({ customerId: 'cus_sync', subscriptionId: 'sub_sync' }),
    );

    const row = await db('drivers').where({ id: driver.id }).first();
    expect(row.subscription_status).toBe('active');
    expect(row.is_active).toBe(true);
    expect(row.card_required_by).toBeNull();
    expect(row.last_payment_error).toBeNull();
  });

  test('past_due + the new card also declines → stays past_due, decline reason recorded', async () => {
    const driver = await createDriver({
      stripe_customer_id:     'cus_decline',
      stripe_subscription_id: 'sub_decline',
      subscription_status:    'past_due',
      is_active:              false,
      card_required_by:       new Date(),
    });
    stripeService.listSubscriptions.mockResolvedValue([sub('past_due', 'sub_decline')]);
    stripeService.settleOpenBalanceNow.mockResolvedValue({
      settled: false, paidCount: 0, attempted: 1, amountPaid: 0, newStatus: 'past_due',
      lastFailureReason: 'Visa •••• 0002: Your card was declined.', skipped: null,
    });

    const res = await request(app).post(SYNC).set('Cookie', driverCookie(driver.id));

    expect(res.status).toBe(200);
    expect(res.body.subscription_status).toBe('past_due');

    const row = await db('drivers').where({ id: driver.id }).first();
    expect(row.subscription_status).toBe('past_due');
    expect(row.is_active).toBe(false);
    expect(row.last_payment_error).toBe('Visa •••• 0002: Your card was declined.');
  });
});
