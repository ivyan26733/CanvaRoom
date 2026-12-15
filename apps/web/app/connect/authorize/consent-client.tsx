'use client';

import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useEffect, useState } from 'react';
import { AuthForm } from '../../components/auth-form';
import { Icon, Logo } from '../../components/icons';
import { api, send } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import '../../components/connect.css';

const PARAMS = [
  'client_id',
  'redirect_uri',
  'response_type',
  'code_challenge',
  'code_challenge_method',
  'state',
  'scope',
  'resource',
] as const;

/**
 * The page an AI app (Claude, ChatGPT…) sends someone to when they connect
 * CanvaRoom: sign in if needed, choose what the app may do, and allow it.
 */
export function ConsentClient() {
  const search = useSearchParams();
  const { user, signOut } = useAuth();
  const [app, setApp] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [access, setAccess] = useState<'edit' | 'read'>('edit');
  const [busy, setBusy] = useState(false);

  const params = Object.fromEntries(
    PARAMS.flatMap((key) => {
      const value = search.get(key);
      return value === null ? [] : [[key, value]];
    }),
  ) as Partial<Record<(typeof PARAMS)[number], string>>;
  const complete =
    params.client_id &&
    params.redirect_uri &&
    params.code_challenge &&
    params.code_challenge_method === 'S256' &&
    (params.response_type ?? 'code') === 'code';

  useEffect(() => {
    if (!complete) return;
    api<{ name: string }>(
      `/oauth/client?client_id=${encodeURIComponent(params.client_id!)}&redirect_uri=${encodeURIComponent(params.redirect_uri!)}`,
    )
      .then((result) => setApp(result.name))
      .catch((caught: Error) => setError(caught.message));
    // The link's parameters never change while the page is open.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [complete]);

  async function decide(decision: 'allow' | 'deny') {
    setBusy(true);
    setError('');
    try {
      const result = await send<{ redirect: string }>(
        '/oauth/authorize',
        'POST',
        { ...params, access, decision },
      );
      window.location.assign(result.redirect);
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  let body: React.ReactNode;
  if (!complete)
    body = (
      <>
        <h1>This link is incomplete</h1>
        <p className="consent-sub">
          Start connecting again from your AI app (for example Claude’s Settings
          → Connectors).
        </p>
      </>
    );
  else if (error && !app)
    body = (
      <>
        <h1>We couldn’t connect this app</h1>
        <p className="notice error">{error}</p>
      </>
    );
  else if (user === undefined || app === null)
    body = <span className="loader" />;
  else if (!user || user.guest)
    body = (
      <>
        <h1>Sign in to connect {app}</h1>
        <p className="consent-sub">
          {user?.guest
            ? 'Guests can’t connect AI apps. Sign in or create a free account to continue.'
            : 'Use your CanvaRoom account so it can see your boards.'}
        </p>
        <AuthForm initialMode="login" />
      </>
    );
  else
    body = (
      <>
        <div className="consent-apps" aria-hidden="true">
          <span className="consent-app is-ai">
            <Icon name="sparkle" size={24} />
          </span>
          <Icon name="link" size={18} />
          <span className="consent-app">
            <Logo />
          </span>
        </div>
        <h1>{app} wants to use your CanvaRoom boards</h1>
        <p className="consent-sub">
          It can then answer questions about your boards and help you build
          them.
        </p>

        <div className="consent-choices" role="radiogroup">
          <label className="consent-choice">
            <input
              type="radio"
              name="access"
              checked={access === 'edit'}
              onChange={() => setAccess('edit')}
            />
            <b>Read and edit</b>
            <span>
              See your boards and add sticky notes, text, shapes and diagrams.
            </span>
          </label>
          <label className="consent-choice">
            <input
              type="radio"
              name="access"
              checked={access === 'read'}
              onChange={() => setAccess('read')}
            />
            <b>Read only</b>
            <span>See your boards, but never change anything.</span>
          </label>
        </div>

        <ul className="consent-list">
          <li>
            <Icon name="check" size={15} /> Only boards you’re a member of.
          </li>
          <li>
            <Icon name="check" size={15} /> Never your password or payments.
          </li>
          <li>
            <Icon name="check" size={15} /> Disconnect any time from your
            profile.
          </li>
        </ul>

        {error && <p className="notice error">{error}</p>}
        <div className="consent-actions">
          <button
            className="button ghost wide"
            disabled={busy}
            onClick={() => void decide('deny')}
          >
            Cancel
          </button>
          <button
            className="button primary wide"
            disabled={busy}
            onClick={() => void decide('allow')}
          >
            Allow
          </button>
        </div>
        <p className="consent-who">
          Signed in as {user.email ?? user.name}.{' '}
          <button type="button" onClick={() => void signOut()}>
            Not you?
          </button>
        </p>
      </>
    );

  return (
    <main className="board-gate">
      <Link className="brand" href="/">
        <Logo />
        <span>CanvaRoom</span>
      </Link>
      <div className="gate-card consent-card">{body}</div>
    </main>
  );
}
