'use client';

import { useEffect, useId, useState } from 'react';
import { api, type BoardListItem } from '../lib/api';
import { Icon } from './icons';

/** Which boards an AI app may use, as the server stores it. */
export type BoardScope =
  { all: true } | { all: false; ids: string[]; allowCreated: boolean };

/** The request fields for a board choice. */
export const scopeFields = (scope: BoardScope) =>
  scope.all
    ? { boards: 'all' as const }
    : {
        boards: 'chosen' as const,
        board_ids: scope.ids,
        allow_created: scope.allowCreated,
      };

/** "All boards" or "3 boards", for lists of connected apps. */
export function describeScope(scope: BoardScope) {
  if (scope.all) return 'All boards';
  const count = scope.ids.length;
  const boards = count === 1 ? '1 board' : `${count} boards`;
  return scope.allowCreated ? `${boards} + ones it creates` : boards;
}

/**
 * Lets someone choose what an AI app may use: every board (now and later),
 * or only boards they tick, optionally plus boards the app creates.
 */
export function BoardPicker({
  value,
  onChange,
}: {
  value: BoardScope;
  onChange: (scope: BoardScope) => void;
}) {
  const name = useId();
  const [boards, setBoards] = useState<BoardListItem[] | null>(null);
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');

  const chosen = !value.all;
  useEffect(() => {
    if (!chosen || boards) return;
    api<BoardListItem[]>('/boards')
      .then((list) =>
        setBoards(
          [...list].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
        ),
      )
      .catch((caught: Error) => setError(caught.message));
  }, [chosen, boards]);

  const ids = value.all ? [] : value.ids;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  const shown = (boards ?? []).filter((board) =>
    words.every((word) => board.title.toLowerCase().includes(word)),
  );
  const toggle = (id: string) =>
    !value.all &&
    onChange({
      ...value,
      ids: ids.includes(id) ? ids.filter((item) => item !== id) : [...ids, id],
    });

  return (
    <div className="board-picker">
      <div className="consent-choices" role="radiogroup" aria-label="Boards">
        <label className="consent-choice">
          <input
            type="radio"
            name={name}
            checked={value.all}
            onChange={() => onChange({ all: true })}
          />
          <b>All my boards, including new ones</b>
          <span>Every board you’re on now, and ones you add later.</span>
        </label>
        <label className="consent-choice">
          <input
            type="radio"
            name={name}
            checked={!value.all}
            onChange={() =>
              onChange({ all: false, ids: [], allowCreated: true })
            }
          />
          <b>Only boards I choose</b>
          <span>Pick the boards it can see. It can’t open any others.</span>
        </label>
      </div>

      {!value.all && (
        <div className="board-picker-list">
          <label className="board-picker-search">
            <Icon name="search" size={16} />
            <span className="visually-hidden">Search your boards</span>
            <input
              type="search"
              placeholder="Search your boards"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          {error && <p className="notice error">{error}</p>}
          {!boards && !error && <span className="loader" />}
          {boards && !boards.length && (
            <p className="board-picker-empty">You don’t have any boards yet.</p>
          )}
          {boards && boards.length > 0 && (
            <ul>
              {shown.map((board) => (
                <li key={board.id}>
                  <label>
                    <input
                      type="checkbox"
                      checked={ids.includes(board.id)}
                      onChange={() => toggle(board.id)}
                    />
                    <span>{board.title}</span>
                  </label>
                </li>
              ))}
              {!shown.length && (
                <li className="board-picker-empty">No boards match.</li>
              )}
            </ul>
          )}
          <p className="board-picker-count" aria-live="polite">
            {ids.length === 1
              ? '1 board chosen'
              : `${ids.length} boards chosen`}
          </p>
          <label className="board-picker-toggle">
            <input
              type="checkbox"
              checked={value.allowCreated}
              onChange={(event) =>
                onChange({ ...value, allowCreated: event.target.checked })
              }
            />
            <span>
              <b>Also allow boards the app creates</b>
              <small>
                If it makes a new board for you, it can keep working on it.
              </small>
            </span>
          </label>
        </div>
      )}
    </div>
  );
}
