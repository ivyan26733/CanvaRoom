'use client';

import { useEffect, useState } from 'react';
import { api, send } from '../lib/api';
import { useAuth } from '../lib/auth';
import { longDate, planState } from '../lib/billing';
import { formatMoney, type Currency } from '../lib/pricing';

type Subscription = {
  id: string;
  provider: 'razorpay' | 'paypal';
  plan: string;
  amount: number;
  currency: Currency;
  status: 'created' | 'active' | 'halted' | 'cancelled' | 'ended';
  cycle: string | null;
  lastChargedAt: string | null;
};

const PROVIDER = { razorpay: 'Razorpay', paypal: 'PayPal' } as const;

/**
 * Auto-renewing Premium, for accounts that ever set it up: what it charges
 * and how often, and a way to turn it off. Hidden for everyone else.
 */
export function AutoRenew() {
  const { user } = useAuth();
  const [subscription, setSubscription] = useState<Subscription | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    api<{ subscription: Subscription | null }>('/billing/subscription')
      .then((result) => setSubscription(result.subscription))
      .catch(() => setSubscription(null));
  }, []);

  if (!subscription) return null;

  async function cancel() {
    setBusy(true);
    setError('');
    try {
      const result = await send<{ subscription: Subscription | null }>(
        '/billing/subscription/cancel',
        'POST',
      );
      setSubscription(result.subscription);
      setConfirming(false);
    } catch (caught) {
      setError((caught as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const price = formatMoney(subscription.amount, subscription.currency);
  const state = planState(user);
  const until = state?.kind === 'premium' ? state.until : undefined;
  const active = subscription.status === 'active';
  return (
    <section className="settings-card" id="auto-renew">
      <div className="settings-head">
        <h2>Auto-renew</h2>
        <p>
          {active
            ? `Premium renews ${subscription.cycle ?? 'automatically'} for ${price}, through ${PROVIDER[subscription.provider]}.`
            : subscription.status === 'halted'
              ? `${PROVIDER[subscription.provider]} couldn’t take the last renewal, so auto-renew has stopped.`
              : 'Auto-renew is off. Nothing more will be charged.'}
        </p>
      </div>
      <p className="auto-renew-state">
        {until
          ? active
            ? `Next renewal around ${longDate(until)}.`
            : `Your Premium runs until ${longDate(until)}.`
          : active
            ? 'Next renewal is on its way.'
            : 'Buy Premium again any time, once or with auto-renew.'}
      </p>
      {active &&
        (confirming ? (
          <div className="settings-actions">
            <button
              className="button ghost"
              disabled={busy}
              onClick={() => setConfirming(false)}
            >
              Keep auto-renew
            </button>
            <button
              className="button danger"
              disabled={busy}
              onClick={() => void cancel()}
            >
              {busy ? 'Turning off…' : 'Turn off auto-renew'}
            </button>
          </div>
        ) : (
          <div className="settings-actions">
            <button
              className="button ghost"
              onClick={() => setConfirming(true)}
            >
              Turn off auto-renew
            </button>
          </div>
        ))}
      {confirming && (
        <p className="modal-copy">
          You keep every day of Premium you’ve already paid for. It just won’t
          renew after that.
        </p>
      )}
      {error && <p className="notice error">{error}</p>}
    </section>
  );
}
