import {
  createRazorpayPlan,
  createRazorpaySubscription,
  cancelRazorpaySubscription,
} from './billing.js';
import { trail } from './checkout-log.js';
import type {
  Capture,
  CaptureResult,
  PaymentProvider,
  Subscription,
} from './models.js';
import {
  cancelPayPalSubscription,
  createPayPalPlan,
  createPayPalProduct,
  createPayPalSubscription,
} from './paypal.js';
import { termOfPlan, type PremiumPlan } from './plans.js';
import type { Store } from './store.js';

/**
 * Auto-renewing Premium. Razorpay or PayPal charges the plan's price each
 * cycle; every charge they report, from checkout or a webhook, is saved as a
 * paid order of its own and applied like a one-time payment, so it extends
 * Premium once and a refund takes that time back.
 */

type Log = {
  info: (context: object, message: string) => void;
  warn: (context: object, message: string) => void;
  error: (context: object, message: string) => void;
};

/**
 * The provider's billing plan for this plan at this price, set up the first
 * time someone subscribes to it. A new price gets a new plan; subscribers on
 * the old one keep paying what they agreed to.
 */
async function providerPlan(
  store: Store,
  provider: PaymentProvider,
  plan: PremiumPlan,
) {
  const key = `${provider}:${plan.id}:${plan.currency}:${plan.amount}`;
  const saved = await store.getProviderPlan(key);
  if (saved) return saved;
  let id: string;
  if (provider === 'razorpay') id = await createRazorpayPlan(plan);
  else {
    let product = await store.getProviderPlan('paypal:product');
    if (!product) {
      product = await createPayPalProduct();
      await store.saveProviderPlan('paypal:product', product);
    }
    id = await createPayPalPlan(product, plan);
  }
  await store.saveProviderPlan(key, id);
  // Two first subscribers at once may each make a plan; both work, and
  // everyone after uses whichever was saved.
  return (await store.getProviderPlan(key)) ?? id;
}

/** Creates a subscription for the buyer to approve, and saves it. */
export async function startSubscription(
  store: Store,
  provider: PaymentProvider,
  userId: string,
  plan: PremiumPlan,
): Promise<Subscription> {
  const planId = await providerPlan(store, provider, plan);
  const id =
    provider === 'razorpay'
      ? await createRazorpaySubscription(planId, userId, plan.id)
      : await createPayPalSubscription(planId, userId);
  const subscription: Subscription = {
    id,
    provider,
    userId,
    plan: plan.id,
    ...termOfPlan(plan),
    amount: plan.amount,
    currency: plan.currency,
    status: 'created',
    createdAt: new Date().toISOString(),
  };
  await store.createSubscription(subscription);
  return subscription;
}

/** Our order ID for one charge of a subscription. */
export const chargeOrderId = (subscriptionId: string, paymentId: string) =>
  `${subscriptionId}:${paymentId}`;

/**
 * Applies one charge of a subscription, however many times and by whichever
 * path it is reported: its order is saved once, then applied exactly like a
 * one-time payment (`apply`), which extends Premium only the first time.
 */
export async function applySubscriptionCharge(
  store: Store,
  subscription: Subscription,
  charge: {
    paymentId: string;
    amount: number;
    currency: string;
    source: Capture['source'];
  },
  apply: (capture: Capture) => Promise<CaptureResult>,
) {
  const orderId = chargeOrderId(subscription.id, charge.paymentId);
  await store.createPayment({
    orderId,
    provider: subscription.provider,
    userId: subscription.userId,
    amount: subscription.amount,
    currency: subscription.currency,
    status: 'created',
    plan: subscription.plan,
    months: subscription.months,
    days: subscription.days,
    createdAt: new Date().toISOString(),
  });
  const result = await apply({
    orderId,
    paymentId: charge.paymentId,
    source: charge.source,
    amount: charge.amount,
    currency: charge.currency,
  });
  // A charge that couldn't be applied (the wrong amount, say) is closed at
  // once, so no "finish your checkout" email or daily clean-up picks it up;
  // its log line and failure reason say what happened.
  if (result.outcome === 'mismatch')
    await store.expireOrder(
      orderId,
      `Subscription charge of ${charge.amount} ${charge.currency} did not match ${subscription.amount} ${subscription.currency}`,
    );
  if (result.outcome === 'applied' || result.outcome === 'repeat') {
    const now = new Date().toISOString();
    await store.updateSubscription(subscription.id, {
      // A charge means it is running, unless it was stopped since.
      ...(subscription.status === 'created' ? { status: 'active' } : {}),
      activatedAt: now,
      lastChargedAt: now,
    });
  }
  return result;
}

/**
 * Notes a status the provider reported. A stopped subscription never comes
 * back to life from a late or repeated event.
 */
export async function noteSubscriptionStatus(
  store: Store,
  subscription: Subscription,
  status: Subscription['status'],
  log: Log,
) {
  const stopped = ['cancelled', 'ended'] as const;
  if (stopped.includes(subscription.status as (typeof stopped)[number]))
    return subscription;
  if (status === subscription.status) return subscription;
  // The webhook can report "created" after the charge made it active.
  if (status === 'created') return subscription;
  const now = new Date().toISOString();
  const updated = await store.updateSubscription(subscription.id, {
    status,
    ...(status === 'active' ? { activatedAt: now } : {}),
    ...(status === 'cancelled' || status === 'ended'
      ? { cancelledAt: now }
      : {}),
  });
  trail(
    log,
    'subscription.status',
    {
      subscriptionId: subscription.id,
      userId: subscription.userId,
      provider: subscription.provider,
      from: subscription.status,
      to: status,
    },
    'Auto-renew status changed',
    status === 'halted' ? 'warn' : 'info',
  );
  return updated ?? subscription;
}

/** Stops a subscription with its provider, then here. */
export async function cancelSubscription(
  store: Store,
  subscription: Subscription,
) {
  if (subscription.provider === 'razorpay')
    await cancelRazorpaySubscription(subscription.id);
  else await cancelPayPalSubscription(subscription.id);
  return store.updateSubscription(subscription.id, {
    status: 'cancelled',
    cancelledAt: new Date().toISOString(),
  });
}

/**
 * Cancels every subscription of an account that could still charge, as after
 * a refund. One the provider won't cancel is reported and the rest go on.
 */
export async function cancelRenewals(store: Store, userId: string) {
  const all = await store.listSubscriptions(userId);
  const results: { subscription: Subscription; error?: Error }[] = [];
  for (const subscription of all) {
    if (subscription.status !== 'active' && subscription.status !== 'halted')
      continue;
    try {
      await cancelSubscription(store, subscription);
      results.push({ subscription });
    } catch (error) {
      results.push({ subscription, error: error as Error });
    }
  }
  return results;
}

/** The subscription that will charge again, if the account has one. */
export async function renewingSubscription(store: Store, userId: string) {
  const all = await store.listSubscriptions(userId);
  return all.find((item) => item.status === 'active');
}
