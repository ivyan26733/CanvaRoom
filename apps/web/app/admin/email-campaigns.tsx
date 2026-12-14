'use client';

import { useCallback, useEffect, useState } from 'react';
import type { FormEvent } from 'react';
import { ApiError, api, send } from '../lib/api';

type Campaign = {
  id: string;
  subject: string;
  createdBy: string;
  createdAt: string;
  recipients: number;
  sent: number;
  failed: number;
  pending: number;
};
type CampaignData = {
  recipients: number;
  campaigns: Campaign[];
  mailConfigured: boolean;
};

export function EmailCampaignsSection({
  onUnauthorized,
  onToast,
}: {
  onUnauthorized: () => void;
  onToast: (text: string, error?: boolean) => void;
}) {
  const [data, setData] = useState<CampaignData | null>(null);
  const [subject, setSubject] = useState('');
  const [message, setMessage] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      setData(await api<CampaignData>('/admin/email-campaigns'));
      setError('');
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) onUnauthorized();
      setError(caught instanceof Error ? caught.message : 'Could not load campaigns.');
    }
  }, [onUnauthorized]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!data?.campaigns.some((campaign) => campaign.pending > 0)) return;
    const timer = window.setInterval(() => void load(), 15_000);
    return () => window.clearInterval(timer);
  }, [data, load]);

  async function queueCampaign(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data?.recipients || !window.confirm(`Queue this email for all ${data.recipients} registered accounts?`)) return;
    setLoading(true);
    try {
      const result = await send<{ recipients: number }>('/admin/email-campaigns', 'POST', { subject, message });
      onToast(`Email queued for ${result.recipients} accounts. It goes out at 6:00 AM IST.`);
      setSubject('');
      setMessage('');
      await load();
    } catch (caught) {
      onToast(caught instanceof Error ? caught.message : 'Could not queue email.', true);
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="admin-email-campaigns">
      <header className="admin-heading">
        <div>
          <span className="kicker">Reach your community</span>
          <h1 className="admin-title">Email everyone</h1>
          <p>Send a message to every registered account with an email address. Each person receives a separate email.</p>
        </div>
      </header>

      {error && <div className="admin-alert" role="alert">{error}</div>}
      <section className="admin-card">
        <div className="admin-card-head">
          <div>
            <h2>New email</h2>
            <p>{data ? `${data.recipients.toLocaleString()} registered accounts will receive it.` : 'Loading recipient count…'}</p>
          </div>
        </div>
        {data && !data.mailConfigured && <div className="admin-alert">Email delivery is not configured. Set up the mail provider before sending.</div>}
        <form className="admin-email-form" onSubmit={queueCampaign}>
          <label>Subject<input required maxLength={180} value={subject} onChange={(event) => setSubject(event.target.value)} /></label>
          <label>Message<textarea required maxLength={20_000} rows={10} value={message} onChange={(event) => setMessage(event.target.value)} /></label>
          <button className="button primary" type="submit" disabled={loading || !data?.recipients || !data.mailConfigured}>
            {loading ? 'Queueing…' : `Send to ${data?.recipients.toLocaleString() ?? '…'} accounts`}
          </button>
        </form>
      </section>

      <section className="admin-card">
        <div className="admin-card-head"><div><h2>Recent campaigns</h2><p>Queued emails go out daily at 6:00 AM IST; temporary failures are retried.</p></div></div>
        {data?.campaigns.length ? (
          <div className="admin-email-list">
            {data.campaigns.map((campaign) => (
              <article key={campaign.id} className="admin-email-campaign">
                <div><strong>{campaign.subject}</strong><small>{new Date(campaign.createdAt).toLocaleString()} · by {campaign.createdBy}</small></div>
                <span>{campaign.sent}/{campaign.recipients} sent{campaign.pending ? ` · ${campaign.pending} pending` : ''}{campaign.failed ? ` · ${campaign.failed} failed` : ''}</span>
              </article>
            ))}
          </div>
        ) : <p className="admin-email-empty">No emails sent yet.</p>}
      </section>
    </div>
  );
}
