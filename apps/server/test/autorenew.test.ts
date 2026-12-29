// Auto-renewing Premium through Razorpay and PayPal subscriptions. Both
// providers' APIs are stand-ins (fetch is replaced); no request leaves the
// machine. Postgres cases run when TEST_DATABASE_URL points at a disposable
// database (never production).
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { after, afterEach, before, describe, test } from 'node:test';
import pg from 'pg';

process.env.RAZORPAY_KEY_ID = 'rzp_test_key';
process.env.RAZORPAY_KEY_SECRET = 'test-key-secret';

const { config } = await import('../src/config.js');
const { migrate } = await import('../src/db.js');
const { PostgresStore } = await import('../src/pg-store.js');
const { MemoryStore } = await import('../src/store.js');
const { applyPayment, sendRenewalReminders } =
  await import('../src/payments.js');
const billing = await import('../src/billing.js');
const paypal = await import('../src/paypal.js');
const plans = await import('../src/plans.js');
const autorenew = await import('../src/autorenew.js');
const { premiumReminderEmail } = await import('../src/mail.js');
type Store = import('../src/store.js').Store;
type Capture = import('../src/models.js').Capture;

const realFetch = globalThis.fetch;
type Call = { url: string; method: string; body: unknown };

/** Replaces fetch: answers each request in order, after PayPal's token. */
function stub(...replies: unknown[]) {
  const calls: Call[] = [];
  globalThis.fetch = (async (url: string | URL, init: RequestInit = {}) => {
    const href = String(url);
    const json = (status: number, body: unknown) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
      });
    if (href.endsWith('/v1/oauth2/token'))
      return json(200, { access_token: 'token', expires_in: 3600 });
    calls.push({
      url: href,
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (!replies.length) throw new Error(`Unexpected request to ${href}`);
    return json(200, replies.shift());
  }) as typeof fetch;
  return calls;
}

afterEach(() => {
  globalThis.fetch = realFetch;
  config.paypal = undefined;
});

function usePayPal() {
  config.paypal = {
    mode: 'live',
    clientId: 'client-id',
    clientSecret: 'client-secret',
    webhookId: 'WH-1',
    testers: new Set(),
  };
  paypal.resetPayPalToken();
}

let sequence = 0;
const unique = (prefix: string) =>
  `${prefix}${Date.now().toString(36).toUpperCase()}${(sequence++).toString(36).toUpperCase()}`;

async function account(store: Store) {
  const userId = unique('user');
  await store.createAccount({
    id: userId,
    email: `${userId}@test.invalid`,
    name: 'Test',
    color: '#336699',
    createdAt: new Date().toISOString(),
    passwordHash: 'x',
  });
  return userId;
}

const quiet = { info() {}, warn() {}, error() {} };
const DAY = 86_400_000;

const apply = (store: Store) => (capture: Capture) =>
  applyPayment(capture, {
    store,
    passDays: 30,
    appUrl: 'https://example.test',
    log: quiet,
    welcome: undefined,
    background: () => {},
  });

describe('renewal cycles', () => {
  test('each Razorpay cycle is no longer than the time it buys', () => {
    // 28 weeks is the shortest 6 months and 15 days can be.
    for (const id of plans.PLAN_IDS) {
      const plan = plans.planById(id, 'INR')!;
      const term = plans.termOfPlan(plan);
      const cycle = plans.RENEWAL_CYCLE[id].razorpay;
      const cycleDays =
        cycle.period === 'weekly' ? cycle.interval * 7 : cycle.interval * 28;
      const shortestTerm = term.months * 28 + term.days;
      assert.ok(cycleDays <= shortestTerm + 3 * term.months, id);
      if (cycle.period === 'monthly')
        assert.equal(cycle.interval, term.months, id);
    }
  });

  test('PayPal cycles stay within its limits', () => {
    const limit = { WEEK: 52, MONTH: 12, YEAR: 1 };
    for (const id of plans.PLAN_IDS) {
      const cycle = plans.RENEWAL_CYCLE[id].paypal;
      assert.ok(cycle.count >= 1 && cycle.count <= limit[cycle.unit], id);
    }
  });
});

describe('provider APIs', () => {
  test('a Razorpay subscription is made from a plan at the plan’s price', async () => {
    const calls = stub({ id: 'plan_ABC123' }, { id: 'sub_XYZ7890' });
    const store = new MemoryStore();
    const userId = await account(store);
    const plan = plans.planById('yearly', 'INR')!;
    const subscription = await autorenew.startSubscription(
      store,
      'razorpay',
      userId,
      plan,
    );
    assert.equal(subscription.id, 'sub_XYZ7890');
    assert.equal(subscription.status, 'created');
    assert.deepEqual(
      { months: subscription.months, days: subscription.days },
      { months: 13, days: 0 },
    );
    assert.match(calls[0]!.url, /\/v1\/plans$/);
    assert.deepEqual(calls[0]!.body, {
      period: 'monthly',
      interval: 13,
      item: {
        name: plan.name,
        amount: 705000,
        currency: 'INR',
        description: 'Renews automatically. Cancel any time.',
      },
      notes: { plan: 'yearly' },
    });
    const body = calls[1]!.body as Record<string, unknown>;
    assert.equal(body.plan_id, 'plan_ABC123');
    assert.equal(body.customer_notify, 1);
    assert.deepEqual(body.notes, { userId, plan: 'yearly' });

    // The plan is set up once; the next subscriber reuses it.
    const again = stub({ id: 'sub_SECOND12' });
    await autorenew.startSubscription(store, 'razorpay', userId, plan);
    assert.equal(again.length, 1);
    assert.match(again[0]!.url, /\/v1\/subscriptions$/);
  });

  test('a PayPal subscription is made under one product', async () => {
    usePayPal();
    const calls = stub(
      { id: 'PROD-1' },
      { id: 'P-PLAN1' },
      { id: 'I-SUBSCRIPTION1', status: 'APPROVAL_PENDING' },
      { id: 'P-PLAN2' },
      { id: 'I-SUBSCRIPTION2', status: 'APPROVAL_PENDING' },
    );
    const store = new MemoryStore();
    const userId = await account(store);
    await autorenew.startSubscription(
      store,
      'paypal',
      userId,
      plans.planById('half-year', 'USD')!,
    );
    await autorenew.startSubscription(
      store,
      'paypal',
      userId,
      plans.planById('yearly', 'USD')!,
    );
    assert.deepEqual(
      calls.map((call) => new URL(call.url).pathname),
      [
        '/v1/catalogs/products',
        '/v1/billing/plans',
        '/v1/billing/subscriptions',
        '/v1/billing/plans',
        '/v1/billing/subscriptions',
      ],
    );
    const plan = calls[1]!.body as {
      product_id: string;
      billing_cycles: {
        frequency: unknown;
        pricing_scheme: { fixed_price: unknown };
      }[];
    };
    assert.equal(plan.product_id, 'PROD-1');
    assert.deepEqual(plan.billing_cycles[0]!.frequency, {
      interval_unit: 'WEEK',
      interval_count: 28,
    });
    assert.deepEqual(plan.billing_cycles[0]!.pricing_scheme.fixed_price, {
      value: '45.00',
      currency_code: 'USD',
    });
    assert.equal((calls[2]!.body as { custom_id: string }).custom_id, userId);
  });

  test('Razorpay subscription webhooks and signatures', () => {
    const signature = createHmac('sha256', 'test-key-secret')
      .update('pay_ABCDEF123|sub_ABCDEF123')
      .digest('hex');
    assert.ok(
      billing.validSubscriptionSignature(
        'pay_ABCDEF123',
        'sub_ABCDEF123',
        signature,
      ),
    );
    assert.ok(
      !billing.validSubscriptionSignature(
        'pay_OTHER1234',
        'sub_ABCDEF123',
        signature,
      ),
    );
    const charged = billing.webhookSubscription({
      event: 'subscription.charged',
      payload: {
        subscription: { entity: { id: 'sub_ABCDEF123', status: 'active' } },
        payment: {
          entity: {
            id: 'pay_ABCDEF123',
            amount: 705000,
            currency: 'INR',
            status: 'captured',
          },
        },
      },
    });
    assert.deepEqual(charged, {
      event: 'subscription.charged',
      subscriptionId: 'sub_ABCDEF123',
      status: 'active',
      charge: { paymentId: 'pay_ABCDEF123', amount: 705000, currency: 'INR' },
    });
    const halted = billing.webhookSubscription({
      event: 'subscription.halted',
      payload: {
        subscription: { entity: { id: 'sub_ABCDEF123', status: 'halted' } },
      },
    });
    assert.equal(halted?.status, 'halted');
    assert.equal(halted && 'charge' in halted, false);
    // The same charge's payment.captured is left to subscription.charged.
    assert.equal(
      billing.webhookCapture({
        event: 'payment.captured',
        payload: {
          payment: {
            entity: {
              id: 'pay_ABCDEF123',
              order_id: 'order_ABCDEF123',
              invoice_id: 'inv_ABCDEF123',
              amount: 705000,
              currency: 'INR',
              status: 'captured',
            },
          },
        },
      }),
      undefined,
    );
  });

  test('PayPal subscription webhooks', () => {
    assert.deepEqual(
      paypal.readPayPalEvent({
        event_type: 'PAYMENT.SALE.COMPLETED',
        resource: {
          id: '5AB12345CD678901E',
          state: 'completed',
          amount: { total: '75.00', currency: 'USD' },
          billing_agreement_id: 'I-SUBSCRIPTION1',
        },
      }),
      {
        kind: 'charge',
        subscriptionId: 'I-SUBSCRIPTION1',
        paymentId: '5AB12345CD678901E',
        amount: 7500,
        currency: 'USD',
      },
    );
    assert.deepEqual(
      paypal.readPayPalEvent({
        event_type: 'PAYMENT.SALE.REFUNDED',
        resource: {
          id: 'REFUND1',
          sale_id: '5AB12345CD678901E',
          amount: { total: '75.00', currency: 'USD' },
        },
      }),
      {
        kind: 'refund',
        paymentId: '5AB12345CD678901E',
        amount: 7500,
        currency: 'USD',
      },
    );
    assert.deepEqual(
      paypal.readPayPalEvent({
        event_type: 'BILLING.SUBSCRIPTION.CANCELLED',
        resource: { id: 'I-SUBSCRIPTION1', status: 'CANCELLED' },
      }),
      { kind: 'subscription', id: 'I-SUBSCRIPTION1', status: 'cancelled' },
    );
    // A one-time sale, with no subscription, isn't ours to apply.
    assert.equal(
      paypal.readPayPalEvent({
        event_type: 'PAYMENT.SALE.COMPLETED',
        resource: {
          id: '5AB12345CD678901E',
          state: 'completed',
          amount: { total: '75.00', currency: 'USD' },
        },
      }).kind,
      'ignore',
    );
  });

  test('the renewal notice says what will be charged and how to stop it', () => {
    const mail = premiumReminderEmail({
      name: 'Asha',
      paidUntil: '2027-03-01T00:00:00Z',
      appUrl: 'https://example.test',
      renewal: { amount: 705000, currency: 'INR', provider: 'Razorpay' },
    });
    assert.match(mail.subject, /renews/);
    assert.match(mail.text, /₹7,050\.00 INR/);
    assert.match(mail.text, /https:\/\/example\.test\/profile/);
    assert.doesNotMatch(mail.text, /nothing will be charged/);
  });
});

/** A subscription saved as checkout would leave it. */
async function subscribed(
  store: Store,
  provider: 'razorpay' | 'paypal' = 'razorpay',
) {
  const userId = await account(store);
  const plan = plans.planById(
    'quarterly',
    provider === 'razorpay' ? 'INR' : 'USD',
  )!;
  const subscription = {
    id: provider === 'razorpay' ? unique('sub_') : unique('I-'),
    provider,
    userId,
    plan: plan.id,
    ...plans.termOfPlan(plan),
    amount: plan.amount,
    currency: plan.currency,
    status: 'created' as const,
    createdAt: new Date().toISOString(),
  };
  await store.createSubscription(subscription);
  return { userId, plan, subscription };
}

function storeSuite(name: string, make: () => Store | undefined) {
  describe(name, () => {
    test('each charge extends Premium once, however often it is reported', async (t) => {
      const store = make();
      if (!store) return t.skip('no TEST_DATABASE_URL');
      const { userId, plan, subscription } = await subscribed(store);
      const charge = (paymentId: string, source: Capture['source']) =>
        autorenew.applySubscriptionCharge(
          store,
          subscription,
          {
            paymentId,
            amount: plan.amount,
            currency: plan.currency,
            source,
          },
          apply(store),
        );
      const first = unique('pay_');
      const results = await Promise.all([
        charge(first, 'checkout'),
        charge(first, 'webhook'),
        charge(first, 'webhook'),
      ]);
      assert.equal(results.filter((r) => r.outcome === 'applied').length, 1);
      const once = Date.parse((await store.getAccount(userId))!.paidUntil!);
      assert.ok(once > Date.now() + 88 * DAY && once < Date.now() + 93 * DAY);
      const saved = await store.getSubscription(subscription.id);
      assert.equal(saved?.status, 'active');
      assert.ok(saved?.lastChargedAt);

      // The next cycle's charge adds another term after the first.
      const second = await charge(unique('pay_'), 'webhook');
      assert.equal(second.outcome, 'applied');
      const twice = Date.parse((await store.getAccount(userId))!.paidUntil!);
      assert.ok(twice > once + 88 * DAY && twice < once + 93 * DAY);
    });

    test('a charge for the wrong amount changes nothing', async (t) => {
      const store = make();
      if (!store) return t.skip('no TEST_DATABASE_URL');
      const { userId, subscription } = await subscribed(store);
      const result = await autorenew.applySubscriptionCharge(
        store,
        subscription,
        {
          paymentId: unique('pay_'),
          amount: 100,
          currency: 'INR',
          source: 'webhook',
        },
        apply(store),
      );
      assert.equal(result.outcome, 'mismatch');
      assert.equal((await store.getAccount(userId))?.paidUntil, undefined);
      // Closed at once, so no checkout email or clean-up picks it up.
      assert.equal(
        (await store.listStaleOrders(0, 1000)).some((order) =>
          order.orderId.startsWith(subscription.id),
        ),
        false,
      );
      assert.equal(
        (await store.getSubscription(subscription.id))?.status,
        'created',
      );
    });

    test('a stopped subscription stays stopped', async (t) => {
      const store = make();
      if (!store) return t.skip('no TEST_DATABASE_URL');
      const { userId, subscription } = await subscribed(store);
      const active = await autorenew.noteSubscriptionStatus(
        store,
        subscription,
        'active',
        quiet,
      );
      assert.equal(active.status, 'active');
      assert.equal(
        (await autorenew.renewingSubscription(store, userId))?.id,
        subscription.id,
      );
      const cancelled = await autorenew.noteSubscriptionStatus(
        store,
        active,
        'cancelled',
        quiet,
      );
      assert.equal(cancelled.status, 'cancelled');
      assert.ok(cancelled.cancelledAt);
      // A late "active" from a delayed webhook doesn't restart it.
      const late = await autorenew.noteSubscriptionStatus(
        store,
        cancelled,
        'active',
        quiet,
      );
      assert.equal(late.status, 'cancelled');
      assert.equal(
        await autorenew.renewingSubscription(store, userId),
        undefined,
      );
    });

    test('cancelling tells the provider, and keeps the time paid for', async (t) => {
      const store = make();
      if (!store) return t.skip('no TEST_DATABASE_URL');
      const { userId, plan, subscription } = await subscribed(store);
      await autorenew.applySubscriptionCharge(
        store,
        subscription,
        {
          paymentId: unique('pay_'),
          amount: plan.amount,
          currency: plan.currency,
          source: 'checkout',
        },
        apply(store),
      );
      const before = (await store.getAccount(userId))!.paidUntil;
      const calls = stub({ id: subscription.id, status: 'cancelled' });
      const cancelled = await autorenew.cancelSubscription(
        store,
        (await store.getSubscription(subscription.id))!,
      );
      assert.equal(cancelled?.status, 'cancelled');
      assert.match(
        calls[0]!.url,
        new RegExp(`/subscriptions/${subscription.id}/cancel$`),
      );
      assert.equal((await store.getAccount(userId))!.paidUntil, before);
    });

    test('a refunded charge ends Premium and auto-renew', async (t) => {
      const store = make();
      if (!store) return t.skip('no TEST_DATABASE_URL');
      const { userId, plan, subscription } = await subscribed(store);
      const paymentId = unique('SALE').padEnd(17, 'X');
      await autorenew.applySubscriptionCharge(
        store,
        subscription,
        {
          paymentId,
          amount: plan.amount,
          currency: plan.currency,
          source: 'webhook',
        },
        apply(store),
      );
      if (store instanceof MemoryStore || store instanceof PostgresStore) {
        const refund = await store.refundPayment({
          paymentId,
          amount: plan.amount,
          currency: plan.currency,
        });
        assert.equal(refund.outcome, 'refunded');
        const until = (await store.getAccount(userId))!.paidUntil;
        assert.ok(!until || Date.parse(until) <= Date.now() + 1000);
      }
      const calls = stub({ id: subscription.id, status: 'cancelled' });
      const results = await autorenew.cancelRenewals(store, userId);
      assert.deepEqual(
        results.map((item) => [item.subscription.id, item.error]),
        [[subscription.id, undefined]],
      );
      assert.equal(calls.length, 1);
      assert.equal(
        (await store.getSubscription(subscription.id))?.status,
        'cancelled',
      );
      // Nothing is left to cancel the second time.
      assert.deepEqual(await autorenew.cancelRenewals(store, userId), []);
    });

    test('renewal reminders tell auto-renew accounts what will be charged', async (t) => {
      const store = make();
      if (!store) return t.skip('no TEST_DATABASE_URL');
      if (store instanceof MemoryStore)
        return t.skip('reminders need Postgres');
      const { userId, subscription } = await subscribed(store);
      await store.updateSubscription(subscription.id, { status: 'active' });
      const until = new Date(Date.now() + 2 * DAY).toISOString();
      await pool!.query('UPDATE accounts SET paid_until = $2 WHERE id = $1', [
        userId,
        until,
      ]);
      const sent: { to: string; renewal: unknown }[] = [];
      await sendRenewalReminders({
        store,
        appUrl: 'https://example.test',
        log: quiet,
        remind: async (to, reminder) =>
          void sent.push({ to, renewal: reminder.renewal }),
      });
      const mine = sent.find((item) => item.to === `${userId}@test.invalid`);
      assert.deepEqual(mine?.renewal, {
        amount: subscription.amount,
        currency: 'INR',
        provider: 'Razorpay',
      });
    });
  });
}

storeSuite('memory store', () => new MemoryStore());

const databaseUrl = process.env.TEST_DATABASE_URL;
let pool: pg.Pool | undefined;
let postgres: Store | undefined;
before(async () => {
  if (!databaseUrl) return;
  await migrate(databaseUrl);
  pool = new pg.Pool({ connectionString: databaseUrl, max: 10 });
  postgres = new PostgresStore(pool, new MemoryStore());
});
after(async () => {
  await pool?.end();
});
storeSuite('postgres store', () => postgres);
