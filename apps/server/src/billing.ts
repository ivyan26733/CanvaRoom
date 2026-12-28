import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { config } from './config.js';
import type { Capture } from './models.js';
import type { Subscription } from './models.js';
import { RENEWAL_CYCLE, type PlanId, type PremiumPlan } from './plans.js';

const API_URL = 'https://api.razorpay.com/v1';
const ORDERS_URL = `${API_URL}/orders`;

const basicAuth = (keys: { keyId: string; keySecret: string }) =>
  `Basic ${Buffer.from(`${keys.keyId}:${keys.keySecret}`).toString('base64')}`;

export const billingConfigured = () => Boolean(config.razorpay);

/** Razorpay refused the request; `status` is its HTTP status. */
export class RazorpayError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * Creates an order for a plan. The amount always comes from the server's
 * plan table, never from the browser.
 */
export async function createOrder(
  receipt: string,
  userId: string,
  plan: PremiumPlan,
) {
  const keys = config.razorpay;
  if (!keys) throw new RazorpayError('Payments are not configured.', 503);
  const { amount, currency } = plan;
  const response = await fetch(ORDERS_URL, {
    method: 'POST',
    headers: {
      Authorization: basicAuth(keys),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      amount,
      currency,
      receipt,
      notes: { userId, plan: plan.id },
    }),
    signal: AbortSignal.timeout(15_000),
  });
  const body = (await response.json().catch(() => ({}))) as {
    id?: string;
    amount?: number;
    currency?: string;
    error?: { description?: string };
  };
  if (!response.ok || !body.id)
    throw new RazorpayError(
      body.error?.description ?? `Razorpay returned ${response.status}.`,
      response.status,
    );
  return {
    orderId: body.id,
    amount: body.amount ?? amount,
    currency: body.currency ?? currency,
  };
}

/** Whether `signature` is the hex HMAC-SHA256 of `data` under `secret`. */
function signedBy(secret: string, data: string | Buffer, signature: string) {
  const expected = createHmac('sha256', secret).update(data).digest();
  const given = /^[0-9a-f]{64}$/i.test(signature)
    ? Buffer.from(signature, 'hex')
    : Buffer.alloc(0);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** Checks Razorpay's `HMAC-SHA256(order_id|payment_id)` payment signature. */
export function validPaymentSignature(
  orderId: string,
  paymentId: string,
  signature: string,
) {
  const keys = config.razorpay;
  return (
    Boolean(keys) &&
    signedBy(keys!.keySecret, `${orderId}|${paymentId}`, signature)
  );
}

/**
 * Checks a webhook's `X-Razorpay-Signature`, which signs the exact bytes
 * Razorpay sent, so it must be checked before the body is parsed.
 */
export function validWebhookSignature(body: Buffer, signature: string) {
  const secret = config.razorpayWebhookSecret;
  return Boolean(secret) && signedBy(secret!, body, signature);
}

export const ORDER_ID = /^order_[A-Za-z0-9]{6,40}$/;
export const PAYMENT_ID = /^pay_[A-Za-z0-9]{6,40}$/;

const paymentEntity = z.object({
  id: z.string().regex(PAYMENT_ID),
  order_id: z.string().regex(ORDER_ID),
  amount: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string(),
  invoice_id: z.string().nullish(),
  // Set on failed payments: what went wrong, where, and whose side it was.
  method: z.string().nullish(),
  error_code: z.string().nullish(),
  error_description: z.string().nullish(),
  error_reason: z.string().nullish(),
  error_source: z.string().nullish(),
  error_step: z.string().nullish(),
});

const refundEntity = z.object({
  payment_id: z.string().regex(PAYMENT_ID),
  amount: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string(),
});

const webhookSchema = z.object({
  event: z.string(),
  payload: z
    .object({
      payment: z.object({ entity: paymentEntity }).optional(),
      refund: z.object({ entity: refundEntity }).optional(),
    })
    .optional(),
});

/**
 * The refund a `refund.processed` webhook reports: the payment it took money
 * back from, and how much. Other events give undefined.
 */
export function webhookRefund(body: unknown) {
  const parsed = webhookSchema.safeParse(body);
  if (!parsed.success || parsed.data.event !== 'refund.processed') return;
  const refund = parsed.data.payload?.refund?.entity;
  if (!refund || refund.status !== 'processed') return;
  return {
    paymentId: refund.payment_id,
    amount: refund.amount,
    currency: refund.currency,
  };
}

/**
 * The failed attempt a `payment.failed` webhook reports: which order, and
 * Razorpay's account of why (e.g. "bank declined at payment_authorization",
 * source "customer"). Other events give undefined.
 */
export function webhookFailure(body: unknown) {
  const parsed = webhookSchema.safeParse(body);
  if (!parsed.success || parsed.data.event !== 'payment.failed') return;
  const payment = parsed.data.payload?.payment?.entity;
  if (!payment) return;
  const reason = [
    payment.error_description ?? payment.error_reason ?? 'Payment failed',
    payment.error_code ? `code ${payment.error_code}` : '',
    payment.error_step ? `at ${payment.error_step}` : '',
    payment.error_source ? `source ${payment.error_source}` : '',
    payment.method ? `method ${payment.method}` : '',
  ]
    .filter(Boolean)
    .join(', ');
  return {
    orderId: payment.order_id,
    paymentId: payment.id,
    reason: reason.slice(0, 500),
  };
}

/**
 * The captured payment a webhook reports, from `payment.captured` or
 * `order.paid`. Other events, and payments not yet captured, give undefined.
 */
export function webhookCapture(body: unknown): Capture | undefined {
  const parsed = webhookSchema.safeParse(body);
  if (!parsed.success) return;
  const { event, payload } = parsed.data;
  const payment = payload?.payment?.entity;
  if (
    (event !== 'payment.captured' && event !== 'order.paid') ||
    payment?.status !== 'captured' ||
    // A subscription's charge, which subscription.charged applies.
    payment.invoice_id
  )
    return;
  return {
    orderId: payment.order_id,
    paymentId: payment.id,
    source: 'webhook',
    amount: payment.amount,
    currency: payment.currency,
  };
}

/**
 * Asks Razorpay whether an order was paid, and by which captured payment.
 * Used before reusing an order, so a payment whose confirmation never reached
 * us (a closed tab, no webhook) is applied instead of being charged again.
 */
export async function orderCapture(
  orderId: string,
): Promise<{ paid: boolean; capture?: Capture }> {
  const keys = config.razorpay;
  if (!keys) throw new RazorpayError('Payments are not configured.', 503);
  const get = async (path: string) => {
    const response = await fetch(`${ORDERS_URL}/${orderId}${path}`, {
      headers: { Authorization: basicAuth(keys) },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new RazorpayError(
        `Razorpay returned ${response.status}.`,
        response.status,
      );
    return response.json() as Promise<unknown>;
  };
  const order = z.object({ status: z.string() }).parse(await get(''));
  if (order.status !== 'paid') return { paid: false };
  const { items } = z
    .object({ items: z.array(paymentEntity) })
    .parse(await get('/payments'));
  const payment = items.find(
    (item) => item.status === 'captured' && item.order_id === orderId,
  );
  return {
    paid: true,
    ...(payment
      ? {
          capture: {
            orderId,
            paymentId: payment.id,
            source: 'reconcile' as const,
            amount: payment.amount,
            currency: payment.currency,
          },
        }
      : {}),
  };
}

// ---- Subscriptions (auto-renew) ----

export const SUBSCRIPTION_ID = /^sub_[A-Za-z0-9]{6,40}$/;

/** Calls Razorpay's API and parses the JSON reply, throwing on an error. */
async function razorpay(path: string, body?: unknown) {
  const keys = config.razorpay;
  if (!keys) throw new RazorpayError('Payments are not configured.', 503);
  const response = await fetch(`${API_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: {
      Authorization: basicAuth(keys),
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal: AbortSignal.timeout(15_000),
  });
  const reply = (await response.json().catch(() => ({}))) as {
    error?: { description?: string };
  };
  if (!response.ok)
    throw new RazorpayError(
      reply.error?.description ?? `Razorpay returned ${response.status}.`,
      response.status,
    );
  return reply as unknown;
}

/** Sets up Razorpay's billing plan for a plan at its current price. */
export async function createRazorpayPlan(plan: PremiumPlan) {
  const cycle = RENEWAL_CYCLE[plan.id].razorpay;
  const body = z.object({ id: z.string() }).parse(
    await razorpay('/plans', {
      period: cycle.period,
      interval: cycle.interval,
      item: {
        name: plan.name,
        amount: plan.amount,
        currency: plan.currency,
        description: 'Renews automatically. Cancel any time.',
      },
      notes: { plan: plan.id },
    }),
  );
  return body.id;
}

/**
 * Starts a subscription the buyer approves in Razorpay's checkout. The
 * first charge is taken there and then; later ones each cycle after it.
 * Unapproved, it lapses after two hours.
 */
export async function createRazorpaySubscription(
  planId: string,
  userId: string,
  plan: PlanId,
) {
  const body = z.object({ id: z.string().regex(SUBSCRIPTION_ID) }).parse(
    await razorpay('/subscriptions', {
      plan_id: planId,
      total_count: RENEWAL_CYCLE[plan].razorpayCount,
      quantity: 1,
      customer_notify: 1,
      expire_by: Math.floor(Date.now() / 1000) + 2 * 3600,
      notes: { userId, plan },
    }),
  );
  return body.id;
}

/** Stops a subscription now; time already paid for is kept. */
export async function cancelRazorpaySubscription(id: string) {
  await razorpay(`/subscriptions/${id}/cancel`, { cancel_at_cycle_end: 0 });
}

const subscriptionEntity = z.object({
  id: z.string().regex(SUBSCRIPTION_ID),
  status: z.string(),
});

export async function getRazorpaySubscription(id: string) {
  return subscriptionEntity.parse(await razorpay(`/subscriptions/${id}`));
}

/** Our status for Razorpay's: `pending` is a failed charge being retried. */
export function razorpaySubscriptionStatus(
  status: string,
): Subscription['status'] {
  if (status === 'active' || status === 'pending') return 'active';
  if (status === 'halted' || status === 'paused') return 'halted';
  if (status === 'cancelled') return 'cancelled';
  if (status === 'completed' || status === 'expired') return 'ended';
  return 'created';
}

/** Checks the signature checkout returns: `HMAC(payment_id|subscription_id)`. */
export function validSubscriptionSignature(
  paymentId: string,
  subscriptionId: string,
  signature: string,
) {
  const keys = config.razorpay;
  return (
    Boolean(keys) &&
    signedBy(keys!.keySecret, `${paymentId}|${subscriptionId}`, signature)
  );
}

const chargeEntity = z.object({
  id: z.string().regex(PAYMENT_ID),
  amount: z.number().int().positive(),
  currency: z.string().regex(/^[A-Z]{3}$/),
  status: z.string(),
});

/** A payment as Razorpay has it now, to see whether it was captured. */
export async function getRazorpayPayment(paymentId: string) {
  return chargeEntity.parse(await razorpay(`/payments/${paymentId}`));
}

const subscriptionWebhook = z.object({
  event: z.string().startsWith('subscription.'),
  payload: z.object({
    subscription: z.object({ entity: subscriptionEntity }),
    payment: z.object({ entity: chargeEntity }).optional(),
  }),
});

/**
 * What a `subscription.*` webhook reports: the subscription's new status,
 * and for `subscription.charged` the captured payment. Other events give
 * undefined.
 */
export function webhookSubscription(body: unknown) {
  const parsed = subscriptionWebhook.safeParse(body);
  if (!parsed.success) return;
  const { event, payload } = parsed.data;
  const payment = payload.payment?.entity;
  return {
    event,
    subscriptionId: payload.subscription.entity.id,
    status: razorpaySubscriptionStatus(payload.subscription.entity.status),
    ...(event === 'subscription.charged' && payment?.status === 'captured'
      ? {
          charge: {
            paymentId: payment.id,
            amount: payment.amount,
            currency: payment.currency,
          },
        }
      : {}),
  };
}
