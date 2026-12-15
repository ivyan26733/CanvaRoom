// The AI-app connection end to end: registration, the consent page's
// Allow, PKCE, refresh-token rotation, revocation, read-only access and
// per-board access. Runs the real routes on the in-memory store; never
// point these at production.
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';

process.env.DATABASE_URL = '';
process.env.REDIS_URL = '';
process.env.KV_URL = '';
const { default: Fastify } = await import('fastify');
const { registerOAuth, registerMcp, cleanClientName, revokeAppsFor } =
  await Promise.all([import('../src/oauth.js'), import('../src/mcp.js')]).then(
    ([oauth, mcp]) => ({ ...oauth, ...mcp }),
  );
const { store } = await import('../src/store.js');
const { newBoardMeta } = await import('../src/boards.js');
const { publicUser } = await import('../src/auth.js');
type User = import('../src/models.js').User;

// ---- A small app with just the connector's routes ----

const sessions = new Map<string, User>();
let ipCounter = 0;
const app = Fastify();
registerOAuth(app, {
  currentUser: async (request, reply) => {
    const token = /cb_session=([^;]+)/.exec(request.headers.cookie ?? '')?.[1];
    const user = token ? sessions.get(decodeURIComponent(token)) : undefined;
    if (!user) reply.code(401).send({ error: 'Please sign in to continue.' });
    return user;
  },
  allow: async (reply, key, limit, windowSeconds) => {
    if ((await store.hit(key, windowSeconds)) <= limit) return true;
    reply.code(429).send({ error: 'Too many attempts.' });
    return false;
  },
  // Each test run gets its own address so rate limits don't carry over.
  clientIp: () => `10.0.0.${ipCounter}`,
});
registerMcp(
  app,
  async (reply, key, limit, windowSeconds) => {
    if ((await store.hit(key, windowSeconds)) <= limit) return true;
    reply.code(429).send({ error: 'Too many attempts.' });
    return false;
  },
  () => `10.0.0.${ipCounter}`,
);
await app.ready();

let sequence = 0;
async function person() {
  const id = `oauth-test-${Date.now().toString(36)}-${sequence++}`;
  await store.createAccount({
    id,
    email: `${id}@test.invalid`,
    name: 'Student',
    color: '#2d5bff',
    createdAt: new Date().toISOString(),
    passwordHash: 'test-only',
    emailVerified: true,
  });
  const user = publicUser((await store.getAccount(id))!);
  const cookie = randomBytes(16).toString('hex');
  sessions.set(cookie, user);
  return { user, cookie: `cb_session=${cookie}` };
}
async function boardFor(user: User, title: string) {
  const meta = newBoardMeta(user, title, 0);
  await store.createBoard(meta, []);
  return meta.id;
}

const REDIRECT = 'https://claude.example/api/mcp/auth_callback';
const pkce = () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
};

async function register(name = 'Claude', redirect = REDIRECT) {
  const response = await app.inject({
    method: 'POST',
    url: '/oauth/register',
    payload: { redirect_uris: [redirect], client_name: name },
  });
  return { status: response.statusCode, body: response.json() };
}

async function consentToken(
  clientId: string,
  challenge: string,
  cookie: string,
) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/oauth/client?client_id=${clientId}&redirect_uri=${encodeURIComponent(REDIRECT)}&code_challenge=${challenge}`,
    headers: { cookie },
  });
  return response.json() as {
    name: string;
    returnsTo: string;
    consentToken?: string;
  };
}

type Choice = {
  access?: 'edit' | 'read';
  boards?: 'all' | 'chosen';
  board_ids?: string[];
  allow_created?: boolean;
  resource?: string;
};
async function authorize(
  clientId: string,
  challenge: string,
  cookie: string,
  token: string | undefined,
  choice: Choice = {},
) {
  return app.inject({
    method: 'POST',
    url: '/api/oauth/authorize',
    headers: { cookie },
    payload: {
      client_id: clientId,
      redirect_uri: REDIRECT,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'xyz',
      decision: 'allow',
      access: choice.access ?? 'edit',
      consent_token: token ?? '',
      ...choice,
    },
  });
}

async function exchange(clientId: string, code: string, verifier: string) {
  return app.inject({
    method: 'POST',
    url: '/oauth/token',
    payload: {
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
    },
  });
}

/** Registers an app and walks the whole consent flow; returns its tokens. */
async function connect(cookie: string, choice: Choice = {}) {
  const { body: client } = await register();
  const { verifier, challenge } = pkce();
  const { consentToken: token } = await consentToken(
    client.client_id,
    challenge,
    cookie,
  );
  const allowed = await authorize(
    client.client_id,
    challenge,
    cookie,
    token,
    choice,
  );
  assert.equal(allowed.statusCode, 200, allowed.body);
  const code = new URL(allowed.json().redirect).searchParams.get('code')!;
  const tokens = await exchange(client.client_id, code, verifier);
  assert.equal(tokens.statusCode, 200, tokens.body);
  return { clientId: client.client_id as string, ...tokens.json() } as {
    clientId: string;
    access_token: string;
    refresh_token: string;
  };
}

let rpcId = 0;
async function mcp(accessToken: string, method: string, params: object = {}) {
  const response = await app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      authorization: `Bearer ${accessToken}`,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
    },
    payload: { jsonrpc: '2.0', id: ++rpcId, method, params },
  });
  return {
    status: response.statusCode,
    body: response.body ? response.json() : undefined,
  };
}
const callTool = async (
  accessToken: string,
  name: string,
  args: object = {},
) => {
  const { status, body } = await mcp(accessToken, 'tools/call', {
    name,
    arguments: args,
  });
  assert.equal(status, 200);
  return {
    text: body.result.content[0].text as string,
    isError: Boolean(body.result.isError),
  };
};

describe('connecting an AI app', () => {
  test('a full connection reads boards', async () => {
    ipCounter++;
    const { user, cookie } = await person();
    await boardFor(user, 'Biology revision');
    const tokens = await connect(cookie);
    const listed = await callTool(tokens.access_token, 'list_boards');
    assert.match(listed.text, /Biology revision/);
  });

  test('Allow needs the consent page’s one-time token from the same session', async () => {
    ipCounter++;
    const a = await person();
    const b = await person();
    const { body: client } = await register();
    const { challenge } = pkce();
    // No token, a made-up token, and another person's token are all refused.
    assert.equal(
      (await authorize(client.client_id, challenge, a.cookie, undefined))
        .statusCode,
      400,
    );
    assert.equal(
      (await authorize(client.client_id, challenge, a.cookie, 'x'.repeat(43)))
        .statusCode,
      400,
    );
    const { consentToken: theirs } = await consentToken(
      client.client_id,
      challenge,
      b.cookie,
    );
    assert.equal(
      (await authorize(client.client_id, challenge, a.cookie, theirs))
        .statusCode,
      400,
    );
    // The right one works once only.
    const { consentToken: mine } = await consentToken(
      client.client_id,
      challenge,
      a.cookie,
    );
    assert.equal(
      (await authorize(client.client_id, challenge, a.cookie, mine)).statusCode,
      200,
    );
    assert.equal(
      (await authorize(client.client_id, challenge, a.cookie, mine)).statusCode,
      400,
    );
  });

  test('codes need the PKCE verifier, the same redirect, and work once', async () => {
    ipCounter++;
    const { cookie } = await person();
    const { body: client } = await register();
    const { verifier, challenge } = pkce();
    const { consentToken: token } = await consentToken(
      client.client_id,
      challenge,
      cookie,
    );
    const allowed = await authorize(client.client_id, challenge, cookie, token);
    const code = new URL(allowed.json().redirect).searchParams.get('code')!;
    const wrong = await exchange(client.client_id, code, pkce().verifier);
    assert.equal(wrong.statusCode, 400);
    // A failed try used the code up as well.
    const again = await exchange(client.client_id, code, verifier);
    assert.equal(again.statusCode, 400);
  });

  test('redirects must be registered exactly; script links are refused', async () => {
    ipCounter++;
    assert.equal((await register('x', 'javascript:alert(1)')).status, 400);
    assert.equal((await register('x', 'http://evil.example/cb')).status, 400);
    const { cookie } = await person();
    const { body: client } = await register();
    const { challenge } = pkce();
    const response = await app.inject({
      method: 'GET',
      url: `/api/oauth/client?client_id=${client.client_id}&redirect_uri=${encodeURIComponent(`${REDIRECT}/../steal`)}&code_challenge=${challenge}`,
      headers: { cookie },
    });
    assert.equal(response.statusCode, 400);
  });

  test('app names are cleaned and the return address is shown', async () => {
    ipCounter++;
    assert.equal(cleanClientName('  Cla\u202eude\u0000  AI '), 'Claude AI');
    assert.equal(cleanClientName(''), 'An AI assistant');
    const { cookie } = await person();
    const { body: client } = await register('Claude');
    const info = await consentToken(client.client_id, pkce().challenge, cookie);
    assert.equal(info.returnsTo, 'claude.example');
  });

  test('tokens are only for this site', async () => {
    ipCounter++;
    const { cookie } = await person();
    const { body: client } = await register();
    const { challenge } = pkce();
    const { consentToken: token } = await consentToken(
      client.client_id,
      challenge,
      cookie,
    );
    const response = await authorize(
      client.client_id,
      challenge,
      cookie,
      token,
      {
        resource: 'https://other.example/mcp',
      },
    );
    assert.equal(response.statusCode, 400);
  });

  test('a reused refresh token ends the connection', async () => {
    ipCounter++;
    const { cookie } = await person();
    const tokens = await connect(cookie);
    const refresh = (token: string) =>
      app.inject({
        method: 'POST',
        url: '/oauth/token',
        payload: {
          grant_type: 'refresh_token',
          client_id: tokens.clientId,
          refresh_token: token,
        },
      });
    const first = await refresh(tokens.refresh_token);
    assert.equal(first.statusCode, 200);
    const fresh = first.json();
    // The old refresh token comes back: someone copied it.
    assert.equal((await refresh(tokens.refresh_token)).statusCode, 400);
    assert.equal((await refresh(fresh.refresh_token)).statusCode, 400);
    assert.equal((await mcp(fresh.access_token, 'tools/list')).status, 401);
  });

  test('revoking with either token cuts access at once', async () => {
    ipCounter++;
    const { cookie } = await person();
    const tokens = await connect(cookie);
    assert.equal((await mcp(tokens.access_token, 'tools/list')).status, 200);
    await app.inject({
      method: 'POST',
      url: '/oauth/revoke',
      payload: { token: tokens.access_token },
    });
    assert.equal((await mcp(tokens.access_token, 'tools/list')).status, 401);
  });

  test('a password change disconnects every app', async () => {
    ipCounter++;
    const { user, cookie } = await person();
    const tokens = await connect(cookie);
    await revokeAppsFor(user.id);
    assert.equal((await mcp(tokens.access_token, 'tools/list')).status, 401);
  });

  test('read-only connections can never change a board', async () => {
    ipCounter++;
    const { user, cookie } = await person();
    const board = await boardFor(user, 'Physics');
    const tokens = await connect(cookie, { access: 'read' });
    const { body } = await mcp(tokens.access_token, 'tools/list');
    const names = body.result.tools.map((tool: { name: string }) => tool.name);
    assert.ok(names.includes('get_board'));
    for (const name of [
      'add_sticky_notes',
      'update_object',
      'delete_objects',
      'create_board',
    ])
      assert.ok(!names.includes(name), `${name} is offered`);
    const { status, body: call } = await mcp(
      tokens.access_token,
      'tools/call',
      {
        name: 'add_sticky_notes',
        arguments: { board_id: board, notes: [{ text: 'hi' }] },
      },
    );
    assert.ok(status !== 200 || call.error || call.result?.isError);
    assert.equal((await store.getObjects(board)).length, 0);
  });

  test('boards of other people stay out of reach', async () => {
    ipCounter++;
    const me = await person();
    const other = await person();
    const theirs = await boardFor(other.user, 'Private diary');
    const tokens = await connect(me.cookie);
    const read = await callTool(tokens.access_token, 'get_board', {
      board_id: theirs,
    });
    assert.ok(read.isError);
    assert.doesNotMatch(read.text, /Private diary/);
    const write = await callTool(tokens.access_token, 'add_sticky_notes', {
      board_id: theirs,
      notes: [{ text: 'hi' }],
    });
    assert.ok(write.isError);
    assert.equal((await store.getObjects(theirs)).length, 0);
  });
});

describe('choosing which boards an app may use', () => {
  test('only chosen boards are listed, read and changed', async () => {
    ipCounter++;
    const { user, cookie } = await person();
    const chosen = await boardFor(user, 'Chemistry');
    const hidden = await boardFor(user, 'Diary');
    const tokens = await connect(cookie, {
      boards: 'chosen',
      board_ids: [chosen, 'someone-elses-board'],
      allow_created: false,
    });
    const listed = await callTool(tokens.access_token, 'list_boards');
    assert.match(listed.text, /Chemistry/);
    assert.doesNotMatch(listed.text, /Diary/);
    const search = await callTool(tokens.access_token, 'search_boards', {
      query: 'Diary',
    });
    assert.doesNotMatch(search.text, new RegExp(hidden));
    assert.ok(
      (await callTool(tokens.access_token, 'get_board', { board_id: hidden }))
        .isError,
    );
    assert.ok(
      (
        await callTool(tokens.access_token, 'add_sticky_notes', {
          board_id: hidden,
          notes: [{ text: 'x' }],
        })
      ).isError,
    );
    assert.ok(
      !(
        await callTool(tokens.access_token, 'add_sticky_notes', {
          board_id: chosen,
          notes: [{ text: 'x' }],
        })
      ).isError,
    );
    // New boards weren't allowed.
    const created = await callTool(tokens.access_token, 'create_board', {
      title: 'New',
    });
    assert.ok(created.isError);
  });

  test('boards the app creates join its list when allowed', async () => {
    ipCounter++;
    const { cookie } = await person();
    const tokens = await connect(cookie, { boards: 'chosen', board_ids: [] });
    const created = await callTool(tokens.access_token, 'create_board', {
      title: 'Lesson plan',
    });
    assert.ok(!created.isError, created.text);
    const id = /id ([0-9a-f-]{36})/.exec(created.text)![1]!;
    // A later request (a fresh token lookup) still sees it.
    const read = await callTool(tokens.access_token, 'get_board', {
      board_id: id,
    });
    assert.ok(!read.isError, read.text);
  });

  test('the profile can change an app’s boards', async () => {
    ipCounter++;
    const { user, cookie } = await person();
    const first = await boardFor(user, 'Maths');
    const second = await boardFor(user, 'History');
    const tokens = await connect(cookie, {
      boards: 'chosen',
      board_ids: [first],
    });
    const apps = (
      await app.inject({
        method: 'GET',
        url: '/api/connections',
        headers: { cookie },
      })
    ).json();
    assert.deepEqual(apps[0].boards, {
      all: false,
      ids: [first],
      allowCreated: true,
    });
    const changed = await app.inject({
      method: 'PUT',
      url: `/api/connections/${apps[0].grantId}/boards`,
      headers: { cookie },
      payload: { boards: 'chosen', board_ids: [second], allow_created: false },
    });
    assert.equal(changed.statusCode, 200);
    const listed = await callTool(tokens.access_token, 'list_boards');
    assert.match(listed.text, /History/);
    assert.doesNotMatch(listed.text, /Maths/);
    // Someone else can't change it.
    const stranger = await person();
    const blocked = await app.inject({
      method: 'PUT',
      url: `/api/connections/${apps[0].grantId}/boards`,
      headers: { cookie: stranger.cookie },
      payload: { boards: 'all' },
    });
    assert.equal(blocked.statusCode, 404);
  });
});
