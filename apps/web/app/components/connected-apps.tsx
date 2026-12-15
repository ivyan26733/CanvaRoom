'use client';

import { useEffect, useState } from 'react';
import { api, send } from '../lib/api';
import {
  BoardPicker,
  describeScope,
  scopeFields,
  type BoardScope,
} from './board-picker';
import { Icon } from './icons';
import { Modal } from './modal';
import './connect.css';

type ConnectedApp = {
  grantId: string;
  name: string;
  scope: string;
  boards: BoardScope;
  createdAt: string;
  lastUsedAt: string | null;
};

const day = (iso: string) =>
  new Date(iso).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  });

/**
 * AI apps this account allowed: what each may use, a way to change its
 * boards, and a way to disconnect it.
 */
export function ConnectedApps() {
  const [apps, setApps] = useState<ConnectedApp[] | null>(null);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<ConnectedApp | null>(null);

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
          To add one, open a board and choose Connect AI.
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
                  {describeScope(app.boards)} ·{' '}
                  {app.scope.includes('boards:write')
                    ? 'can read and edit'
                    : 'read only'}{' '}
                  · connected {day(app.createdAt)}
                  {app.lastUsedAt ? ` · last used ${day(app.lastUsedAt)}` : ''}
                </small>
              </div>
              <div className="connected-actions">
                <button
                  className="button ghost small"
                  onClick={() => setEditing(app)}
                >
                  Boards
                </button>
                <button
                  className="button ghost small"
                  onClick={() => void disconnect(app)}
                >
                  Disconnect
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}
      {error && <p className="notice error">{error}</p>}
      {editing && (
        <ChangeBoards
          app={editing}
          onClose={() => setEditing(null)}
          onSaved={(boards) => {
            setApps((list) =>
              (list ?? []).map((item) =>
                item.grantId === editing.grantId ? { ...item, boards } : item,
              ),
            );
            setEditing(null);
          }}
        />
      )}
    </section>
  );
}

function ChangeBoards({
  app,
  onClose,
  onSaved,
}: {
  app: ConnectedApp;
  onClose: () => void;
  onSaved: (boards: BoardScope) => void;
}) {
  const [boards, setBoards] = useState<BoardScope>(app.boards);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const nothingChosen =
    !boards.all && !boards.ids.length && !boards.allowCreated;

  async function save() {
    setBusy(true);
    setError('');
    try {
      const result = await send<{ boards: BoardScope }>(
        `/connections/${encodeURIComponent(app.grantId)}/boards`,
        'PUT',
        scopeFields(boards),
      );
      onSaved(result.boards);
    } catch (caught) {
      setError((caught as Error).message);
      setBusy(false);
    }
  }

  return (
    <Modal onClose={onClose} className="connect-boards-modal">
      <p className="kicker">Connected AI app</p>
      <h2>Which boards can {app.name} use?</h2>
      <BoardPicker value={boards} onChange={setBoards} />
      {error && <p className="notice error">{error}</p>}
      <div className="modal-actions">
        <button className="button ghost" onClick={onClose}>
          Cancel
        </button>
        <button
          className="button primary"
          disabled={busy || nothingChosen}
          onClick={() => void save()}
        >
          Save
        </button>
      </div>
    </Modal>
  );
}
