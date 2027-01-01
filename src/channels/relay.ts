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
 *                   {v:1, id, agent, chat:{kind:'dm'|'group', jid}, sender:{phone, jid, name?}, timestamp,
 *                    text, media?}
 *                   2xx accepted (a repeated id is dropped), 400 bad body/unknown v,
 *                   401 bad secret, 404 unknown agent, 413 body over 35 MiB.
 *                   `text` may be "" only when `media` is present. `media` (clawhouse#47) is a
 *                   list of attachments, handed to the host like the native adapter's, which
 *                   saves them to the session inbox; see relay-media.ts.
 *   here → router   POST <RELAY_ROUTER_URL>/v1/outbound
 *                   X-Clawhouse-Tenant: <RELAY_TENANT>, Authorization: Bearer <secret>
 *                   {v:1, tenant?, chat:{jid}, text?, media?:{kind, mimeType, data, fileName?}, deliveryId?}
 *                   One attachment per request: a reply with files is one request per file, the
 *                   text as the first one's caption.
 *                   → 200 {id}. The router checks header and bearer before it reads the
 *                   body; `tenant`, when sent, must equal the header. 413 (too big) is
 *                   logged and dropped; anything else non-2xx (408, 5xx, ...) or a reset
 *                   throws, so the host retries with the same deliveryId, which the router
 *                   sends once. Contract: the router README's "Outbound wire format".
 *
 * Chats are WhatsApp chats, so the adapter is channelType 'whatsapp' (user
 * ids, approvals resolve exactly as for a native WhatsApp chat) on its own
 * instance 'relay', so it never collides with a native adapter.
 *
 * The router is the access gate: a chat reaches this tenant only after the
 * operator mapped it. So on a chat's first message the adapter creates the
 * messaging group ('public') and wires it to the agent the router named.
 *
 * Wirings the adapter creates carry the id prefix `mga-relay-`. When the
 * router later names a different agent for the chat (the operator remapped it
 * inside this tenant), the adapter moves the chat: it wires the new agent and
 * deletes its own old wirings, with their channel destinations. A wiring the
 * adapter did not create (made with `ncl wirings create`, say) means the
 * tenant configured the chat itself; then nothing is rewired and the router's
 * agent name is ignored for that chat. A denied chat stays denied.
 *
 * Enabled by RELAY_PORT + RELAY_SECRET in .env; RELAY_TENANT and
 * RELAY_ROUTER_USER are then required.
 */
import crypto from 'crypto';
import fs from 'fs';
import http from 'http';

import { readEnvFile } from '../env.js';
import { log } from '../log.js';
import { getAgentGroup, getAgentGroupByFolder, getAllAgentGroups } from '../db/agent-groups.js';
import { getDb, hasTable } from '../db/connection.js';
import {
  createMessagingGroupAgent,
  createMessagingGroupIfAbsent,
  deleteMessagingGroupAgent,
  getMessagingGroupAgents,
  getMessagingGroupWithAgentCount,
} from '../db/messaging-groups.js';
import { isUniqueViolation } from '../db/errors.js';
import { getSessionsByAgentGroup } from '../db/sessions.js';
import { deleteDestination, getDestinationByTarget } from '../modules/agent-to-agent/db/agent-destinations.js';
import type { AgentGroup, MessagingGroupAgent } from '../types.js';
import { normalizeOptions } from './ask-question.js';
import { resolveUnknownSenderPolicy, resolveWiringDefaults } from './channel-defaults.js';
import { registerChannelAdapter } from './channel-registry.js';
import { formatForWhatsApp } from './relay-format.js';
import {
  fileNotSentNote,
  fileRefusedNote,
  inboundAttachments,
  MAX_CAPTION,
  parseInboundMedia,
  type RelayInboundMedia,
  type RelayOutboundMedia,
  toRelayMedia,
  withNotes,
} from './relay-media.js';
import {
  renderAmbiguousReply,
  renderCardText,
  renderQuestionText,
  resolveQuestionReply,
  settleAnswer,
  type TrackedQuestion,
} from './whatsapp.js';
import type { ChannelAdapter, ChannelDefaults, ChannelSetup, OutboundFile, OutboundMessage } from './adapter.js';

export const RELAY_CHANNEL_TYPE = 'whatsapp';
export const RELAY_INSTANCE = 'relay';
export const INBOUND_PATH = '/v1/inbound';
export const OUTBOUND_PATH = '/v1/outbound';
/** Names the speaking tenant; the router finds the secret by it before reading the body. */
export const TENANT_HEADER = 'x-clawhouse-tenant';

// Media rides inline as base64 (clawhouse#47): 25 MiB of file is ~33.4 MiB
// of base64, plus the rest of the message.
export const MAX_BODY = 35 * 1024 * 1024;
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
  // 127.0.0.1 only: the listener check reads IPv4-reachable sockets, so a name
  // like `localhost` that may resolve to ::1 would connect past it.
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
    throw new Error(`RELAY_ROUTER_URL must be http://127.0.0.1:<port>: ${routerUrl}`);
  }
  // Without it the secret would go to whoever holds the router port.
  if (!env.RELAY_ROUTER_USER) {
    throw new Error('RELAY_ROUTER_USER is required with RELAY_PORT (the user the router runs as)');
  }
  return {
    port,
    secret: env.RELAY_SECRET,
    routerUrl,
    tenant: env.RELAY_TENANT,
    checkRouter: procListenerCheck(env.RELAY_ROUTER_USER),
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

// --- Outbound wire ----------------------------------------------------------

export type { RelayOutboundMedia } from './relay-media.js';

/** A reply's content: text is required without media, and is the caption with it. */
export interface RelayOutboundBody {
  text?: string;
  media?: RelayOutboundMedia;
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
  /** clawhouse#47 attachments, checked by parseInboundMedia. */
  media?: RelayInboundMedia[];
}

/** Per-field caps, in UTF-16 units. `text` is WhatsApp's own message limit. */
export const FIELD_MAX = {
  id: 256,
  agent: 256,
  jid: 128,
  phone: 32,
  name: 256,
  timestamp: 40,
  text: 65_536,
} as const;

/** A non-empty string of at most `max` units. */
const isStr = (x: unknown, max: number): x is string => typeof x === 'string' && x.length > 0 && x.length <= max;

// ISO 8601 with a zone, as the router writes it (Date#toISOString).
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;
const isTimestamp = (x: unknown): x is string =>
  isStr(x, FIELD_MAX.timestamp) && ISO_RE.test(x) && !Number.isNaN(Date.parse(x));

/** The parsed message, or the status to answer with. */
export function parseInbound(body: string): RelayInbound | 400 {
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
  if (!isStr(m.id, FIELD_MAX.id) || !isStr(m.agent, FIELD_MAX.agent) || !isTimestamp(m.timestamp)) return 400;
  if (m.media !== undefined && !parseInboundMedia(m.media)) return 400;
  // Empty text only as a media message without a caption.
  if (typeof m.text !== 'string' || m.text.length > FIELD_MAX.text || (m.text === '' && !m.media)) return 400;
  if (!chat || (chat.kind !== 'dm' && chat.kind !== 'group') || !isStr(chat.jid, FIELD_MAX.jid)) return 400;
  if (!sender || typeof sender !== 'object') return 400;
  if (!isStr(sender.phone, FIELD_MAX.phone) || !isStr(sender.jid, FIELD_MAX.jid)) return 400;
  if (sender.name !== undefined && (typeof sender.name !== 'string' || sender.name.length > FIELD_MAX.name)) {
    return 400;
  }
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

/** Wirings this adapter made carry this id prefix; only those it may move. */
export const RELAY_WIRING_PREFIX = 'mga-relay-';
export const isRelayWiring = (id: string) => id.startsWith(RELAY_WIRING_PREFIX);

/** Drop the agent's destination row for the chat, if the agent-to-agent module keeps them. */
async function dropChannelDestination(agentGroupId: string, messagingGroupId: string): Promise<void> {
  if (!(await hasTable(getDb(), 'agent_destinations'))) return;
  const row = await getDestinationByTarget(agentGroupId, 'channel', messagingGroupId);
  if (row) await deleteDestination(agentGroupId, row.local_name);
}

/** Push an agent's destinations into its sessions' inbound.db, so running containers see the change now. */
async function projectDestinations(agentGroupId: string): Promise<void> {
  if (!(await hasTable(getDb(), 'agent_destinations'))) return;
  const { writeDestinations } = await import('../modules/agent-to-agent/write-destinations.js');
  for (const session of await getSessionsByAgentGroup(agentGroupId)) {
    try {
      await writeDestinations(agentGroupId, session.id);
    } catch (err) {
      log.warn('Relay: failed to project destinations', { agentGroupId, sessionId: session.id, err });
    }
  }
}

/**
 * Make sure the chat has a messaging group wired to the agent the router
 * named. First contact wires it; a remap moves the adapter's own wiring to
 * the new agent. A wiring someone else made, or a denied chat, is left alone.
 */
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
  const { mg } = found;
  if (mg.denied_at) return;

  const engage = resolveWiringDefaults(RELAY_INSTANCE, isGroup, agent.name, RELAY_CHANNEL_TYPE);
  let wirings: MessagingGroupAgent[];
  try {
    // Read in the transaction: a wiring the tenant adds meanwhile is never deleted as a remap.
    const rewired = await getDb().transaction(async () => {
      const current = await getMessagingGroupAgents(mg.id);
      if (current.some((w) => w.agent_group_id === agent.id)) return null;
      // The tenant wired this chat itself: its configuration wins.
      if (current.some((w) => !isRelayWiring(w.id))) return null;
      await createMessagingGroupAgent({
        id: newId(RELAY_WIRING_PREFIX.slice(0, -1)),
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
      // A remap: the chat leaves the agents it was on.
      for (const old of current) {
        await deleteMessagingGroupAgent(old.id);
        await dropChannelDestination(old.agent_group_id, mg.id);
      }
      return current;
    });
    if (!rewired) return;
    wirings = rewired;
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return;
  }
  if (wirings.length === 0) {
    log.info('Relay: wired chat to agent', { jid: m.chat.jid, agent: agent.id });
    return;
  }
  const from = wirings.map((w) => w.agent_group_id);
  log.info('Relay: router remapped chat, rewired', { jid: m.chat.jid, from, agent: agent.id });
  for (const id of [agent.id, ...from]) await projectDestinations(id);
}

// --- The adapter ----------------------------------------------------------

export type RelayAdapter = ChannelAdapter & { /** The bound inbound port, once set up. */ port(): number };

export function createRelayAdapter(cfg: RelayConfig): RelayAdapter {
  let server: http.Server | undefined;
  let setupConfig: ChannelSetup;
  const seen = new Set<string>();
  /** Inbound ids still being delivered, so a repeat can wait for the outcome. */
  const inFlight = new Map<string, Promise<number>>();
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

  /**
   * POST one reply to the router; resolves with the WhatsApp message id it
   * returns. A 400 or 413 (malformed or too big: a retry can't help) is
   * logged and dropped: undefined. Any other refusal (401, 403, 408, 5xx,
   * 503 busy included), a timeout or a reset throws, so the host retries with
   * the same deliveryId.
   */
  function sendToRouter(jid: string, out: RelayOutboundBody, deliveryId?: string): Promise<string | undefined> {
    return postToRouter(jid, out, deliveryId).then((id) => id ?? undefined);
  }

  /** sendToRouter, telling a refusal (400/413: null) from a 2xx without an id (undefined). */
  function postToRouter(jid: string, out: RelayOutboundBody, deliveryId?: string): Promise<string | null | undefined> {
    // The secret goes only to a listener the router owns.
    cfg.checkRouter?.(routerPort);
    const body = JSON.stringify({ v: 1, tenant: cfg.tenant, chat: { jid }, ...out, ...(deliveryId && { deliveryId }) });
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
            [TENANT_HEADER]: cfg.tenant,
            authorization: `Bearer ${cfg.secret}`,
          },
          timeout: 30_000,
          agent: false,
        },
        (res) => {
          const status = res.statusCode ?? 0;
          // Decided on the status alone: a refusal carries Connection: close, and its body may be cut off.
          if (status < 200 || status >= 300) {
            res.resume();
            if (status !== 400 && status !== 413) return reject(new Error(`relay router answered ${status}`));
            log.warn(`Relay: router refused a reply as ${status === 413 ? 'too large' : 'malformed'}, dropped`, {
              status,
              jid,
              deliveryId,
              bytes: Buffer.byteLength(body),
            });
            return resolve(null);
          }
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          // Cut off after a 2xx: the retry's deliveryId gets the first send's id back.
          res.on('error', reject);
          res.on('end', () => {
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

  /**
   * A reply with files: one router request per file (the router takes one
   * attachment each), the text as the first one's caption. A file that can't
   * go (over 16 MiB, empty) becomes a note in the text instead. Text too long
   * for a caption goes first, on its own. Each request has its own
   * deliveryId, derived from the message's, so a retry of the whole reply
   * sends every part once. Resolves with the first part's message id.
   *
   * Files are checked by size up front and base64-encoded one at a time, as
   * each part goes, so a reply never holds every file's base64 at once. If the
   * router refuses the captioned part (400/413), the caption goes on its own
   * with a note, so the text isn't lost with the file.
   */
  async function sendFiles(
    jid: string,
    text: string | undefined,
    files: OutboundFile[],
    deliveryId?: string,
  ): Promise<string | undefined> {
    const sendable: OutboundFile[] = [];
    const notes: string[] = [];
    for (const f of files) {
      const note = fileNotSentNote(f);
      if (note) notes.push(note);
      else sendable.push(f);
    }
    if (notes.length) log.warn('Relay: files not sent', { jid, deliveryId, notSent: notes.length });
    const body = withNotes(text ? formatForWhatsApp(text) : '', notes);
    const captioned = !!body && sendable.length > 0 && body.length <= MAX_CAPTION;
    const parts: Array<{ text?: string; file?: OutboundFile }> = [];
    if (body && !captioned) parts.push({ text: body });
    sendable.forEach((file, i) => parts.push(captioned && i === 0 ? { text: body, file } : { file }));
    let first: string | undefined;
    for (const [i, part] of parts.entries()) {
      const partId = deliveryId && (i === 0 ? deliveryId : `${deliveryId}:${i}`);
      let out: RelayOutboundBody = { ...(part.text && { text: part.text }) };
      if (part.file) {
        const media: RelayOutboundMedia | string = toRelayMedia(part.file);
        if (typeof media === 'string') throw new Error('relay: a checked file failed its check'); // unreachable
        out = { ...out, media };
      }
      let id = await postToRouter(jid, out, partId);
      if (id === null && part.file && part.text) {
        // The captioned file was refused: send the text alone, with a note for the file.
        id = await postToRouter(
          jid,
          { text: withNotes(part.text, [fileRefusedNote(part.file)]) },
          partId && `${partId}:text`,
        );
      }
      if (i === 0) first = id ?? undefined;
    }
    return first;
  }

  async function handleInbound(m: RelayInbound): Promise<number> {
    const agent = await resolveAgent(m.agent);
    if (!agent) return 404;
    // A repeat while the first is still being delivered gets that delivery's outcome, failure included.
    const pending = inFlight.get(m.id);
    if (pending) return pending;
    if (!markSeen(m.id)) return 200;
    const run = deliverInbound(m, agent).catch((err: unknown) => {
      seen.delete(m.id); // not delivered: let the router's retry through
      throw err;
    });
    inFlight.set(m.id, run);
    try {
      return await run;
    } finally {
      inFlight.delete(m.id);
    }
  }

  async function deliverInbound(m: RelayInbound, agent: AgentGroup): Promise<number> {
    const run = provisioning.then(() => provision(m, agent));
    provisioning = run.catch(() => undefined);
    await run;

    // Attachments go to the host inline, as the native adapter's do: the host
    // writes them to inbox/<id>/ and the agent is told where. One it won't get
    // (omitted by the router, or too big) becomes a note in the text.
    const { attachments, notes } = m.media ? inboundAttachments(m.media) : { attachments: [], notes: [] };
    // The attachments hold each base64 string now; the parsed body lets go of
    // its reference, so the string is freed with the attachments once the host
    // has them, not when this message's delivery settles.
    for (const e of m.media ?? []) delete (e as { data?: string }).data;
    const text = withNotes(m.text, notes);
    if (m.media) {
      log.info('Relay: inbound media', { id: m.id, attached: attachments.length, dropped: notes.length });
    }

    // A reply to a pending question is an answer, not conversation; a message with media never is.
    const reply = m.media
      ? ({ kind: 'none' } as const)
      : resolveQuestionReply(m.text, m.chat.jid, undefined, pendingQuestions.values());
    if (reply.kind === 'ambiguous') {
      await sendToRouter(m.chat.jid, { text: renderAmbiguousReply(m.text.trim().split(/\s+/)[0], reply.candidates) });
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
        () =>
          sendToRouter(m.chat.jid, {
            text: `${reply.label} by ${who}${title ? ` — ${title}` : ''} (${reply.questionId})`,
          }),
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
        text,
        sender: m.sender.jid,
        senderName: m.sender.name || m.sender.phone,
        ...(attachments.length > 0 && { attachments }),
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
        if (res.headersSent) return;
        chunks.length = 0;
        // Closed once the answer is out, not before: a destroy now could cut it off.
        res.writeHead(413, { connection: 'close' }).end(() => req.destroy());
      } else chunks.push(c);
    });
    req.on('end', () => {
      if (size > MAX_BODY) return;
      const raw = Buffer.concat(chunks);
      chunks.length = 0; // a body is up to 35 MiB: don't hold it twice
      const m = parseInbound(raw.toString('utf8'));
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
        const msgId = await sendToRouter(platformId, { text: formatForWhatsApp(text) }, message.deliveryId);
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
      if (message.files?.length) return sendFiles(platformId, text, message.files, message.deliveryId);
      if (!text) {
        log.warn('Relay: outbound message has no text to send — skipping', { platformId, type: content.type });
        return undefined;
      }
      return sendToRouter(platformId, { text: formatForWhatsApp(text) }, message.deliveryId);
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
