import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { currentSessionKey } from './auth.js';
import {
  ALL_BOARDS,
  MAX_SCOPED_BOARDS,
  oauthStore,
  type BoardScope,
  type OAuthClient,
  type OAuthGrant,
} from './oauth-store.js';
import type { User } from './models.js';
import { store } from './store.js';

/**
 * OAuth 2.1 for AI assistants that connect over MCP (Claude, ChatGPT,
 * Cursor…). Apps register themselves, the person approves on the consent
 * page (/connect/authorize in the web app), and the app swaps the one-time
 * code (with PKCE) for a short-lived access token and a rotating refresh
 * token. Only hashes of codes and tokens are stored.
 */

export const SCOPE_READ = 'boards:read';
export const SCOPE_WRITE = 'boards:write';
const ACCESS_TTL_MS = 60 * 60 * 1000;
const REFRESH_TTL_MS = 60 * 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 10 * 60 * 1000;

const hash = (value: string) =>
  createHash('sha256').update(value).digest('base64url');
const secret = () => randomBytes(32).toString('base64url');

/** Control and text-direction characters, written as escapes on purpose. */
const HIDDEN_CHARACTERS = new RegExp(
  '[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u202a-\\u202e\\u2066-\\u2069\\ufeff]',
  'g',
);

/**
 * An app's self-chosen name, as shown on the consent page: no control or
 * text-direction characters (which can disguise a name), spaces collapsed.
 */
export function cleanClientName(name: string | undefined) {
  const cleaned = (name ?? '')
    .replace(HIDDEN_CHARACTERS, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 60);
  return cleaned || 'An AI assistant';
}

/** Where the app sends people back to, as shown on the consent page. */
function returnsTo(uri: string) {
  try {
    const url = new URL(uri);
    return url.protocol === 'https:' || url.protocol === 'http:'
      ? url.host
      : `${url.protocol.replace(/:$/, '')} app`;
  } catch {
    return '';
  }
}

/**
 * Ties the consent page's Allow to this person's session and this exact
 * request, so another page can't submit an Allow for them. It is checked,
 * and used up, when they decide.
 */
const consentToken = (
  sessionKey: string,
  params: { client_id: string; redirect_uri: string; code_challenge: string },
) =>
  hash(
    `consent|${sessionKey}|${params.client_id}|${params.redirect_uri}|${params.code_challenge}`,
  );
const sameToken = (a: string, b: string) => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Disconnects every AI app, e.g. after the password changes. */
export const revokeAppsFor = (userId: string) =>
  oauthStore.revokeAllFor(userId);

const boardChoiceSchema = {
  boards: z.enum(['all', 'chosen']).default('all'),
  board_ids: z
    .array(z.string().min(1).max(100))
    .max(MAX_SCOPED_BOARDS)
    .optional(),
  allow_created: z.boolean().optional(),
};

/** The boards a person chose, keeping only boards they are actually on. */
async function scopeFor(
  userId: string,
  choice: {
    boards: 'all' | 'chosen';
    board_ids?: string[] | undefined;
    allow_created?: boolean | undefined;
  },
): Promise<BoardScope> {
  if (choice.boards === 'all') return ALL_BOARDS;
  const theirs = new Set(
    (await store.listBoards(userId)).map((board) => board.id),
  );
  return {
    all: false,
    ids: [...new Set(choice.board_ids ?? [])].filter((id) => theirs.has(id)),
    allowCreated: choice.allow_created ?? true,
  };
}

/** The public address the request came in on, so previews work too. */
export function originOf(request: FastifyRequest) {
  const first = (value: string | string[] | undefined) =>
    (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
  const host =
    first(request.headers['x-forwarded-host']) ?? request.headers.host ?? '';
  const proto =
    first(request.headers['x-forwarded-proto']) ??
    (host.startsWith('localhost') || host.startsWith('127.')
      ? 'http'
      : 'https');
  return `${proto}://${host}`;
}

export const mcpUrl = (request: FastifyRequest) => `${originOf(request)}/mcp`;
export const resourceMetadataUrl = (request: FastifyRequest) =>
  `${originOf(request)}/.well-known/oauth-protected-resource/mcp`;

/**
 * Where an app may send people back to: https anywhere, http only to this
 * computer (Claude Code, local tools), or an app's own scheme (cursor://).
 */
function redirectAllowed(uri: string) {
  try {
    const url = new URL(uri);
    if (url.hash) return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:')
      return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return (
      /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) &&
      !['javascript:', 'data:', 'file:', 'vbscript:', 'blob:'].includes(
        url.protocol,
      )
    );
  } catch {
    return false;
  }
}

/** Exact match, except a loopback address may use any port (RFC 8252). */
function redirectMatches(client: OAuthClient, uri: string) {
  if (client.redirectUris.includes(uri)) return true;
  try {
    const asked = new URL(uri);
    if (asked.protocol !== 'http:') return false;
    return client.redirectUris.some((registered) => {
      const url = new URL(registered);
      return (
        url.protocol === 'http:' &&
        url.hostname === asked.hostname &&
        url.pathname === asked.pathname &&
        ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      );
    });
  } catch {
    return false;
  }
}

/** Read-only unless the person chose "Read and edit". */
export const canWrite = (grant: Pick<OAuthGrant, 'scope'>) =>
  grant.scope.split(' ').includes(SCOPE_WRITE);

/** The grant behind an `Authorization: Bearer` header, if it is live. */
export async function bearerGrant(request: FastifyRequest) {
  const header = request.headers.authorization ?? '';
  const match = /^Bearer\s+([A-Za-z0-9._~+/-]+=*)$/i.exec(header);
  if (!match) return undefined;
  return oauthStore.grantByToken(hash(match[1]!));
}

function cors(reply: FastifyReply) {
  reply
    .header('Access-Control-Allow-Origin', '*')
    .header('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS')
    .header(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Mcp-Protocol-Version, Mcp-Session-Id, Last-Event-ID',
    )
    .header('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id')
    .header('Access-Control-Max-Age', '86400');
}

/** Paths called by apps from anywhere, with tokens instead of cookies. */
export const isTokenPath = (url: string) =>
  url === '/mcp' ||
  url.startsWith('/mcp?') ||
  url.startsWith('/oauth/') ||
  url.startsWith('/.well-known/');

const oauthError = (
  reply: FastifyReply,
  status: number,
  error: string,
  description: string,
) => reply.code(status).send({ error, error_description: description });

type Helpers = {
  currentUser: (
    request: FastifyRequest,
    reply: FastifyReply,
  ) => Promise<User | undefined>;
  allow: (
    reply: FastifyReply,
    key: string,
    limit: number,
    windowSeconds: number,
  ) => Promise<boolean>;
  clientIp: (request: FastifyRequest) => string;
};

const authorizeSchema = z.object({
  client_id: z.string().min(1).max(100),
  redirect_uri: z.string().min(1).max(2000),
  response_type: z.literal('code').optional(),
  code_challenge: z
    .string()
    .regex(/^[A-Za-z0-9_-]{43,128}$/, 'A PKCE code challenge is required.'),
  code_challenge_method: z.literal('S256'),
  state: z.string().max(2000).optional(),
  scope: z.string().max(200).optional(),
  resource: z.string().max(2000).optional(),
});

export function registerOAuth(app: FastifyInstance, helpers: Helpers) {
  const { currentUser, allow, clientIp } = helpers;

  // Token and registration requests arrive as forms or JSON.
  app.addContentTypeParser(
    'application/x-www-form-urlencoded',
    { parseAs: 'string', bodyLimit: 64_000 },
    (_request, body, done) =>
      done(null, Object.fromEntries(new URLSearchParams(body as string))),
  );

  app.addHook('onRequest', async (request, reply) => {
    if (isTokenPath(request.url)) cors(reply);
  });
  for (const path of [
    '/mcp',
    '/oauth/register',
    '/oauth/token',
    '/oauth/revoke',
    '/.well-known/oauth-protected-resource',
    '/.well-known/oauth-protected-resource/mcp',
    '/.well-known/oauth-authorization-server',
  ])
    app.options(path, async (_request, reply) => reply.code(204).send());

  const protectedResource = async (request: FastifyRequest) => ({
    resource: mcpUrl(request),
    authorization_servers: [originOf(request)],
    scopes_supported: [SCOPE_READ, SCOPE_WRITE],
    bearer_methods_supported: ['header'],
    resource_name: 'CanvaRoom',
    resource_documentation: `${originOf(request)}/about`,
  });
  app.get('/.well-known/oauth-protected-resource', protectedResource);
  app.get('/.well-known/oauth-protected-resource/mcp', protectedResource);

  app.get('/.well-known/oauth-authorization-server', async (request) => {
    const origin = originOf(request);
    return {
      issuer: origin,
      authorization_endpoint: `${origin}/connect/authorize`,
      token_endpoint: `${origin}/oauth/token`,
      registration_endpoint: `${origin}/oauth/register`,
      revocation_endpoint: `${origin}/oauth/revoke`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: [
        'none',
        'client_secret_post',
        'client_secret_basic',
      ],
      revocation_endpoint_auth_methods_supported: ['none'],
      scopes_supported: [SCOPE_READ, SCOPE_WRITE],
      service_documentation: `${origin}/about`,
    };
  });

  // ---- Dynamic client registration (RFC 7591) ----
  app.post('/oauth/register', async (request, reply) => {
    if (!(await allow(reply, `oauth-register:${clientIp(request)}`, 20, 3600)))
      return;
    const body = z
      .object({
        redirect_uris: z.array(z.string().max(2000)).min(1).max(10),
        client_name: z.string().trim().max(100).optional(),
        token_endpoint_auth_method: z
          .enum(['none', 'client_secret_post', 'client_secret_basic'])
          .optional(),
      })
      .safeParse(request.body);
    if (!body.success)
      return oauthError(
        reply,
        400,
        'invalid_client_metadata',
        'redirect_uris is required.',
      );
    const bad = body.data.redirect_uris.find((uri) => !redirectAllowed(uri));
    if (bad)
      return oauthError(
        reply,
        400,
        'invalid_redirect_uri',
        `This redirect address isn't allowed: ${bad}`,
      );
    const method = body.data.token_endpoint_auth_method ?? 'none';
    const clientSecret = method === 'none' ? undefined : secret();
    const client: OAuthClient = {
      id: randomUUID(),
      name: cleanClientName(body.data.client_name),
      redirectUris: body.data.redirect_uris,
      ...(clientSecret ? { secretHash: hash(clientSecret) } : {}),
    };
    await oauthStore.createClient(client);
    return reply.code(201).send({
      client_id: client.id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: client.name,
      redirect_uris: client.redirectUris,
      token_endpoint_auth_method: method,
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...(clientSecret
        ? { client_secret: clientSecret, client_secret_expires_at: 0 }
        : {}),
    });
  });

  // ---- Consent page support (cookie session, same-origin) ----

  /** Who is asking, for the consent page; never redirects anywhere itself. */
  app.get('/api/oauth/client', async (request, reply) => {
    const query = z
      .object({
        client_id: z.string().max(100),
        redirect_uri: z.string().max(2000),
        code_challenge: z.string().max(128).optional(),
      })
      .safeParse(request.query);
    if (!query.success)
      return reply.code(400).send({ error: 'This link is incomplete.' });
    const client = await oauthStore.getClient(query.data.client_id);
    if (
      !client ||
      !redirectAllowed(query.data.redirect_uri) ||
      !redirectMatches(client, query.data.redirect_uri)
    )
      return reply.code(400).send({
        error:
          'This connection link is not valid. Start again from your AI app.',
      });
    const session = currentSessionKey(request.raw);
    return {
      name: client.name,
      returnsTo: returnsTo(query.data.redirect_uri),
      ...(session && query.data.code_challenge
        ? {
            consentToken: consentToken(session, {
              client_id: client.id,
              redirect_uri: query.data.redirect_uri,
              code_challenge: query.data.code_challenge,
            }),
          }
        : {}),
    };
  });

  app.post('/api/oauth/authorize', async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    if (!(await allow(reply, `oauth-authorize:${user.id}`, 30, 600))) return;
    const body = authorizeSchema
      .extend({
        access: z.enum(['edit', 'read']),
        decision: z.enum(['allow', 'deny']),
        consent_token: z.string().max(100),
        ...boardChoiceSchema,
      })
      .safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({
        error:
          body.error.issues[0]?.message ??
          'This connection link is not valid. Start again from your AI app.',
      });
    const params = body.data;
    const client = await oauthStore.getClient(params.client_id);
    if (
      !client ||
      !redirectAllowed(params.redirect_uri) ||
      !redirectMatches(client, params.redirect_uri)
    )
      return reply.code(400).send({
        error:
          'This connection link is not valid. Start again from your AI app.',
      });
    // The Allow must come from the consent page this session opened, once.
    const session = currentSessionKey(request.raw);
    if (
      !session ||
      !sameToken(params.consent_token, consentToken(session, params)) ||
      (await store.hit(`oauth-consent:${params.consent_token}`, 3600)) > 1
    )
      return reply.code(400).send({
        error:
          'This page has expired. Start connecting again from your AI app.',
      });
    // Tokens are only for this site's MCP server (RFC 8707).
    if (params.resource) {
      let ours = false;
      try {
        ours = new URL(params.resource).origin === originOf(request);
      } catch {
        ours = false;
      }
      if (!ours)
        return reply.code(400).send({
          error:
            'This connection link is for a different site. Start again from your AI app.',
        });
    }
    const back = new URL(params.redirect_uri);
    if (params.state) back.searchParams.set('state', params.state);
    back.searchParams.set('iss', originOf(request));
    if (params.decision === 'deny') {
      back.searchParams.set('error', 'access_denied');
      return { redirect: back.toString() };
    }
    if (user.guest)
      return reply.code(403).send({
        error: 'Sign in with a CanvaRoom account to connect an AI app.',
      });
    const code = secret();
    await oauthStore.createCode({
      codeHash: hash(code),
      clientId: client.id,
      userId: user.id,
      redirectUri: params.redirect_uri,
      codeChallenge: params.code_challenge,
      scope:
        params.access === 'edit' ? `${SCOPE_READ} ${SCOPE_WRITE}` : SCOPE_READ,
      boards: await scopeFor(user.id, params),
      ...(params.resource ? { resource: params.resource } : {}),
      expiresAt: Date.now() + CODE_TTL_MS,
    });
    back.searchParams.set('code', code);
    return { redirect: back.toString() };
  });

  // ---- Tokens ----

  /** Checks the client's secret when it registered as a confidential one. */
  function clientAuthenticated(
    request: FastifyRequest,
    client: OAuthClient,
    body: Record<string, unknown>,
  ) {
    if (!client.secretHash) return true;
    let given =
      typeof body.client_secret === 'string' ? body.client_secret : '';
    const basic = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? '');
    if (basic) {
      const decoded = Buffer.from(basic[1]!, 'base64').toString();
      given = decodeURIComponent(decoded.slice(decoded.indexOf(':') + 1));
    }
    const expected = Buffer.from(client.secretHash);
    const actual = Buffer.from(hash(given));
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  function clientIdOf(request: FastifyRequest, body: Record<string, unknown>) {
    if (typeof body.client_id === 'string') return body.client_id;
    const basic = /^Basic\s+(.+)$/i.exec(request.headers.authorization ?? '');
    if (!basic) return undefined;
    const decoded = Buffer.from(basic[1]!, 'base64').toString();
    return decodeURIComponent(decoded.slice(0, decoded.indexOf(':')));
  }

  async function issue(grant: OAuthGrant, refreshToken: string) {
    const accessToken = secret();
    await oauthStore.createToken(
      hash(accessToken),
      grant.id,
      Date.now() + ACCESS_TTL_MS,
    );
    return {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refreshToken,
      scope: grant.scope,
    };
  }

  app.post('/oauth/token', async (request, reply) => {
    if (!(await allow(reply, `oauth-token:${clientIp(request)}`, 60, 600)))
      return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    const clientId = clientIdOf(request, body);
    const client = clientId ? await oauthStore.getClient(clientId) : undefined;
    if (!client || !clientAuthenticated(request, client, body))
      return oauthError(reply, 401, 'invalid_client', 'Unknown app.');

    if (body.grant_type === 'authorization_code') {
      const code =
        typeof body.code === 'string'
          ? await oauthStore.takeCode(hash(body.code))
          : undefined;
      const verifier =
        typeof body.code_verifier === 'string' ? body.code_verifier : '';
      if (
        !code ||
        code.clientId !== client.id ||
        code.expiresAt < Date.now() ||
        code.redirectUri !== body.redirect_uri ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        hash(verifier) !== code.codeChallenge
      )
        return oauthError(
          reply,
          400,
          'invalid_grant',
          'The code is invalid or has expired.',
        );
      const refreshToken = secret();
      const grant: OAuthGrant = {
        id: randomUUID(),
        clientId: client.id,
        userId: code.userId,
        scope: code.scope,
        boards: code.boards,
        refreshHash: hash(refreshToken),
        refreshExpiresAt: Date.now() + REFRESH_TTL_MS,
        createdAt: Date.now(),
      };
      await oauthStore.createGrant(grant);
      return issue(grant, refreshToken);
    }

    if (body.grant_type === 'refresh_token') {
      const given =
        typeof body.refresh_token === 'string' ? hash(body.refresh_token) : '';
      const found = given ? await oauthStore.findRefresh(given) : undefined;
      // An old refresh token coming back means a copy is in someone else's
      // hands: end the whole connection, so neither copy works any more.
      if (found?.reused) {
        await oauthStore.revokeGrant(found.grant.userId, found.grant.id);
        return oauthError(
          reply,
          400,
          'invalid_grant',
          'Please connect CanvaRoom again.',
        );
      }
      const grant = found?.grant;
      if (
        !grant ||
        grant.clientId !== client.id ||
        grant.refreshExpiresAt < Date.now()
      )
        return oauthError(
          reply,
          400,
          'invalid_grant',
          'Please connect CanvaRoom again.',
        );
      const refreshToken = secret();
      const rotated = await oauthStore.rotateRefresh(
        grant.id,
        given,
        hash(refreshToken),
        Date.now() + REFRESH_TTL_MS,
      );
      if (!rotated)
        return oauthError(
          reply,
          400,
          'invalid_grant',
          'Please connect CanvaRoom again.',
        );
      return issue(grant, refreshToken);
    }

    return oauthError(
      reply,
      400,
      'unsupported_grant_type',
      'Use authorization_code or refresh_token.',
    );
  });

  app.post('/oauth/revoke', async (request, reply) => {
    if (!(await allow(reply, `oauth-revoke:${clientIp(request)}`, 60, 600)))
      return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.token === 'string' && body.token.length <= 200) {
      // Either kind of token ends the connection it belongs to.
      const found = await oauthStore.findRefresh(hash(body.token));
      const owner = found
        ? { grantId: found.grant.id, userId: found.grant.userId }
        : await oauthStore.tokenOwner(hash(body.token));
      if (owner) await oauthStore.revokeGrant(owner.userId, owner.grantId);
    }
    // RFC 7009: the answer is the same whether or not the token existed.
    return reply.code(200).send({});
  });

  // ---- Connected apps, for the profile page ----

  app.get('/api/connections', async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    return oauthStore.listApps(user.id);
  });

  /** Changes which boards a connected app may use. */
  app.put('/api/connections/:grantId/boards', async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    const { grantId } = request.params as { grantId: string };
    const body = z.object(boardChoiceSchema).safeParse(request.body);
    if (!body.success)
      return reply.code(400).send({ error: 'Choose which boards to allow.' });
    const boards = await scopeFor(user.id, body.data);
    if (!(await oauthStore.setBoards(user.id, grantId, boards)))
      return reply.code(404).send({ error: 'That connection was not found.' });
    return { boards };
  });

  app.delete('/api/connections/:grantId', async (request, reply) => {
    const user = await currentUser(request, reply);
    if (!user) return;
    const { grantId } = request.params as { grantId: string };
    if (!(await oauthStore.revokeGrant(user.id, grantId)))
      return reply.code(404).send({ error: 'That connection was not found.' });
    return reply.code(204).send();
  });
}
