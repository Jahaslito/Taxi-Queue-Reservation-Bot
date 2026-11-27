'use strict';

/**
 * Unit tests for stripeService.settleOpenBalanceNow — the webhook-independent
 * recovery path behind the paywall. It must:
 *   • pay the open invoice with the newest card and set it as the new default,
 *     reactivating the driver WITHOUT any webhook,
 *   • skip when the only card is the same one that already declined (so a paywall
 *     refresh loop doesn't re-hammer a dead card),
 *   • report a decline reason when the new card also fails,
 *   • no-op cleanly when there's nothing to settle or no card on file.
 *
 * The Stripe SDK is mocked wholesale so no real API calls fire.
 */

const mockStripe = {
  invoices:       { list: jest.fn(), pay: jest.fn() },
  paymentMethods: { list: jest.fn() },
  customers:      { retrieve: jest.fn(), update: jest.fn().mockResolvedValue({}) },
  subscriptions:  { update: jest.fn().mockResolvedValue({}), retrieve: jest.fn() },
};

jest.mock('stripe', () => jest.fn(() => mockStripe));

process.env.STRIPE_SECRET_KEY = 'sk_test_dummy';
const { settleOpenBalanceNow } = require('../../src/services/stripeService');

const openInvoice = (id, finalizedAt = 1000) => ({
  id, status: 'open', created: finalizedAt,
  status_transitions: { finalized_at: finalizedAt },
});
const card = (id, created) => ({ id, created, type: 'card' });

beforeEach(() => {
  jest.clearAllMocks();
  mockStripe.customers.update.mockResolvedValue({});
  mockStripe.subscriptions.update.mockResolvedValue({});
});

describe('settleOpenBalanceNow', () => {
  test('no open invoice → no-op (nothing to charge)', async () => {
    mockStripe.invoices.list.mockResolvedValue({ data: [] });

    const r = await settleOpenBalanceNow({ customerId: 'cus_1', subscriptionId: 'sub_1' });

    expect(r.settled).toBe(false);
    expect(r.skipped).toBe('no_open_invoice');
    expect(mockStripe.invoices.pay).not.toHaveBeenCalled();
  });

  test('open invoice but no card on file → skipped: no_card', async () => {
    mockStripe.invoices.list.mockResolvedValue({ data: [openInvoice('in_1')] });
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [] });

    const r = await settleOpenBalanceNow({ customerId: 'cus_1', subscriptionId: 'sub_1' });

    expect(r.settled).toBe(false);
    expect(r.skipped).toBe('no_card');
    expect(mockStripe.invoices.pay).not.toHaveBeenCalled();
  });

  test('newest card is the same already-declined default → skipped, NOT re-charged', async () => {
    // Card attached BEFORE the invoice finalized, and it is the current default →
    // this is the card that already failed. Must not re-attempt.
    mockStripe.invoices.list.mockResolvedValue({ data: [openInvoice('in_1', 2000)] });
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [card('pm_old', 1000)] });
    mockStripe.customers.retrieve.mockResolvedValue({
      invoice_settings: { default_payment_method: 'pm_old' },
    });

    const r = await settleOpenBalanceNow({ customerId: 'cus_1', subscriptionId: 'sub_1' });

    expect(r.skipped).toBe('card_already_tried');
    expect(r.settled).toBe(false);
    expect(mockStripe.invoices.pay).not.toHaveBeenCalled();
    expect(mockStripe.customers.update).not.toHaveBeenCalled();
  });

  test('a genuinely new card → set as default + pay invoice → settled, status active', async () => {
    mockStripe.invoices.list.mockResolvedValue({ data: [openInvoice('in_1', 2000)] });
    // Old declined default + a brand-new card attached after the invoice.
    mockStripe.paymentMethods.list.mockResolvedValue({
      data: [card('pm_old', 1000), card('pm_new', 3000)],
    });
    mockStripe.customers.retrieve.mockResolvedValue({
      invoice_settings: { default_payment_method: 'pm_old' },
    });
    mockStripe.invoices.pay.mockResolvedValue({ amount_paid: 1600 });
    mockStripe.subscriptions.retrieve.mockResolvedValue({ status: 'active' });

    const r = await settleOpenBalanceNow({ customerId: 'cus_1', subscriptionId: 'sub_1' });

    expect(r.settled).toBe(true);
    expect(r.paymentMethodId).toBe('pm_new');
    expect(r.newStatus).toBe('active');
    expect(r.amountPaid).toBe(1600);
    // New card promoted to default on BOTH customer and subscription.
    expect(mockStripe.customers.update).toHaveBeenCalledWith('cus_1', {
      invoice_settings: { default_payment_method: 'pm_new' },
    });
    expect(mockStripe.subscriptions.update).toHaveBeenCalledWith('sub_1', {
      default_payment_method: 'pm_new',
    });
    expect(mockStripe.invoices.pay).toHaveBeenCalledWith('in_1', { payment_method: 'pm_new' });
  });

  test('new card also declines → settled:false with a decline reason to surface', async () => {
    mockStripe.invoices.list.mockResolvedValue({ data: [openInvoice('in_1', 2000)] });
    mockStripe.paymentMethods.list.mockResolvedValue({ data: [card('pm_new', 3000)] });
    mockStripe.customers.retrieve.mockResolvedValue({ invoice_settings: {} });
    const declineErr = Object.assign(new Error('Your card was declined.'), { decline_code: 'card_declined' });
    mockStripe.invoices.pay.mockRejectedValue(declineErr);
    mockStripe.subscriptions.retrieve.mockResolvedValue({ status: 'past_due' });

    const r = await settleOpenBalanceNow({ customerId: 'cus_1', subscriptionId: 'sub_1' });

    expect(r.settled).toBe(false);
    expect(r.newStatus).toBe('past_due');
    expect(r.lastFailureReason).toContain('Your card was declined.');
  });
});
