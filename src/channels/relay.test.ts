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

import { getDb } from '../db/connection.js';
import { closeDb, createAgentGroup, initTestDb, runMigrations } from '../db/index.js';
import {
  createMessagingGroupAgent,
  deleteMessagingGroupAgent,
  getMessagingGroupAgents,
  getMessagingGroupWithAgentCount,
} from '../db/messaging-groups.js';
import { getDestinationByTarget } from '../modules/agent-to-agent/db/agent-destinations.js';
import type { InboundMessage } from './adapter.js';
import {
  createRelayAdapter,
  FIELD_MAX,
  listenerUids,
  MAX_BODY,
  parseInbound,
  procListenerCheck,
  relayConfigFromEnv,
  type RelayAdapter,
  TENANT_HEADER,
} from './relay.js';

const SECRET = 'a'.repeat(64);

// --- A stand-in for the router's outbound listener -----------------------

interface RouterHit {
  tenant?: string;
  auth?: string;
  body: Record<string, unknown>;
}
let router: http.Server;
let routerPort: number;
let routerHits: RouterHit[] = [];
/** What the stand-in answers once the request passes its checks; 'reset' drops the connection after the headers. */
let routerStatus: number | 'reset' = 200;
/** Per-request statuses, used in order (then routerStatus) for requests whose body is read. */
let routerStatusSeq: number[] = [];
/** Requests refused before the body was read, as the real router refuses them. */
let routerRefused: Array<{ status: number; tenant?: string }> = [];
/** What reached WhatsApp: one entry per send, a repeated deliveryId not sent again. */
let routerSent: Array<Record<string, unknown>> = [];
/** deliveryId → the id it was sent as. Like the router's sentIds: only a 2xx send is remembered. */
let routerSentIds = new Map<string, string>();

/** Like the router's outbound.ts: X-Clawhouse-Tenant and the bearer are checked before any body is read. */
beforeAll(async () => {
  router = http.createServer((req, res) => {
    const tenant = req.headers[TENANT_HEADER] as string | undefined;
    const refuse = (status: number) => {
      routerRefused.push({ status, tenant });
      res.writeHead(status, { 'content-type': 'application/json', connection: 'close' }).end('{}', () => req.destroy());
    };
    if (tenant !== 't1' || req.headers.authorization !== `Bearer ${SECRET}`) return refuse(401);
    if (routerStatus === 'reset') return req.socket.destroy();
    if (routerStatus === 408 || routerStatus === 413) return refuse(routerStatus);
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
      routerHits.push({ tenant, auth: req.headers.authorization, body });
      if (body.tenant !== undefined && body.tenant !== tenant) return res.writeHead(400).end('{}');
      const answer = (status: number, id: string) =>
        res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ id }));
      // A repeated deliveryId answers the first send's id and sends nothing, as the router does.
      const earlier = typeof body.deliveryId === 'string' ? routerSentIds.get(body.deliveryId) : undefined;
      if (earlier) return answer(200, earlier);
      const status = routerStatusSeq.shift() ?? routerStatus;
      if (status !== 200) return answer(status as number, '');
      const id = `WA-${routerSent.length + 1}`;
      routerSent.push(body);
      if (typeof body.deliveryId === 'string') routerSentIds.set(body.deliveryId, id);
      answer(200, id);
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
/** Set to make the host's onInbound throw once. */
let inboundFailsOnce: Error | null;
/** Set to hold the host's onInbound until it resolves. */
let inboundHold: Promise<void> | null;
/** How many times the host's onInbound was entered. */
let inboundCalls: number;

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
  await createAgentGroup({
    id: 'ag-2',
    name: 't2',
    folder: 'cli-with-t2',
    agent_provider: null,
    created_at: new Date().toISOString(),
  });
  routerHits = [];
  routerRefused = [];
  routerSent = [];
  routerSentIds = new Map();
  routerStatus = 200;
  routerStatusSeq = [];
  inbound = [];
  actions = [];
  checked = [];
  inboundFailsOnce = null;
  inboundHold = null;
  inboundCalls = 0;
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
    onInbound: async (platformId, _thread, message) => {
      inboundCalls++;
      if (inboundHold) await inboundHold;
      if (inboundFailsOnce) {
        const err = inboundFailsOnce;
        inboundFailsOnce = null;
        throw err;
      }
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

  it('makes a repeat that comes while the first is in flight wait for its outcome: a failure too', async () => {
    let release!: () => void;
    inboundHold = new Promise((r) => (release = r));
    inboundFailsOnce = new Error('host down');
    const first = post(dm());
    await vi.waitFor(() => expect(inboundCalls).toBe(1));
    const repeat = post(dm());
    // The repeat is not answered 200 while the first is still being delivered.
    const early = await Promise.race([repeat, new Promise((r) => setTimeout(() => r('pending'), 50))]);
    expect(early).toBe('pending');
    release();
    expect(await Promise.all([first, repeat])).toEqual([500, 500]);
    expect(inboundCalls).toBe(1);
    // The router's retry then gets through.
    inboundHold = null;
    expect(await post(dm())).toBe(200);
    expect(inbound).toHaveLength(1);
  });

  it('makes a repeat that comes while the first is in flight wait for its success', async () => {
    let release!: () => void;
    inboundHold = new Promise((r) => (release = r));
    const first = post(dm());
    await vi.waitFor(() => expect(inboundCalls).toBe(1));
    const repeat = post(dm());
    release();
    expect(await Promise.all([first, repeat])).toEqual([200, 200]);
    expect(inbound).toHaveLength(1);
  });

  it('answers 404 on any other path', async () => {
    expect(await post(dm(), `Bearer ${SECRET}`, '/v1/other')).toBe(404);
  });

  it('lets the same id through again when the host fails to take it', async () => {
    inboundFailsOnce = new Error('host down');
    expect(await post(dm())).toBe(500);
    expect(inbound).toHaveLength(0);
    expect(await post(dm())).toBe(200);
    expect(inbound).toHaveLength(1);
  });

  it('carries a media body well over 1 MB, handing the caption and the attachment to the host', async () => {
    const media = [{ kind: 'image', mimeType: 'image/jpeg', size: 3_000_000, data: 'A'.repeat(4_000_000) }];
    expect(await post(dm({ text: 'look', media }))).toBe(200);
    expect(inbound).toHaveLength(1);
    const content = inbound[0].message.content as { text: string; attachments: Array<Record<string, unknown>> };
    expect(content.text).toBe('look');
    expect(content.attachments).toHaveLength(1);
    expect(content.attachments[0]).toMatchObject({ type: 'image', mimeType: 'image/jpeg', size: 3_000_000 });
    expect(content.attachments[0].name).toMatch(/^image-\d+\.jpg$/);
    expect(content.attachments[0].data).toBe(media[0].data);
  });

  it('hands a voice note without a caption to the host as the native adapter does: type voice, voice-<ts>.ogg', async () => {
    const data = Buffer.from('OggS voice').toString('base64');
    const media = [{ kind: 'voice', mimeType: 'audio/ogg; codecs=opus', size: 10, data }];
    expect(await post(dm({ text: '', media }))).toBe(200);
    expect(await getMessagingGroupWithAgentCount('whatsapp', '972501234567@s.whatsapp.net', 'relay')).toMatchObject({
      agentCount: 1,
    });
    expect(inbound).toHaveLength(1);
    const content = inbound[0].message.content as { text: string; senderName: string; attachments: unknown[] };
    expect(content.text).toBe('');
    expect(content.senderName).toBe('Dana');
    expect(content.attachments).toEqual([
      {
        type: 'voice',
        name: expect.stringMatching(/^voice-\d+\.ogg$/),
        mimeType: 'audio/ogg; codecs=opus',
        data,
        size: 10,
        isVoiceNote: true,
      },
    ]);
  });

  it('attributes a voice note in a group to its sender', async () => {
    const media = [{ kind: 'voice', mimeType: 'audio/ogg', size: 3, data: 'AAAA' }];
    const chat = { kind: 'group', jid: '120363000000000000@g.us', name: 'Family' };
    expect(await post(dm({ chat, text: '', media }))).toBe(200);
    expect(inbound).toHaveLength(1);
    expect(inbound[0].message.content).toMatchObject({ senderName: 'Dana', attachments: [{ type: 'voice' }] });
  });

  it('keeps a document name inside the inbox folder', async () => {
    const media = [
      { kind: 'document', mimeType: 'application/pdf', fileName: '../../../etc/cron.d/x.pdf', size: 3, data: 'AAAA' },
    ];
    expect(await post(dm({ text: '', media }))).toBe(200);
    expect(inbound[0].message.content).toMatchObject({ attachments: [{ type: 'document', name: 'x.pdf' }] });
  });

  it('tells the agent about media the router omitted, or that decodes to over 25 MiB', async () => {
    const omitted = [{ kind: 'video', mimeType: 'video/mp4', size: 40 * 1024 * 1024, omitted: 'too-large' }];
    expect(await post(dm({ text: 'watch', media: omitted }))).toBe(200);
    expect(inbound[0].message.content).toMatchObject({ text: 'watch\n[video not received: too large (40.00 MiB)]' });
    expect((inbound[0].message.content as Record<string, unknown>).attachments).toBeUndefined();

    const failed = [{ kind: 'image', mimeType: 'image/jpeg', omitted: 'download-failed' }];
    expect(await post(dm({ id: 'MSG-2', text: '', media: failed }))).toBe(200);
    expect(inbound[1].message.content).toMatchObject({ text: '[image could not be downloaded]' });

    const big = [
      { kind: 'video', mimeType: 'video/mp4', size: 1, data: 'A'.repeat((Math.floor((25 * 1024 * 1024) / 3) + 1) * 4) },
    ];
    expect(await post(dm({ id: 'MSG-3', text: '', media: big }))).toBe(200);
    expect(inbound[2].message.content).toMatchObject({
      text: expect.stringMatching(/^\[video not received: too large/),
    });
    expect((inbound[2].message.content as Record<string, unknown>).attachments).toBeUndefined();
  });

  it('never takes a message with media as the answer to a question', async () => {
    await post(dm());
    await adapter.deliver('972501234567@s.whatsapp.net', null, {
      kind: 'chat',
      content: { type: 'ask_question', questionId: 'q-1', title: 'Go?', question: 'Ship it', options: ['Yes', 'No'] },
    });
    const media = [{ kind: 'image', mimeType: 'image/jpeg', size: 3, data: 'AAAA' }];
    expect(await post(dm({ id: 'MSG-9', text: '/yes q-1', media }))).toBe(200);
    expect(actions).toHaveLength(0);
    expect(inbound).toHaveLength(2);
  });

  it('answers 413 to a body over the limit', async () => {
    const status = await new Promise<number | 'reset'>((resolve) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: adapter.port(),
          path: '/v1/inbound',
          method: 'POST',
          agent: false,
          headers: { authorization: `Bearer ${SECRET}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', () => resolve('reset'));
      req.end(Buffer.alloc(MAX_BODY + 1, 'a'));
    });
    // The answer is written before the connection goes.
    expect(status).toBe(413);
    expect(inbound).toHaveLength(0);
  });
});

describe('relay inbound parsing', () => {
  const body = (over: Record<string, unknown>) => JSON.stringify(dm(over));

  it('accepts the router shape', () => {
    expect(parseInbound(body({}))).toMatchObject({ id: 'MSG-1', text: 'hello' });
    expect(parseInbound(body({ timestamp: '2027-01-01T10:00:00Z' }))).not.toBe(400);
    expect(parseInbound(body({ timestamp: '2027-01-01T12:00:00+02:00' }))).not.toBe(400);
  });

  it('refuses a timestamp that is not ISO 8601 with a zone', () => {
    for (const timestamp of ['yesterday', '2027-01-01', '2027-01-01T10:00:00', '2027-13-45T99:00:00Z', 1735725600]) {
      expect(parseInbound(body({ timestamp }))).toBe(400);
    }
  });

  it('refuses empty text unless media comes with it, and a media that is not a non-empty list', () => {
    expect(parseInbound(body({ text: '' }))).toBe(400);
    expect(parseInbound(body({ text: '', media: [] }))).toBe(400);
    expect(parseInbound(body({ text: '', media: 'x' }))).toBe(400);
    expect(parseInbound(body({ text: '', media: [{ kind: 'voice', mimeType: 'audio/ogg', data: 'AAAA' }] }))).not.toBe(
      400,
    );
  });

  it('refuses a media entry that breaks the wire', () => {
    for (const e of [
      { kind: 'voice' },
      { kind: 'gif', mimeType: 'image/gif', data: 'AAAA' },
      { kind: 'voice', mimeType: 'audio/ogg', data: 'not base64' },
      { kind: 'voice', mimeType: 'audio/ogg', omitted: 'lost' },
      { kind: 'voice', mimeType: 'audio/ogg', data: 'AAAA', omitted: 'too-large' },
    ]) {
      expect(parseInbound(body({ text: 'x', media: [e] }))).toBe(400);
    }
  });

  it('caps every field', () => {
    const long = (n: number) => 'x'.repeat(n + 1);
    const jid = (n: number) => `${'1'.repeat(n + 1 - '@s.whatsapp.net'.length)}@s.whatsapp.net`;
    const sender = { phone: '972501234567', jid: '972501234567@s.whatsapp.net', name: 'Dana' };
    expect(parseInbound(body({ id: long(FIELD_MAX.id) }))).toBe(400);
    expect(parseInbound(body({ agent: long(FIELD_MAX.agent) }))).toBe(400);
    expect(parseInbound(body({ text: long(FIELD_MAX.text) }))).toBe(400);
    expect(parseInbound(body({ text: 'x'.repeat(FIELD_MAX.text) }))).not.toBe(400);
    expect(parseInbound(body({ chat: { kind: 'dm', jid: jid(FIELD_MAX.jid) } }))).toBe(400);
    expect(parseInbound(body({ sender: { ...sender, phone: long(FIELD_MAX.phone) } }))).toBe(400);
    expect(parseInbound(body({ sender: { ...sender, jid: jid(FIELD_MAX.jid) } }))).toBe(400);
    expect(parseInbound(body({ sender: { ...sender, name: long(FIELD_MAX.name) } }))).toBe(400);
  });
});

describe('relay remap (router moves a chat to another agent of this tenant)', () => {
  const JID = '972501234567@s.whatsapp.net';
  const wiringsOf = async () => {
    const found = await getMessagingGroupWithAgentCount('whatsapp', JID, 'relay');
    return { mgId: found!.mg.id, wirings: await getMessagingGroupAgents(found!.mg.id) };
  };

  it('moves its own wiring, and the channel destination, to the newly named agent', async () => {
    await post(dm({ agent: 't1' }));
    const before = await wiringsOf();
    expect(before.wirings.map((w) => w.agent_group_id)).toEqual(['ag-1']);
    expect(before.wirings[0].id).toMatch(/^mga-relay-/);
    expect(await getDestinationByTarget('ag-1', 'channel', before.mgId)).toBeTruthy();

    expect(await post(dm({ id: 'MSG-2', agent: 't2', text: 'now you' }))).toBe(200);
    const after = await wiringsOf();
    expect(after.mgId).toBe(before.mgId);
    expect(after.wirings.map((w) => w.agent_group_id)).toEqual(['ag-2']);
    expect(after.wirings[0].id).toMatch(/^mga-relay-/);
    expect(await getDestinationByTarget('ag-1', 'channel', after.mgId)).toBeFalsy();
    expect(await getDestinationByTarget('ag-2', 'channel', after.mgId)).toBeTruthy();
    expect(inbound.map((i) => i.message.content)).toMatchObject([{ text: 'hello' }, { text: 'now you' }]);
  });

  it('leaves a wiring it did not create alone', async () => {
    await post(dm({ agent: 't1' }));
    const { mgId, wirings } = await wiringsOf();
    // The tenant's own wiring next to the relay's: the chat counts as configured.
    await createMessagingGroupAgent({ ...wirings[0], id: 'mga-manual', agent_group_id: 'ag-2', priority: 1 });
    await post(dm({ id: 'MSG-2', agent: 'cli-with-t2' }));
    const ids = (await getMessagingGroupAgents(mgId)).map((w) => w.id).sort();
    expect(ids).toEqual(['mga-manual', wirings[0].id].sort());
  });

  it('reads the wirings inside the transaction: a hand-made one added just before it wins', async () => {
    await post(dm({ agent: 't1' }));
    const { mgId, wirings } = await wiringsOf();
    // On a third agent: one on t2 itself would only collide with the new wiring.
    await createAgentGroup({
      id: 'ag-3',
      name: 't3',
      folder: 'cli-with-t3',
      agent_provider: null,
      created_at: new Date().toISOString(),
    });
    const db = getDb();
    const original = db.transaction.bind(db);
    // The tenant wires the chat by hand between the adapter's lookup and its transaction.
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
      await createMessagingGroupAgent({ ...wirings[0], id: 'mga-manual', agent_group_id: 'ag-3', priority: 1 });
      return original(fn);
    });
    try {
      expect(await post(dm({ id: 'MSG-2', agent: 't2' }))).toBe(200);
    } finally {
      spy.mockRestore();
    }
    expect((await getMessagingGroupAgents(mgId)).map((w) => w.id).sort()).toEqual(['mga-manual', wirings[0].id].sort());
  });

  it('does not rewire when only a hand-made wiring exists', async () => {
    await post(dm({ agent: 't1' }));
    const { mgId, wirings } = await wiringsOf();
    await deleteMessagingGroupAgent(wirings[0].id);
    await createMessagingGroupAgent({ ...wirings[0], id: 'mga-manual' });
    await post(dm({ id: 'MSG-2', agent: 't2' }));
    expect((await getMessagingGroupAgents(mgId)).map((w) => [w.id, w.agent_group_id])).toEqual([
      ['mga-manual', 'ag-1'],
    ]);
  });
});

describe('relay outbound (tenant → router)', () => {
  it('POSTs a reply to the router with the tenant header and bearer, formatted for WhatsApp, after the listener check', async () => {
    const id = await adapter.deliver('972501234567@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'Hi **Dana**' },
      deliveryId: 'sess-1:7',
    });
    expect(id).toBe('WA-1');
    expect(checked).toEqual([routerPort]);
    expect(routerRefused).toEqual([]);
    expect(routerHits).toEqual([
      {
        tenant: 't1',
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

  it('is refused by the router without the X-Clawhouse-Tenant header, bearer or not', async () => {
    // The request the adapter sent before relay wire v1 named its tenant: bearer only.
    const status = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify({ v: 1, tenant: 't1', chat: { jid: '1@s.whatsapp.net' }, text: 'x' });
      const req = http.request(
        {
          host: '127.0.0.1',
          port: routerPort,
          path: '/v1/outbound',
          method: 'POST',
          agent: false,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${SECRET}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
    expect(status).toBe(401);
    expect(routerRefused).toEqual([{ status: 401, tenant: undefined }]);
    expect(routerHits).toHaveLength(0);
    // The adapter's own request carries it and gets through.
    await adapter.deliver('1@s.whatsapp.net', null, { kind: 'chat', content: { text: 'x' } });
    expect(routerHits).toMatchObject([{ tenant: 't1', body: { tenant: 't1' } }]);
  });

  it('is refused when the header names another tenant', async () => {
    await adapter.teardown();
    adapter = createRelayAdapter({
      port: 0,
      secret: SECRET,
      routerUrl: `http://127.0.0.1:${routerPort}`,
      tenant: 't9',
    });
    await expect(adapter.deliver('1@s.whatsapp.net', null, { kind: 'chat', content: { text: 'x' } })).rejects.toThrow(
      /401/,
    );
    expect(routerRefused).toEqual([{ status: 401, tenant: 't9' }]);
  });

  it.each([408, 502, 503, 'reset' as const])(
    'throws on %s so the host retries, with the same deliveryId',
    async (answer) => {
      routerStatus = answer;
      const msg = { kind: 'chat', content: { text: 'x' }, deliveryId: 'sess-1:9' } as const;
      await expect(adapter.deliver('1@s.whatsapp.net', null, msg)).rejects.toThrow(
        answer === 'reset' ? /socket hang up|ECONNRESET/ : new RegExp(String(answer)),
      );
      routerStatus = 200;
      expect(await adapter.deliver('1@s.whatsapp.net', null, msg)).toBe('WA-1');
      expect(routerHits.at(-1)?.body.deliveryId).toBe('sess-1:9');
    },
  );

  it('drops a reply the router refuses as too large (413) instead of retrying it', async () => {
    routerStatus = 413;
    const id = await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'x' },
      deliveryId: 'sess-1:10',
    });
    expect(id).toBeUndefined();
    expect(routerRefused).toEqual([{ status: 413, tenant: 't1' }]);
  });

  it('drops a reply the router refuses as malformed (400) instead of retrying it', async () => {
    routerStatus = 400;
    const id = await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'x' },
      deliveryId: 'sess-1:11',
    });
    expect(id).toBeUndefined();
    expect(routerHits).toHaveLength(1);
  });

  it.each([401, 403, 408, 500, 502, 503])('throws when the router answers %i, so the host retries', async (status) => {
    routerStatus = status;
    await expect(
      adapter.deliver('972501234567@s.whatsapp.net', null, { kind: 'chat', content: { text: 'x' } }),
    ).rejects.toThrow(new RegExp(String(status)));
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

  it('lets an ambiguous reply through again when the router refused the clarification', async () => {
    await post(dm());
    for (const [questionId, title] of [
      ['q-1', 'Go?'],
      ['q-2', 'Deploy?'],
    ]) {
      await adapter.deliver('972501234567@s.whatsapp.net', null, {
        kind: 'chat',
        content: { type: 'ask_question', questionId, title, question: title, options: ['Yes', 'No'] },
      });
    }
    routerHits = [];
    routerStatus = 503;
    expect(await post(dm({ id: 'MSG-9', text: '/yes' }))).toBe(500);
    routerStatus = 200;
    expect(await post(dm({ id: 'MSG-9', text: '/yes' }))).toBe(200);
    expect(routerHits).toHaveLength(2);
    expect(String(routerHits[1].body.text)).toMatch(/2 requests are waiting[\s\S]*q-1[\s\S]*q-2/);
    expect(actions).toHaveLength(0);
  });

  it('sends a file as media, the text as its caption, formatted for WhatsApp', async () => {
    const id = await adapter.deliver('972501234567@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'Your **chart**' },
      files: [{ filename: 'chart.png', data: Buffer.from('png') }],
      deliveryId: 'sess-1:20',
    });
    expect(id).toBe('WA-1');
    expect(routerHits.map((h) => h.body)).toEqual([
      {
        v: 1,
        tenant: 't1',
        chat: { jid: '972501234567@s.whatsapp.net' },
        text: 'Your *chart*',
        media: {
          kind: 'image',
          mimeType: 'image/png',
          data: Buffer.from('png').toString('base64'),
          fileName: 'chart.png',
        },
        deliveryId: 'sess-1:20',
      },
    ]);
  });

  it('sends several files as one request each, the caption on the first, each with its own delivery id', async () => {
    await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'two' },
      files: [
        { filename: 'a.pdf', data: Buffer.from('a') },
        { filename: 'b.mp3', data: Buffer.from('b') },
      ],
      deliveryId: 'sess-1:21',
    });
    expect(routerHits.map((h) => [h.body.text, (h.body.media as { kind: string }).kind, h.body.deliveryId])).toEqual([
      ['two', 'document', 'sess-1:21'],
      [undefined, 'audio', 'sess-1:21:1'],
    ]);
  });

  it('sends a file without text as bare media', async () => {
    await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: '' },
      files: [{ filename: 'v.mp4', data: Buffer.from('v') }],
    });
    expect(routerHits).toHaveLength(1);
    expect(routerHits[0].body.text).toBeUndefined();
    expect(routerHits[0].body.media).toMatchObject({ kind: 'video', mimeType: 'video/mp4' });
  });

  it('sends text over the caption limit as its own message before the media', async () => {
    const long = 'x'.repeat(5000);
    await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: long },
      files: [{ filename: 'a.png', data: Buffer.from('a') }],
      deliveryId: 'sess-1:22',
    });
    expect(routerHits.map((h) => [h.body.text, h.body.media !== undefined, h.body.deliveryId])).toEqual([
      [long, false, 'sess-1:22'],
      [undefined, true, 'sess-1:22:1'],
    ]);
  });

  it('sends the text and a note instead of a file over 16 MiB', async () => {
    await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'the video' },
      files: [{ filename: 'big.mp4', data: Buffer.alloc(16 * 1024 * 1024 + 1) }],
    });
    expect(routerHits).toHaveLength(1);
    expect(routerHits[0].body.media).toBeUndefined();
    expect(routerHits[0].body.text).toBe("the video\n[big.mp4 not sent: 16.01 MiB is over WhatsApp's 16 MiB limit]");
  });

  it('rejects a multi-file reply when a later part fails, and a redelivery sends the same part ids', async () => {
    const reply = {
      kind: 'chat' as const,
      content: { text: 'two' },
      files: [
        { filename: 'a.pdf', data: Buffer.from('a') },
        { filename: 'b.pdf', data: Buffer.from('b') },
      ],
      deliveryId: 'sess-1:23',
    };
    routerStatusSeq = [200, 503];
    await expect(adapter.deliver('1@s.whatsapp.net', null, reply)).rejects.toThrow(/503/);
    expect(await adapter.deliver('1@s.whatsapp.net', null, reply)).toBe('WA-1');
    expect(routerHits.map((h) => h.body.deliveryId)).toEqual(['sess-1:23', 'sess-1:23:1', 'sess-1:23', 'sess-1:23:1']);
  });

  it('sends no derived part ids for a reply without a deliveryId', async () => {
    await adapter.deliver('1@s.whatsapp.net', null, {
      kind: 'chat',
      content: { text: 'two' },
      files: [
        { filename: 'a.pdf', data: Buffer.from('a') },
        { filename: 'b.pdf', data: Buffer.from('b') },
      ],
    });
    expect(routerHits).toHaveLength(2);
    expect(routerHits.map((h) => h.body.deliveryId)).toEqual([undefined, undefined]);
  });

  it.each([400, 413])(
    'sends the caption on its own with a note when the router refuses the captioned file (%i)',
    async (status) => {
      routerStatusSeq = [status];
      const id = await adapter.deliver('1@s.whatsapp.net', null, {
        kind: 'chat',
        content: { text: 'your **chart**' },
        files: [{ filename: 'chart.png', data: Buffer.from('png') }],
        deliveryId: 'sess-1:24',
      });
      expect(id).toBe('WA-1');
      expect(routerHits.map((h) => [h.body.text, h.body.media !== undefined, h.body.deliveryId])).toEqual([
        ['your *chart*', true, 'sess-1:24'],
        ['your *chart*\n[chart.png not sent]', false, 'sess-1:24:text'],
      ]);
    },
  );

  it('sends a refused caption once across a retry: the fallback is deduped, the failed part resent', async () => {
    const reply = {
      kind: 'chat' as const,
      content: { text: 'two' },
      files: [
        { filename: 'chart.png', data: Buffer.from('png') },
        { filename: 'b.pdf', data: Buffer.from('b') },
      ],
      deliveryId: 'sess-1:25',
    };
    // First delivery: the captioned file is refused, its text goes as :text, then :1 fails.
    // The redelivery: the captioned file is refused again (same body), :text and :1 go.
    routerStatusSeq = [400, 200, 503, 400];
    await expect(adapter.deliver('1@s.whatsapp.net', null, reply)).rejects.toThrow(/503/);
    expect(await adapter.deliver('1@s.whatsapp.net', null, reply)).toBe('WA-1');
    expect(routerHits.map((h) => [h.body.deliveryId, h.body.media !== undefined])).toEqual([
      ['sess-1:25', true],
      ['sess-1:25:text', false],
      ['sess-1:25:1', true],
      ['sess-1:25', true],
      ['sess-1:25:text', false],
      ['sess-1:25:1', true],
    ]);
    // What reached WhatsApp: the text once, then the second file.
    expect(
      routerSent.map((b) => [b.deliveryId, b.text, (b.media as { fileName?: string } | undefined)?.fileName]),
    ).toEqual([
      ['sess-1:25:text', 'two\n[chart.png not sent]', undefined],
      ['sess-1:25:1', undefined, 'b.pdf'],
    ]);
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

  const base = { RELAY_PORT: '20106', RELAY_SECRET: SECRET, RELAY_TENANT: 't1', RELAY_ROUTER_USER: 'router' };

  it('accepts only http://127.0.0.1 as the router url (not localhost, which may be ::1)', () => {
    expect(relayConfigFromEnv({ ...base, RELAY_ROUTER_URL: 'http://127.0.0.1:20007' })?.routerUrl).toBe(
      'http://127.0.0.1:20007',
    );
    for (const url of [
      'http://localhost:20006',
      'http://[::1]:20006',
      'http://10.0.0.1:20006',
      'https://127.0.0.1:1',
    ]) {
      expect(() => relayConfigFromEnv({ ...base, RELAY_ROUTER_URL: url })).toThrow(/127\.0\.0\.1/);
    }
  });

  it('refuses a bad port or a missing tenant', () => {
    expect(() => relayConfigFromEnv({ ...base, RELAY_PORT: 'x' })).toThrow(/port/);
    expect(() => relayConfigFromEnv({ ...base, RELAY_TENANT: undefined })).toThrow(/RELAY_TENANT/);
  });

  it('fails closed without RELAY_ROUTER_USER instead of sending the secret unchecked', () => {
    expect(() => relayConfigFromEnv({ ...base, RELAY_ROUTER_USER: undefined })).toThrow(
      /RELAY_ROUTER_USER is required/,
    );
    expect(() => relayConfigFromEnv({ ...base, RELAY_ROUTER_USER: '' })).toThrow(/RELAY_ROUTER_USER is required/);
  });
});
