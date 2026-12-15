'use client';

import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Icon } from './icons';
import './connect.css';

type ConnectedApp = {
  grantId: string;
  name: string;
  scope: string;
  createdAt: string;
  lastUsedAt: string | null;
};

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

/** AI apps this account allowed, with a way to disconnect each one. */
export function ConnectedApps() {
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [error, setError] = useState('');

  useEffect(() => {
    api<ConnectedApp[]>('/connections')
      .then(setApps)
      .catch((caught: Error) => setError(caught.message));
  }, []);

  async function disconnect(app: ConnectedApp) {
    setError('');
    try {
      await api(`/connections/${encodeURIComponent(app.grantId)}`, {
        method: 'DELETE',
      });
      setApps((list) =>
        (list ?? []).filter((item) => item.grantId !== app.grantId),
      );
    } catch (caught) {
      setError((caught as Error).message);
    }
  }

  return (
    <section className="settings-card" id="connected-apps">
      <div className="settings-head">
        <h2>Connected AI apps</h2>
        <p>
          Claude, ChatGPT and other assistants you allowed to use your boards.
          To add one, open a board and choose “Connect Claude or ChatGPT” in the
          ⋯ menu.
        </p>
      </div>
      {apps === null && !error && <span className="loader" />}
      {apps?.length === 0 && (
        <p className="modal-copy">No AI apps are connected.</p>
      )}
      {apps && apps.length > 0 && (
        <ul className="connected-apps">
          {apps.map((app) => (
            <li key={app.grantId}>
              <Icon name="sparkle" size={18} />
              <div>
                <b>{app.name}</b>
                <small>
                  {app.scope.includes('boards:write')
                    ? 'Can read and edit'
                    : 'Read only'}{' '}
                  · connected {day(app.createdAt)}
                  {app.lastUsedAt ? ` · last used ${day(app.lastUsedAt)}` : ''}
                </small>
              </div>
              <button
                className="button ghost small"
                onClick={() => void disconnect(app)}
              >
                Disconnect
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="notice error">{error}</p>}
    </section>
  );
}
