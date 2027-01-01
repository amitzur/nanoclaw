/**
 * Relay channel through the real host router: a message the (fake) router
 * POSTs lands in the inbound DB of the agent it names, in the relay
 * instance's messaging group, and a native WhatsApp chat on the same jid
 * keeps its own wiring. The adapter's setup is wired to routeInbound the
 * way src/index.ts wires every adapter.
 */
import Database from 'better-sqlite3';
import fs from 'fs';
import http from 'http';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { TEST_DIR } = vi.hoisted(() => ({ TEST_DIR: `/tmp/nanoclaw-relay-host-test-${process.pid}` }));
vi.mock('../config.js', async () => {
  const actual = await vi.importActual<typeof import('../config.js')>('../config.js');
  return { ...actual, DATA_DIR: TEST_DIR };
});
vi.mock('../container-runner.js', () => ({
  wakeContainer: vi.fn().mockResolvedValue(undefined),
  isContainerRunning: vi.fn().mockReturnValue(false),
  getActiveContainerCount: vi.fn().mockReturnValue(0),
  killContainer: vi.fn(),
}));

import {
  closeDb,
  createAgentGroup,
  createMessagingGroup,
  createMessagingGroupAgent,
  initTestDb,
  runMigrations,
} from '../db/index.js';
import { getMessagingGroupAgents, getMessagingGroupWithAgentCount } from '../db/messaging-groups.js';
import { getSessionsByAgentGroup } from '../db/sessions.js';
import { inboundDbPath } from '../mailbox/sqlite/paths.js';
import { routeInbound } from '../router.js';
import { sessionDir } from '../session-manager.js';
import { createRelayAdapter, type RelayAdapter } from './relay.js';

const SECRET = 'c'.repeat(64);
const JID = '972501234567@s.whatsapp.net';
const now = () => new Date().toISOString();

let adapter: RelayAdapter;
let routed: Promise<void>[];

beforeEach(async () => {
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
  fs.mkdirSync(TEST_DIR, { recursive: true });
  await runMigrations(await initTestDb());
  for (const [id, name] of [
    ['ag-dana', 'dana'],
    ['ag-other', 'other'],
  ]) {
    await createAgentGroup({ id, name, folder: name, agent_provider: null, created_at: now() });
  }
  routed = [];
  adapter = createRelayAdapter({ port: 0, secret: SECRET, routerUrl: 'http://127.0.0.1:1', tenant: 't1' });
  await adapter.setup({
    onInbound(platformId, threadId, message) {
      // As src/index.ts does for every adapter.
      routed.push(
        routeInbound({
          channelType: adapter.channelType,
          instance: adapter.instance ?? adapter.channelType,
          platformId,
          threadId,
          message: {
            id: message.id,
            kind: message.kind,
            content: JSON.stringify(message.content),
            timestamp: message.timestamp,
            isMention: message.isMention,
            isGroup: message.isGroup,
          },
        }),
      );
    },
    onInboundEvent: () => {},
    onMetadata: () => {},
    onAction: async () => 'accepted' as const,
  });
});

afterEach(async () => {
  await adapter.teardown();
  await closeDb();
  fs.rmSync(TEST_DIR, { recursive: true, force: true });
});

/** POSTs with node:http (no proxy from the environment on loopback). */
function post(body: unknown, secret = SECRET): Promise<number> {
  const data = JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: adapter.port(),
        path: '/v1/inbound',
        method: 'POST',
        agent: false,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${secret}` },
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

const dm = (id: string, text: string, agent = 'dana') => ({
  v: 1,
  id,
  agent,
  chat: { kind: 'dm', jid: JID },
  sender: { phone: '972501234567', jid: JID, name: 'Dana' },
  timestamp: now(),
  text,
});

function inboxTexts(agentGroupId: string, sessionId: string): string[] {
  const db = new Database(inboundDbPath(agentGroupId, sessionId), { readonly: true });
  const rows = db.prepare('SELECT content FROM messages_in ORDER BY seq').all() as { content: string }[];
  db.close();
  return rows.map((r) => JSON.parse(r.content).text as string);
}

describe('relay → host router', () => {
  it("writes a relayed DM into the named agent's session, in the relay messaging group", async () => {
    expect(await post(dm('M1', 'hello'))).toBe(200);
    expect(await post(dm('M2', 'again'))).toBe(200);
    await Promise.all(routed);

    const found = await getMessagingGroupWithAgentCount('whatsapp', JID, 'relay');
    const sessions = await getSessionsByAgentGroup('ag-dana');
    expect(sessions).toHaveLength(1);
    expect(sessions[0].messaging_group_id).toBe(found!.mg.id);
    expect(inboxTexts('ag-dana', sessions[0].id)).toEqual(['hello', 'again']);
    expect(await getSessionsByAgentGroup('ag-other')).toHaveLength(0);
  });

  it('leaves a native WhatsApp chat on the same jid, and its wiring, alone', async () => {
    await createMessagingGroup({
      id: 'mg-native',
      channel_type: 'whatsapp',
      platform_id: JID,
      name: 'native',
      is_group: 0,
      unknown_sender_policy: 'public',
      created_at: now(),
    });
    await createMessagingGroupAgent({
      id: 'mga-native',
      messaging_group_id: 'mg-native',
      agent_group_id: 'ag-other',
      engage_mode: 'pattern',
      engage_pattern: '.',
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: 'shared',
      priority: 0,
      created_at: now(),
    });

    expect(await post(dm('M1', 'hello'))).toBe(200);
    await Promise.all(routed);

    const [session] = await getSessionsByAgentGroup('ag-dana');
    expect(session.messaging_group_id).not.toBe('mg-native');
    expect(inboxTexts('ag-dana', session.id)).toEqual(['hello']);
    expect(await getSessionsByAgentGroup('ag-other')).toHaveLength(0);
  });

  it("writes a relayed voice note into the session's inbox folder, as the native adapter's are", async () => {
    const audio = Buffer.from('OggS not really opus');
    const media = [
      { kind: 'voice', mimeType: 'audio/ogg; codecs=opus', size: audio.length, data: audio.toString('base64') },
    ];
    expect(await post({ ...dm('M1', ''), media })).toBe(200);
    await Promise.all(routed);

    const [session] = await getSessionsByAgentGroup('ag-dana');
    const db = new Database(inboundDbPath('ag-dana', session.id), { readonly: true });
    const row = db.prepare('SELECT content FROM messages_in').get() as { content: string };
    db.close();
    const [att] = JSON.parse(row.content).attachments as Array<Record<string, unknown>>;
    expect(att).toMatchObject({
      type: 'voice',
      isVoiceNote: true,
      localPath: expect.stringMatching(/^inbox\/.+\/voice-\d+\.ogg$/),
    });
    expect(att.data).toBeUndefined(); // the file holds it, not the DB
    expect(fs.readFileSync(path.join(sessionDir('ag-dana', session.id), att.localPath as string))).toEqual(audio);
  });

  // OPEN DECISION (clawhouse#68, "Open: group voice notes" in the PR body): a group voice note has
  // no caption, so it can't match the group wiring's `\b{name}\b` pattern, and the wiring's
  // `ignored_message_policy: 'drop'` throws it away. This pins today's behaviour. If relay group
  // wirings move to `accumulate`, flip the last two assertions: a session exists and the row is
  // stored, not triggering, with its attachment in the inbox.
  it('drops a group voice note today: no caption, so no mention of the agent (open decision)', async () => {
    const GROUP = '120363000000000000@g.us';
    const audio = Buffer.from('OggS not really opus');
    const media = [
      { kind: 'voice', mimeType: 'audio/ogg; codecs=opus', size: audio.length, data: audio.toString('base64') },
    ];
    expect(await post({ ...dm('G1', ''), chat: { kind: 'group', jid: GROUP }, media })).toBe(200);
    await Promise.all(routed);

    const found = await getMessagingGroupWithAgentCount('whatsapp', GROUP, 'relay');
    expect(await getMessagingGroupAgents(found!.mg.id)).toMatchObject([
      {
        agent_group_id: 'ag-dana',
        engage_mode: 'pattern',
        engage_pattern: '\\bdana\\b',
        ignored_message_policy: 'drop',
      },
    ]);
    // Dropped: no session, no row in any inbound.db, so nothing written to an inbox folder either.
    const sessions = await getSessionsByAgentGroup('ag-dana');
    expect(sessions).toHaveLength(0);
    expect(sessions.flatMap((s) => inboxTexts('ag-dana', s.id))).toEqual([]);
  });

  it('routes nothing for a bad secret', async () => {
    expect(await post(dm('M1', 'hello'), 'd'.repeat(64))).toBe(401);
    expect(routed).toHaveLength(0);
    expect(await getMessagingGroupWithAgentCount('whatsapp', JID, 'relay')).toBeFalsy();
  });
});
