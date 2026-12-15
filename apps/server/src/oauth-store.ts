import type pg from 'pg';
import { PostgresStore } from './pg-store.js';
import { store } from './store.js';

/** An app (Claude, Cursor…) that registered itself to ask for access. */
export type OAuthClient = {
  id: string;
  name: string;
  redirectUris: string[];
  secretHash?: string;
};

/**
 * Which boards a connection may use: every board the person is on (now and
 * later), or only the boards they chose, plus, if they allowed it, boards
 * the app itself creates.
 */
export type BoardScope =
  { all: true } | { all: false; ids: string[]; allowCreated: boolean };
export const ALL_BOARDS: BoardScope = { all: true };
/** The most boards one connection can be limited to. */
export const MAX_SCOPED_BOARDS = 1000;

/** Reads a stored scope; anything unexpected means every board. */
export function boardScopeOf(value: unknown): BoardScope {
  if (!value || typeof value !== 'object') return ALL_BOARDS;
  const scope = value as Record<string, unknown>;
  if (scope.all !== false) return ALL_BOARDS;
  return {
    all: false,
    ids: Array.isArray(scope.ids)
      ? scope.ids.filter((id): id is string => typeof id === 'string')
      : [],
    allowCreated: scope.allowCreated === true,
  };
}

/** A one-time code from the consent page, swapped for tokens. */
export type OAuthCode = {
  codeHash: string;
  clientId: string;
  userId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  boards: BoardScope;
  resource?: string;
  expiresAt: number;
};

/** One person's "Allow" for one app. Revoking it ends all its tokens. */
export type OAuthGrant = {
  id: string;
  clientId: string;
  userId: string;
  scope: string;
  boards: BoardScope;
  refreshHash: string;
  refreshExpiresAt: number;
  createdAt: number;
  lastUsedAt?: number;
};

export type ConnectedApp = {
  grantId: string;
  name: string;
  scope: string;
  boards: BoardScope;
  createdAt: string;
  lastUsedAt: string | null;
};

export interface OAuthStore {
  createClient(client: OAuthClient): Promise<void>;
  getClient(id: string): Promise<OAuthClient | undefined>;
  createCode(code: OAuthCode): Promise<void>;
  /** Returns the code once and deletes it, so it can't be used twice. */
  takeCode(codeHash: string): Promise<OAuthCode | undefined>;
  createGrant(grant: OAuthGrant): Promise<void>;
  /**
   * The grant a refresh token belongs to. `reused` means the token was
   * already swapped for a newer one, so someone else may hold it.
   */
  findRefresh(
    refreshHash: string,
  ): Promise<{ grant: OAuthGrant; reused: boolean } | undefined>;
  /** Swaps the refresh token; false if it was already used. */
  rotateRefresh(
    grantId: string,
    previousHash: string,
    nextHash: string,
    expiresAt: number,
  ): Promise<boolean>;
  createToken(
    tokenHash: string,
    grantId: string,
    expiresAt: number,
  ): Promise<void>;
  /** The grant behind a live access token, marking it used. */
  grantByToken(tokenHash: string): Promise<OAuthGrant | undefined>;
  /** The grant an access token belongs to, live or expired (for revoking). */
  tokenOwner(
    tokenHash: string,
  ): Promise<{ grantId: string; userId: string } | undefined>;
  listApps(userId: string): Promise<ConnectedApp[]>;
  revokeGrant(userId: string, grantId: string): Promise<boolean>;
  /** Disconnects every app, e.g. after a password change. */
  revokeAllFor(userId: string): Promise<void>;
  setBoards(
    userId: string,
    grantId: string,
    boards: BoardScope,
  ): Promise<boolean>;
  /** Adds a board the app created to a grant limited to chosen boards. */
  addBoard(grantId: string, boardId: string): Promise<void>;
}

type GrantRow = {
  id: string;
  client_id: string;
  user_id: string;
  scope: string;
  board_scope: unknown;
  refresh_hash: string;
  refresh_expires_at: Date;
  created_at: Date;
  last_used_at: Date | null;
};
const grantOf = (row: GrantRow): OAuthGrant => ({
  id: row.id,
  clientId: row.client_id,
  userId: row.user_id,
  scope: row.scope,
  boards: boardScopeOf(row.board_scope),
  refreshHash: row.refresh_hash,
  refreshExpiresAt: row.refresh_expires_at.getTime(),
  createdAt: row.created_at.getTime(),
  ...(row.last_used_at ? { lastUsedAt: row.last_used_at.getTime() } : {}),
});

class PostgresOAuthStore implements OAuthStore {
  constructor(private readonly pool: pg.Pool) {}

  async createClient(client: OAuthClient) {
    await this.pool.query(
      `INSERT INTO oauth_clients (id, name, redirect_uris, secret_hash) VALUES ($1, $2, $3::jsonb, $4)`,
      [
        client.id,
        client.name,
        JSON.stringify(client.redirectUris),
        client.secretHash ?? null,
      ],
    );
  }

  async getClient(id: string) {
    const { rows } = await this.pool.query<{
      id: string;
      name: string;
      redirect_uris: string[];
      secret_hash: string | null;
    }>(`SELECT * FROM oauth_clients WHERE id = $1`, [id]);
    const row = rows[0];
    return row
      ? {
          id: row.id,
          name: row.name,
          redirectUris: row.redirect_uris,
          ...(row.secret_hash ? { secretHash: row.secret_hash } : {}),
        }
      : undefined;
  }

  async createCode(code: OAuthCode) {
    await this.pool.query(
      `INSERT INTO oauth_codes (code_hash, client_id, user_id, redirect_uri, code_challenge, scope, resource, expires_at, board_scope)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb)`,
      [
        code.codeHash,
        code.clientId,
        code.userId,
        code.redirectUri,
        code.codeChallenge,
        code.scope,
        code.resource ?? null,
        new Date(code.expiresAt),
        JSON.stringify(code.boards),
      ],
    );
    // Old, unused codes are cleared as new ones arrive.
    await this.pool.query(`DELETE FROM oauth_codes WHERE expires_at < now()`);
  }

  async takeCode(codeHash: string) {
    const { rows } = await this.pool.query<{
      client_id: string;
      user_id: string;
      redirect_uri: string;
      code_challenge: string;
      scope: string;
      resource: string | null;
      expires_at: Date;
      board_scope: unknown;
    }>(`DELETE FROM oauth_codes WHERE code_hash = $1 RETURNING *`, [codeHash]);
    const row = rows[0];
    return row
      ? {
          codeHash,
          clientId: row.client_id,
          userId: row.user_id,
          redirectUri: row.redirect_uri,
          codeChallenge: row.code_challenge,
          scope: row.scope,
          boards: boardScopeOf(row.board_scope),
          ...(row.resource ? { resource: row.resource } : {}),
          expiresAt: row.expires_at.getTime(),
        }
      : undefined;
  }

  async createGrant(grant: OAuthGrant) {
    await this.pool.query(
      `INSERT INTO oauth_grants (id, client_id, user_id, scope, refresh_hash, refresh_expires_at, created_at, board_scope)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        grant.id,
        grant.clientId,
        grant.userId,
        grant.scope,
        grant.refreshHash,
        new Date(grant.refreshExpiresAt),
        new Date(grant.createdAt),
        JSON.stringify(grant.boards),
      ],
    );
  }

  async findRefresh(refreshHash: string) {
    const { rows } = await this.pool.query<
      GrantRow & { previous_refresh_hash: string | null }
    >(
      `SELECT * FROM oauth_grants
        WHERE refresh_hash = $1 OR previous_refresh_hash = $1
        LIMIT 1`,
      [refreshHash],
    );
    const row = rows[0];
    return row
      ? { grant: grantOf(row), reused: row.refresh_hash !== refreshHash }
      : undefined;
  }

  async rotateRefresh(
    grantId: string,
    previousHash: string,
    nextHash: string,
    expiresAt: number,
  ) {
    const { rowCount } = await this.pool.query(
      `UPDATE oauth_grants
          SET refresh_hash = $3, refresh_expires_at = $4,
              previous_refresh_hash = $2
        WHERE id = $1 AND refresh_hash = $2`,
      [grantId, previousHash, nextHash, new Date(expiresAt)],
    );
    return rowCount === 1;
  }

  async createToken(tokenHash: string, grantId: string, expiresAt: number) {
    await this.pool.query(
      `INSERT INTO oauth_tokens (token_hash, grant_id, expires_at) VALUES ($1, $2, $3)`,
      [tokenHash, grantId, new Date(expiresAt)],
    );
    await this.pool.query(
      `DELETE FROM oauth_tokens WHERE grant_id = $1 AND expires_at < now()`,
      [grantId],
    );
  }

  async grantByToken(tokenHash: string) {
    const { rows } = await this.pool.query<GrantRow>(
      `UPDATE oauth_grants g SET last_used_at = now()
         FROM oauth_tokens t
        WHERE t.token_hash = $1 AND t.expires_at > now() AND g.id = t.grant_id
       RETURNING g.*`,
      [tokenHash],
    );
    return rows[0] ? grantOf(rows[0]) : undefined;
  }

  async tokenOwner(tokenHash: string) {
    const { rows } = await this.pool.query<{ id: string; user_id: string }>(
      `SELECT g.id, g.user_id FROM oauth_tokens t
         JOIN oauth_grants g ON g.id = t.grant_id
        WHERE t.token_hash = $1`,
      [tokenHash],
    );
    return rows[0]
      ? { grantId: rows[0].id, userId: rows[0].user_id }
      : undefined;
  }

  async listApps(userId: string) {
    const { rows } = await this.pool.query<{
      id: string;
      name: string;
      scope: string;
      board_scope: unknown;
      created_at: Date;
      last_used_at: Date | null;
    }>(
      `SELECT g.id, c.name, g.scope, g.board_scope, g.created_at, g.last_used_at
         FROM oauth_grants g JOIN oauth_clients c ON c.id = g.client_id
        WHERE g.user_id = $1 ORDER BY g.created_at DESC`,
      [userId],
    );
    return rows.map((row) => ({
      grantId: row.id,
      name: row.name,
      scope: row.scope,
      boards: boardScopeOf(row.board_scope),
      createdAt: row.created_at.toISOString(),
      lastUsedAt: row.last_used_at?.toISOString() ?? null,
    }));
  }

  async revokeGrant(userId: string, grantId: string) {
    const { rowCount } = await this.pool.query(
      `DELETE FROM oauth_grants WHERE id = $1 AND user_id = $2`,
      [grantId, userId],
    );
    return rowCount === 1;
  }

  async revokeAllFor(userId: string) {
    await this.pool.query(`DELETE FROM oauth_grants WHERE user_id = $1`, [
      userId,
    ]);
  }

  async setBoards(userId: string, grantId: string, boards: BoardScope) {
    const { rowCount } = await this.pool.query(
      `UPDATE oauth_grants SET board_scope = $3::jsonb
        WHERE id = $1 AND user_id = $2`,
      [grantId, userId, JSON.stringify(boards)],
    );
    return rowCount === 1;
  }

  async addBoard(grantId: string, boardId: string) {
    await this.pool.query(
      `UPDATE oauth_grants
          SET board_scope = jsonb_set(
                board_scope, '{ids}',
                COALESCE(board_scope->'ids', '[]'::jsonb) || to_jsonb($2::text))
        WHERE id = $1 AND board_scope->>'all' = 'false'
          AND NOT COALESCE(board_scope->'ids', '[]'::jsonb) ? $2`,
      [grantId, boardId],
    );
  }
}

/** For local development without a database. Nothing survives a restart. */
class MemoryOAuthStore implements OAuthStore {
  private clients = new Map<string, OAuthClient>();
  private codes = new Map<string, OAuthCode>();
  private grants = new Map<
    string,
    OAuthGrant & { previousRefreshHash?: string }
  >();
  private tokens = new Map<string, { grantId: string; expiresAt: number }>();

  async createClient(client: OAuthClient) {
    this.clients.set(client.id, client);
  }
  async getClient(id: string) {
    return this.clients.get(id);
  }
  async createCode(code: OAuthCode) {
    this.codes.set(code.codeHash, code);
  }
  async takeCode(codeHash: string) {
    const code = this.codes.get(codeHash);
    this.codes.delete(codeHash);
    return code;
  }
  async createGrant(grant: OAuthGrant) {
    this.grants.set(grant.id, { ...grant });
  }
  async findRefresh(refreshHash: string) {
    for (const grant of this.grants.values()) {
      if (grant.refreshHash === refreshHash)
        return { grant: { ...grant }, reused: false };
      if (grant.previousRefreshHash === refreshHash)
        return { grant: { ...grant }, reused: true };
    }
    return undefined;
  }
  async rotateRefresh(
    grantId: string,
    previousHash: string,
    nextHash: string,
    expiresAt: number,
  ) {
    const grant = this.grants.get(grantId);
    if (!grant || grant.refreshHash !== previousHash) return false;
    grant.previousRefreshHash = previousHash;
    grant.refreshHash = nextHash;
    grant.refreshExpiresAt = expiresAt;
    return true;
  }
  async createToken(tokenHash: string, grantId: string, expiresAt: number) {
    this.tokens.set(tokenHash, { grantId, expiresAt });
  }
  async grantByToken(tokenHash: string) {
    const token = this.tokens.get(tokenHash);
    if (!token || token.expiresAt <= Date.now()) return undefined;
    const grant = this.grants.get(token.grantId);
    if (!grant) return undefined;
    grant.lastUsedAt = Date.now();
    return { ...grant };
  }
  async tokenOwner(tokenHash: string) {
    const token = this.tokens.get(tokenHash);
    const grant = token && this.grants.get(token.grantId);
    return grant ? { grantId: grant.id, userId: grant.userId } : undefined;
  }
  async listApps(userId: string) {
    return [...this.grants.values()]
      .filter((grant) => grant.userId === userId)
      .map((grant) => ({
        grantId: grant.id,
        name: this.clients.get(grant.clientId)?.name ?? 'App',
        scope: grant.scope,
        boards: grant.boards,
        createdAt: new Date(grant.createdAt).toISOString(),
        lastUsedAt: grant.lastUsedAt
          ? new Date(grant.lastUsedAt).toISOString()
          : null,
      }));
  }
  async revokeGrant(userId: string, grantId: string) {
    const grant = this.grants.get(grantId);
    if (grant?.userId !== userId) return false;
    this.grants.delete(grantId);
    for (const [hash, token] of this.tokens)
      if (token.grantId === grantId) this.tokens.delete(hash);
    return true;
  }
  async revokeAllFor(userId: string) {
    for (const grant of [...this.grants.values()])
      if (grant.userId === userId) await this.revokeGrant(userId, grant.id);
  }
  async setBoards(userId: string, grantId: string, boards: BoardScope) {
    const grant = this.grants.get(grantId);
    if (grant?.userId !== userId) return false;
    grant.boards = boards;
    return true;
  }
  async addBoard(grantId: string, boardId: string) {
    const grant = this.grants.get(grantId);
    if (!grant || grant.boards.all || grant.boards.ids.includes(boardId))
      return;
    grant.boards = { ...grant.boards, ids: [...grant.boards.ids, boardId] };
  }
}

export const oauthStore: OAuthStore =
  store instanceof PostgresStore
    ? new PostgresOAuthStore(store.pool)
    : new MemoryOAuthStore();
