/**
 * Relay channel: the router → tenant wire (auth, validation, dedupe,
 * first-contact provisioning) and the tenant → router wire (bearer, body,
 * listener check), against a real loopback router stand-in and a test DB.
 */
import fs from 'fs';
import http from 'http';
import type { AddressInfo } from 'net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: `/tmp/nanoclaw-relay-test-${process.pid}` }));
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});

import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../db/index.js';
import { getMessagingGroupAgents, getMessagingGroupWithAgentCount } from '../db/messaging-groups.js';
import type { InboundMessage } from './adapter.js';
import { createRelayAdapter, listenerUids, procListenerCheck, relayConfigFromEnv, type RelayAdapter } from './relay.js';

const SECRET = 'a'.repeat(64);

// --- A stand-in for the router's outbound listener -----------------------

interface RouterHit {
  auth?: string;
  body: Record<string, unknown>;
}
let router: http.Server;
let routerPort: number;
let routerHits: RouterHit[] = [];
let routerStatus = 200;

beforeAll(async () => {
  router = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      routerHits.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
      res.writeHead(routerStatus, { 'content-type': 'application/json' }).end(JSON.stringify({ id: 'WA-1' }));
    });
  });
  await new Promise<void>((r) => router.listen(0, '127.0.0.1', r));
  routerPort = (router.address() as AddressInfo).port;
});
afterAll(() => new Promise<void>((r) => router.close(() => r())));

// --- The adapter under test ----------------------------------------------

let adapter: RelayAdapter;
let inbound: Array<{ platformId: string; message: InboundMessage }>;
let actions: Array<{ questionId: string; value: string; user: string }>;
let checked: number[];

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  await createAgentGroup({
    id: 'ag-1',
    name: 't1',
    folder: 'cli-with-t1',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  routerHits = [];
  routerStatus = 200;
  inbound = [];
  actions = [];
  checked = [];
  adapter = createRelayAdapter({
    port: 0,
    secret: SECRET,
    routerUrl: `http://127.0.0.1:${routerPort}`,
    tenant: 't1',
    checkRouter: (port) => {
      checked.push(port);
    },
  });
  await adapter.setup({
    onInbound: (platformId, _thread, message) => {
      inbound.push({ platformId, message });
    },
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: async (questionId, value, user) => {
      actions.push({ questionId, value, user });
      return 'accepted' as const;
    },
  });
});

afterEach(async () => {
  await adapter.teardown();
  await closeDb();
});

function dm(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    id: 'MSG-1',
    agent: 't1',
    chat: { kind: 'dm', jid: '972501234567@s.whatsapp.net' },
    sender: { phone: '972501234567', jid: '972501234567@s.whatsapp.net', name: 'Dana' },
    timestamp: '2027-01-01T10:00:00.000Z',
    text: 'hello',
    ...over,
  };
}

/** node:http, not fetch: an HTTP proxy from the environment must not sit between the test and loopback. */
function post(body: unknown, auth: string | null = `Bearer ${SECRET}`, path = '/v1/inbound'): Promise<number> {
  const data = typeof body === 'string' ? body : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: adapter.port(),
        path,
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', ...(auth && { authorization: auth }) },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end(data);
  });
}

describe('relay inbound (router → tenant)', () => {
  it('hands a DM to the host as a WhatsApp-shaped mention, in the relay instance', async () => {
    expect(await post(dm())).toBe(200);
    expect(inbound).toHaveLength(1);
    expect(inbound[0].platformId).toBe('972501234567@s.whatsapp.net');
    expect(inbound[0].message).toMatchObject({
      id: 'MSG-1',
      kind: 'chat',
      isMention: true,
      isGroup: false,
      timestamp: '2027-01-01T10:00:00.000Z',
      content: { text: 'hello', sender: '972501234567@s.whatsapp.net', senderName: 'Dana' },
    });
    expect(adapter).toMatchObject({ channelType: 'whatsapp', instance: 'relay', supportsThreads: false });
  });

  it('creates the chat public and wires it to the named agent on first contact', async () => {
    await post(dm());
    const found = await getMessagingGroupWithAgentCount('whatsapp', '972501234567@s.whatsapp.net', 'relay');
    expect(found?.mg).toMatchObject({ unknown_sender_policy: 'public', is_group: 0 });
    const wirings = await getMessagingGroupAgents(found!.mg.id);
    expect(wirings).toHaveLength(1);
    expect(wirings[0]).toMatchObject({ agent_group_id: 'ag-1', engage_mode: 'pattern', engage_pattern: '.' });
  });

  it('resolves the agent by id or folder too, and wires a chat only once', async () => {
    await post(dm({ agent: 'ag-1' }));
    await post(dm({ id: 'MSG-2', agent: 'cli-with-t1' }));
    const found = await getMessagingGroupWithAgentCount('whatsapp', '972501234567@s.whatsapp.net', 'relay');
    expect(found?.agentCount).toBe(1);
    expect(inbound).toHaveLength(2);
  });

  it('wires a group to engage on the agent name, not as a mention', async () => {
    const jid = '120363000000000001@g.us';
    expect(await post(dm({ chat: { kind: 'group', jid } }))).toBe(200);
    expect(inbound[0].message).toMatchObject({ isGroup: true });
    expect(inbound[0].message.isMention).toBeUndefined();
    const found = await getMessagingGroupWithAgentCount('whatsapp', jid, 'relay');
    const [w] = await getMessagingGroupAgents(found!.mg.id);
    expect(w).toMatchObject({ engage_mode: 'pattern', engage_pattern: '\\bt1\\b' });
  });

  it('answers 401 to a missing or wrong secret, and does nothing', async () => {
    expect(await post(dm(), null)).toBe(401);
    expect(await post(dm(), `Bearer ${'b'.repeat(64)}`)).toBe(401);
    expect(await post(dm(), `Bearer short`)).toBe(401);
    expect(await post(dm(), SECRET)).toBe(401);
    expect(inbound).toHaveLength(0);
  });

  it('answers 400 to an unknown version or a malformed body', async () => {
    expect(await post(dm({ v: 2 }))).toBe(400);
    expect(await post('not json')).toBe(400);
    expect(await post(dm({ chat: { kind: 'dm', jid: '1@g.us' } }))).toBe(400);
    expect(await post(dm({ sender: { phone: '1' } }))).toBe(400);
    expect(inbound).toHaveLength(0);
  });

  it('answers 404 to an agent this tenant does not have', async () => {
    expect(await post(dm({ agent: 'nobody' }))).toBe(404);
    expect(inbound).toHaveLength(0);
  });

  it('accepts a repeated id but delivers it once', async () => {
    expect(await post(dm())).toBe(200);
    expect(await post(dm())).toBe(200);
    expect(inbound).toHaveLength(1);
  });

  it('answers 404 on any other path', async () => {
    expect(await post(dm(), `Bearer ${SECRET}`, '/v1/other')).toBe(404);
  });
});

describe('relay outbound (tenant → router)', () => {
  it('POSTs a reply to the router with the bearer, formatted for WhatsApp, after the listener check', async () => {
    const id = await adapter.deliver('972501234567@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'Hi **Dana**' },
      deliveryId: 'sess-1:7',
    });
    expect(id).toBe('WA-1');
    expect(checked).toEqual([routerPort]);
    expect(routerHits).toEqual([
      {
        auth: `Bearer ${SECRET}`,
        body: {
          v: 1,
          tenant: 't1',
          chat: { jid: '972501234567@s.whatsapp.net' },
          text: 'Hi *Dana*',
          deliveryId: 'sess-1:7',
        },
      },
    ]);
  });

  it('never sends the secret when the listener check fails', async () => {
    await adapter.teardown();
    adapter = createRelayAdapter({
      port: 0,
      secret: SECRET,
      routerUrl: `http://127.0.0.1:${routerPort}`,
      tenant: 't1',
      checkRouter: () => {
        throw new Error('router port held by uid 1001');
      },
    });
    await expect(
      adapter.deliver('972501234567@s.whatsapp.net', null, { kind: 'chat', content: { text: 'x' } }),
    ).rejects.toThrow(/uid 1001/);
    expect(routerHits).toHaveLength(0);
  });

  it('throws when the router refuses, so the host retries', async () => {
    routerStatus = 403;
    await expect(
      adapter.deliver('972501234567@s.whatsapp.net', null, { kind: 'chat', content: { text: 'x' } }),
    ).rejects.toThrow(/403/);
  });

  it('renders a card as text', async () => {
    await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { type: 'card', card: { title: 'Plan', description: 'two steps' } },
    });
    expect(routerHits[0].body.text).toBe('*Plan*\n\ntwo steps');
  });

  it('sends a question as text and takes a `/command id` reply as the answer', async () => {
    await post(dm()); // the chat exists
    await adapter.deliver('972501234567@s.whatsapp.net', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q-1', title: 'Go?', question: 'Ship it', options: ['Yes', 'No'] },
    });
    expect(String(routerHits[0].body.text)).toContain('q-1');
    expect(await post(dm({ id: 'MSG-9', text: '/yes q-1' }))).toBe(200);
    await new Promise((r) => setTimeout(r, 20));
    expect(actions).toEqual([{ questionId: 'q-1', value: 'Yes', user: '972501234567@s.whatsapp.net' }]);
    expect(inbound).toHaveLength(1); // the answer did not reach the agent as conversation
  });

  it('skips operations it has no wire for (reactions)', async () => {
    const id = await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { operation: 'reaction', messageId: 'm', emoji: 'thumbs_up' },
    });
    expect(id).toBeUndefined();
    expect(routerHits).toHaveLength(0);
  });
});

describe('router listener check', () => {
  const header = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode';
  // 127.0.0.1:20006 = 0100007F:4E26
  const row = (addr: string, uid: number, st = '0A') =>
    `   0: ${addr} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  ${uid}        0 1 1`;
  const passwd = 'root:x:0:0::/root:/bin/sh\nrouter:x:995:995::/srv:/usr/sbin/nologin\n';
  const reader = (tcp: string) => (p: string) => {
    if (p === '/etc/passwd') return passwd;
    if (p.endsWith('tcp')) return tcp;
    const e = new Error('nope') as NodeJS.ErrnoException;
    e.code = 'ENOENT';
    throw e;
  };

  it('reads listener uids on loopback-reachable addresses only', () => {
    const table = [header, row('0100007F:4E26', 995), row('0200007F:4E26', 7), row('0100007F:4E26', 8, '01')].join(
      '\n',
    );
    expect(listenerUids(20006, [table])).toEqual([995]);
  });

  it('passes when only the router user listens', () => {
    expect(() =>
      procListenerCheck('router', reader([header, row('0100007F:4E26', 995)].join('\n')))(20006),
    ).not.toThrow();
  });

  it('refuses a port another uid holds, or nobody', () => {
    const squat = [header, row('00000000:4E26', 1001)].join('\n');
    expect(() => procListenerCheck('router', reader(squat))(20006)).toThrow(/uid 1001/);
    expect(() => procListenerCheck('router', reader(header))(20006)).toThrow(/not listening/);
    expect(() => procListenerCheck('nobody', reader(header))(20006)).toThrow(/no user/);
  });
});

describe('relay config', () => {
  it('is off without RELAY_PORT and RELAY_SECRET', () => {
    expect(relayConfigFromEnv({})).toBeNull();
    expect(relayConfigFromEnv({ RELAY_PORT: '20106' })).toBeNull();
  });

  it('reads port, secret, tenant, router url and user', () => {
    const cfg = relayConfigFromEnv({
      RELAY_PORT: '20106',
      RELAY_SECRET: SECRET,
      RELAY_TENANT: 't1',
      RELAY_ROUTER_USER: 'router',
    });
    expect(cfg).toMatchObject({ port: 20106, secret: SECRET, tenant: 't1', routerUrl: 'http://127.0.0.1:20006' });
    expect(cfg?.checkRouter).toBeTypeOf('function');
  });

  it('refuses a non-loopback router url or a bad port', () => {
    const base = { RELAY_PORT: '20106', RELAY_SECRET: SECRET, RELAY_TENANT: 't1' };
    expect(() => relayConfigFromEnv({ ...base, RELAY_ROUTER_URL: 'http://10.0.0.1:20006' })).toThrow(/loopback/);
    expect(() => relayConfigFromEnv({ ...base, RELAY_PORT: 'x' })).toThrow(/port/);
    expect(() => relayConfigFromEnv({ RELAY_PORT: '20106', RELAY_SECRET: SECRET })).toThrow(/RELAY_TENANT/);
  });
});
