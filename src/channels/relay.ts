/**
 * Relay channel: this install's end of a shared WhatsApp number.
 *
 * A router outside this install owns the one WhatsApp connection and maps
 * each chat to one tenant's agent. It POSTs every message it accepts for this
 * tenant to a loopback HTTP listener here, and this adapter POSTs the agent's
 * replies back to the router, which sends them only into chats mapped to this
 * tenant. Both directions carry the same per-tenant shared secret as a bearer.
 *
 * Wire (version 1, JSON):
 *   router → here   POST http://127.0.0.1:<RELAY_PORT>/v1/inbound
 *                   {v:1, id, agent, chat:{kind:'dm'|'group', jid}, sender:{phone, jid, name?}, timestamp, text}
 *                   2xx accepted (a repeated id is dropped), 400 bad body/unknown v,
 *                   401 bad secret, 404 unknown agent.
 *   here → router   POST <RELAY_ROUTER_URL>/v1/outbound
 *                   {v:1, tenant, chat:{jid}, text, deliveryId?} → 2xx {id}
 *
 * Chats are WhatsApp chats, so the adapter is channelType 'whatsapp' (user
 * ids, formatting, approvals resolve exactly as for a native WhatsApp chat)
 * on its own instance 'relay', so it never collides with a native adapter.
 *
 * The router is the access gate: a chat reaches this tenant only after the
 * operator mapped it. So on a chat's first message the adapter creates the
 * messaging group ('public') and wires it to the agent the router named. An
 * existing wiring is left alone — the tenant's own configuration wins.
 *
 * Enabled by RELAY_PORT + RELAY_SECRET in .env.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';

import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { getAgentGroup, getAgentGroupByFolder, getAllAgentGroups } from '../db/agent-groups.js';
import {
  createMessagingGroupAgent,
  createMessagingGroupIfAbsent,
  getMessagingGroupAgentByPair,
  getMessagingGroupWithAgentCount,
} from '../db/messaging-groups.js';
import { isUniqueViolation } from '../db/errors.js';
import type { AgentGroup } from '../types.js';
import { normalizeOptions } from './ask-question.js';
import { resolveUnknownSenderPolicy, resolveWiringDefaults } from './channel-defaults.js';
import { registerChannelAdapter } from './channel-registry.js';
import {
  formatWhatsApp,
  renderAmbiguousReply,
  renderCardText,
  renderQuestionText,
  resolveQuestionReply,
  settleAnswer,
  type TrackedQuestion,
} from './whatsapp.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, OutboundMessage } from './adapter.js';

export const RELAY_CHANNEL_TYPE = 'whatsapp';
export const RELAY_INSTANCE = 'relay';
export const INBOUND_PATH = '/v1/inbound';
export const OUTBOUND_PATH = '/v1/outbound';

const MAX_BODY = 1024 * 1024;
const SEEN_MAX = 2000;
const PENDING_QUESTIONS_MAX = 100;

export const RELAY_DEFAULTS: ChannelDefaults = {
  // Every DM the router relays is for this agent; in groups, the agent's name.
  dm: { engageMode: 'pattern', engagePattern: '.', threads: false, unknownSenderPolicy: 'public' },
  group: { engageMode: 'pattern', engagePattern: '\\b{name}\\b', threads: false, unknownSenderPolicy: 'public' },
  mentions: 'dm-only',
};

export interface RelayConfig {
  /** Loopback port the router delivers to; 0 picks a free one (tests). */
  port: number;
  secret: string;
  /** Base URL of the router's outbound listener, e.g. http://127.0.0.1:20006. */
  routerUrl: string;
  /** This tenant's name, as the router knows it. */
  tenant: string;
  /** Throws unless the router (and only it) listens on the router port. Runs before the secret is sent. */
  checkRouter?: (port: number) => void;
}

// --- Config -------------------------------------------------------------

const ENV_KEYS = ['RELAY_PORT', 'RELAY_SECRET', 'RELAY_ROUTER_URL', 'RELAY_TENANT', 'RELAY_ROUTER_USER'];

/** RELAY_PORT and RELAY_SECRET enable the channel; null means not configured. */
export function relayConfigFromEnv(env: Record<string, string | undefined>): RelayConfig | null {
  if (!env.RELAY_PORT || !env.RELAY_SECRET) return null;
  const port = Number(env.RELAY_PORT);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error(`RELAY_PORT is not a port: ${env.RELAY_PORT}`);
  if (!env.RELAY_TENANT) throw new Error('RELAY_TENANT is required with RELAY_PORT');
  const routerUrl = env.RELAY_ROUTER_URL || 'http://127.0.0.1:20006';
  const url = new URL(routerUrl);
  if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error(`RELAY_ROUTER_URL must be a loopback http URL: ${routerUrl}`);
  }
  const routerUser = env.RELAY_ROUTER_USER;
  return {
    port,
    secret: env.RELAY_SECRET,
    routerUrl,
    tenant: env.RELAY_TENANT,
    checkRouter: routerUser ? procListenerCheck(routerUser) : undefined,
  };
}

// --- Who listens on the router port --------------------------------------

const LISTEN = '0A';
const LOOPBACK_REACHABLE = new Set([
  '0100007F', // 127.0.0.1
  '00000000', // 0.0.0.0
  '00000000000000000000000000000000', // ::
  '0000000000000000FFFF00000100007F', // ::ffff:127.0.0.1
  '0000000000000000FFFF000000000000', // ::ffff:0.0.0.0
]);

/** The uids of every listening socket a connect to 127.0.0.1:port could reach, from /proc/net/tcp{,6} text. */
export function listenerUids(port: number, tables: string[]): number[] {
  const uids = new Set<number>();
  for (const table of tables) {
    for (const line of table.split('\n').slice(1)) {
      const f = line.trim().split(/\s+/);
      if (f.length < 8 || f[3] !== LISTEN) continue;
      const [addr, hexPort] = f[1].split(':');
      if (parseInt(hexPort, 16) !== port || !LOOPBACK_REACHABLE.has(addr)) continue;
      uids.add(Number(f[7]));
    }
  }
  return [...uids];
}

/**
 * Before the secret goes out, check that the router's user, and only it,
 * listens on the router port. Loopback ports are first-come: with the router
 * down, another local user could bind its port and collect this tenant's
 * bearer (and with it, the right to speak as this tenant).
 */
export function procListenerCheck(
  user: string,
  read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): (port: number) => void {
  return (port) => {
    let uid: number | null = null;
    for (const line of read('/etc/passwd').split('\n')) {
      const f = line.split(':');
      if (f[0] === user && f.length >= 3) uid = Number(f[2]);
    }
    if (uid === null) throw new Error(`no user ${user}`);
    const tables = ['/proc/self/net/tcp', '/proc/self/net/tcp6'].map((p) => {
      try {
        return read(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT' && p.endsWith('6')) return '';
        throw e;
      }
    });
    const uids = listenerUids(port, tables);
    if (uids.length === 0) throw new Error(`router not listening on ${port}`);
    const other = uids.find((u) => u !== uid);
    if (other !== undefined) throw new Error(`router port ${port} held by uid ${other}, not ${user}`);
  };
}

// --- Inbound validation ---------------------------------------------------

interface RelayInbound {
  v: 1;
  id: string;
  agent: string;
  chat: { kind: 'dm' | 'group'; jid: string };
  sender: { phone: string; jid: string; name?: string };
  timestamp: string;
  text: string;
}

const isStr = (x: unknown): x is string => typeof x === 'string' && x.length > 0;

/** The parsed message, or the status to answer with. */
function parseInbound(body: string): RelayInbound | 400 {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(body) as Record<string, unknown>;
    // eslint-disable-next-line no-catch-all/no-catch-all -- an unparseable body is the sender's error: 400
  } catch {
    return 400;
  }
  if (!m || typeof m !== 'object' || m.v !== 1) return 400;
  const chat = m.chat as Record<string, unknown> | undefined;
  const sender = m.sender as Record<string, unknown> | undefined;
  if (!isStr(m.id) || !isStr(m.agent) || !isStr(m.timestamp) || typeof m.text !== 'string') return 400;
  if (!chat || (chat.kind !== 'dm' && chat.kind !== 'group') || !isStr(chat.jid)) return 400;
  if (!sender || !isStr(sender.phone) || !isStr(sender.jid)) return 400;
  if (sender.name !== undefined && typeof sender.name !== 'string') return 400;
  const suffix = chat.kind === 'dm' ? '@s.whatsapp.net' : '@g.us';
  if (!chat.jid.endsWith(suffix)) return 400;
  return m as unknown as RelayInbound;
}

function bearerMatches(header: string | undefined, secret: string): boolean {
  if (!header?.startsWith('Bearer ')) return false;
  const got = Buffer.from(header.slice('Bearer '.length));
  const want = Buffer.from(secret);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

// --- Provisioning ---------------------------------------------------------

/** The router names the agent as the operator typed it: id, then unique name, then folder. */
async function resolveAgent(ref: string): Promise<AgentGroup | undefined> {
  const byId = await getAgentGroup(ref);
  if (byId) return byId;
  const byName = (await getAllAgentGroups()).filter((g) => g.name === ref);
  if (byName.length === 1) return byName[0];
  return getAgentGroupByFolder(ref);
}

const newId = (prefix: string) => `${prefix}-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;

/** Make sure the chat has a messaging group and, if nothing is wired to it yet, wire it to the agent. */
async function provision(m: RelayInbound, agent: AgentGroup): Promise<void> {
  const isGroup = m.chat.kind === 'group';
  let found = await getMessagingGroupWithAgentCount(RELAY_CHANNEL_TYPE, m.chat.jid, RELAY_INSTANCE);
  if (!found) {
    await createMessagingGroupIfAbsent({
      id: newId('mg'),
      channel_type: RELAY_CHANNEL_TYPE,
      platform_id: m.chat.jid,
      instance: RELAY_INSTANCE,
      name: isGroup ? null : m.sender.name || m.sender.phone,
      is_group: isGroup ? 1 : 0,
      unknown_sender_policy: resolveUnknownSenderPolicy(RELAY_INSTANCE, isGroup, RELAY_CHANNEL_TYPE),
      created_at: new Date().toISOString(),
    });
    found = await getMessagingGroupWithAgentCount(RELAY_CHANNEL_TYPE, m.chat.jid, RELAY_INSTANCE);
    if (!found) throw new Error('messaging group vanished after insert');
  }
  const { mg, agentCount } = found;
  // A denied chat stays denied; a wired one keeps its wiring.
  if (mg.denied_at || agentCount > 0) return;
  if (await getMessagingGroupAgentByPair(mg.id, agent.id)) return;
  const engage = resolveWiringDefaults(RELAY_INSTANCE, isGroup, agent.name, RELAY_CHANNEL_TYPE);
  try {
    await createMessagingGroupAgent({
      id: newId('mga'),
      messaging_group_id: mg.id,
      agent_group_id: agent.id,
      engage_mode: engage.engage_mode,
      engage_pattern: engage.engage_pattern,
      sender_scope: 'all',
      ignored_message_policy: 'drop',
      session_mode: engage.session_mode,
      priority: 0,
      threads: engage.threads,
      created_at: new Date().toISOString(),
    });
    log.info('Relay: wired chat to agent', { jid: m.chat.jid, agent: agent.id });
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
}

// --- The adapter ----------------------------------------------------------

export type RelayAdapter = ChannelAdapter & { /** The bound inbound port, once set up. */ port(): number };

export function createRelayAdapter(cfg: RelayConfig): RelayAdapter {
  let server: http.Server | undefined;
  let setupConfig: ChannelSetup;
  const seen = new Set<string>();
  const pendingQuestions = new Map<string, TrackedQuestion>();
  // Provisioning is serialized so two first messages of one chat can't both wire it.
  let provisioning: Promise<unknown> = Promise.resolve();
  const routerUrl = new URL(cfg.routerUrl);
  const routerPort = Number(routerUrl.port || 80);

  function markSeen(id: string): boolean {
    if (seen.has(id)) return false;
    seen.add(id);
    if (seen.size > SEEN_MAX) seen.delete(seen.values().next().value!);
    return true;
  }

  /** POST one text to the router; resolves with the WhatsApp message id it returns. */
  function sendToRouter(jid: string, text: string, deliveryId?: string): Promise<string | undefined> {
    // The secret goes only to a listener the router owns.
    cfg.checkRouter?.(routerPort);
    const body = JSON.stringify({ v: 1, tenant: cfg.tenant, chat: { jid }, text, ...(deliveryId && { deliveryId }) });
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: routerUrl.hostname,
          port: routerPort,
          path: OUTBOUND_PATH,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': Buffer.byteLength(body),
            authorization: `Bearer ${cfg.secret}`,
          },
          timeout: 30_000,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            const status = res.statusCode ?? 0;
            if (status < 200 || status >= 300) return reject(new Error(`relay router answered ${status}`));
            try {
              const id = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: unknown }).id;
              resolve(typeof id === 'string' ? id : undefined);
              // eslint-disable-next-line no-catch-all/no-catch-all -- the router sent it; a body without an id only loses the id
            } catch {
              resolve(undefined);
            }
          });
        },
      );
      req.on('timeout', () => req.destroy(new Error('relay router timed out')));
      req.on('error', reject);
      req.end(body);
    });
  }

  async function handleInbound(m: RelayInbound): Promise<number> {
    const agent = await resolveAgent(m.agent);
    if (!agent) return 404;
    if (!markSeen(m.id)) return 200;
    try {
      const run = provisioning.then(() => provision(m, agent));
      provisioning = run.catch(() => undefined);
      await run;
    } catch (err) {
      seen.delete(m.id); // let the router's retry through
      throw err;
    }

    // A reply to a pending question is an answer, not conversation.
    const reply = resolveQuestionReply(m.text, m.chat.jid, undefined, pendingQuestions.values());
    if (reply.kind === 'ambiguous') {
      await sendToRouter(m.chat.jid, renderAmbiguousReply(m.text.trim().split(/\s+/)[0], reply.candidates));
      return 200;
    }
    if (reply.kind === 'answer') {
      const title = pendingQuestions.get(reply.questionId)?.title;
      const who = m.sender.name || m.sender.phone;
      void settleAnswer(
        pendingQuestions,
        reply.questionId,
        reply.value,
        m.sender.jid,
        (...args) => setupConfig.onAction(...args),
        () => sendToRouter(m.chat.jid, `${reply.label} by ${who}${title ? ` — ${title}` : ''} (${reply.questionId})`),
      ).catch((err: unknown) => log.error('Relay: error answering a question', { err, jid: m.chat.jid }));
      return 200;
    }

    const isGroup = m.chat.kind === 'group';
    await setupConfig.onInbound(m.chat.jid, null, {
      id: m.id,
      kind: 'chat',
      // DMs are addressed to the agent by definition; groups engage on the agent's name.
      isMention: isGroup ? undefined : true,
      isGroup,
      timestamp: m.timestamp,
      content: {
        text: m.text,
        sender: m.sender.jid,
        senderName: m.sender.name || m.sender.phone,
        isGroup,
        chatJid: m.chat.jid,
      },
    });
    return 200;
  }

  function onRequest(req: http.IncomingMessage, res: http.ServerResponse): void {
    const answer = (status: number) => {
      if (!res.headersSent) res.writeHead(status).end();
    };
    if (req.url !== INBOUND_PATH) return answer(404);
    if (req.method !== 'POST') return answer(405);
    if (!bearerMatches(req.headers.authorization, cfg.secret)) {
      req.resume();
      return answer(401);
    }
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        answer(413);
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      const m = parseInbound(Buffer.concat(chunks).toString('utf8'));
      if (m === 400) return answer(400);
      handleInbound(m).then(answer, (err: unknown) => {
        log.error('Relay: inbound failed', { err, id: m.id });
        answer(500);
      });
    });
  }

  return {
    name: 'relay',
    channelType: RELAY_CHANNEL_TYPE,
    instance: RELAY_INSTANCE,
    supportsThreads: false,
    defaults: RELAY_DEFAULTS,

    async setup(config) {
      setupConfig = config;
      server = http.createServer(onRequest);
      await new Promise<void>((resolve, reject) => {
        server!.once('error', reject);
        server!.listen(cfg.port, '127.0.0.1', () => resolve());
      });
      log.info('Relay channel listening', { port: this.port() });
    },

    async teardown() {
      await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
      server = undefined;
    },

    isConnected: () => !!server?.listening,

    port() {
      const addr = server?.address();
      return addr && typeof addr === 'object' ? addr.port : 0;
    },

    async deliver(platformId: string, _threadId: string | null, message: OutboundMessage) {
      const content = message.content as Record<string, unknown>;

      if (content.type === 'ask_question' && content.questionId && content.options) {
        const questionId = content.questionId as string;
        const title = content.title as string;
        if (!title) {
          log.error('ask_question missing required title — skipping delivery', { questionId });
          return undefined;
        }
        const options = normalizeOptions(content.options as never);
        const text = renderQuestionText(questionId, title, content.question as string, options);
        const msgId = await sendToRouter(platformId, formatWhatsApp(text).text, message.deliveryId);
        pendingQuestions.set(questionId, { questionId, chatJid: platformId, title, options, messageId: msgId });
        if (pendingQuestions.size > PENDING_QUESTIONS_MAX) {
          pendingQuestions.delete(pendingQuestions.keys().next().value!);
        }
        return msgId;
      }

      let text: string | undefined;
      if (content.type === 'card') {
        text = renderCardText(
          content.card as Record<string, unknown> | undefined,
          content.fallbackText as string | undefined,
        );
      } else if (content.operation) {
        // Reactions, edits, deletes: the router has no wire for them yet.
        log.debug('Relay: operation not supported, skipping', { operation: content.operation });
        return undefined;
      } else {
        text = (content.markdown as string) || (content.text as string);
      }
      if (message.files?.length) {
        // Media goes through the router in #47; until then the text still goes out.
        log.warn('Relay: file attachments not supported yet, sending text only', {
          platformId,
          files: message.files.map((f) => f.filename),
        });
      }
      if (!text) {
        log.warn('Relay: outbound message has no text to send — skipping', { platformId, type: content.type });
        return undefined;
      }
      return sendToRouter(platformId, formatWhatsApp(text).text, message.deliveryId);
    },
  };
}

registerChannelAdapter('relay', {
  factory: () => {
    const cfg = relayConfigFromEnv(readEnvFile(ENV_KEYS));
    return cfg ? createRelayAdapter(cfg) : null;
  },
  defaults: RELAY_DEFAULTS,
});
