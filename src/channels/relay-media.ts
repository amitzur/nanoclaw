/**
 * Media across the relay (clawhouse#47, #68), both ways, inline as base64.
 *
 * Inbound, the router sends a message's attachments as `media`, a list of
 * `{kind, mimeType, fileName?, size, data}` or, for one it didn't relay,
 * `{kind, mimeType, fileName?, size?, omitted: 'too-large' | 'download-failed'}`.
 * They become the same `content.attachments` entries the native WhatsApp
 * adapter produces (`{type, name, mimeType, data, isVoiceNote?}`), so the host
 * (session-manager's extractAttachmentFiles) writes them to
 * `inbox/<message-id>/<name>` and the agent sees `[voice: … — saved to …]`.
 * Nothing here touches the disk.
 *
 * Outbound, a file the agent sends becomes one `media` per router request,
 * `{kind, mimeType, data, fileName?}`, up to 16 MiB decoded.
 *
 * Contract: the router README's inbound and outbound wire formats, and its
 * src/media.ts (the limits are the same numbers).
 */
import path from 'path';

import { extForMime } from '../attachment-naming.js';
import { isSafeAttachmentName } from '../attachment-safety.js';
import type { OutboundFile } from './adapter.js';

/** The biggest attachment the router relays; a bigger one arrives as `omitted: 'too-large'`. */
export const MAX_INBOUND_MEDIA_BYTES = 25 * 1024 * 1024;
/** The biggest attachment the router sends on (WhatsApp's own limit for media). */
export const MAX_OUTBOUND_MEDIA_BYTES = 16 * 1024 * 1024;
/** The router refuses a caption over this; longer text goes as its own message. */
export const MAX_CAPTION = 4096;
/** Attachments per inbound message. WhatsApp sends one; the cap only bounds a malformed body. */
export const MAX_MEDIA_PER_MESSAGE = 10;
/** Longest file name kept, in UTF-8 bytes (filesystems allow 255). */
export const MAX_FILE_NAME_BYTES = 200;

export const MEDIA_KINDS = ['image', 'video', 'audio', 'voice', 'document', 'sticker'] as const;
export type RelayMediaKind = (typeof MEDIA_KINDS)[number];

/** One inbound attachment as the router sends it, checked by parseInboundMedia. */
export type RelayInboundMedia = {
  kind: RelayMediaKind;
  mimeType: string;
  fileName?: string;
  size?: number;
} & ({ data: string; omitted?: undefined } | { data?: undefined; omitted: 'too-large' | 'download-failed' });

/** One outbound attachment, as the router's parseOutboundMedia reads it. */
export interface RelayOutboundMedia {
  kind: RelayMediaKind;
  mimeType: string;
  /** The file in padded base64. */
  data: string;
  fileName?: string;
}

/** What the host's extractAttachmentFiles writes to the inbox (the native WhatsApp adapter's shape). */
export interface InboundAttachment {
  type: RelayMediaKind;
  name: string;
  mimeType: string;
  data: string;
  size: number;
  isVoiceNote?: true;
}

const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;
const OMITTED = new Set(['too-large', 'download-failed']);
const isKind = (x: unknown): x is RelayMediaKind => MEDIA_KINDS.includes(x as RelayMediaKind);

/** Padded base64's decoded byte count, without decoding; -1 when it isn't padded base64. */
export function decodedLength(b64: string): number {
  if (b64.length % 4 !== 0 || !BASE64_RE.test(b64)) return -1;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/** A checked inbound media list, or null when any entry breaks the wire. */
export function parseInboundMedia(x: unknown): RelayInboundMedia[] | null {
  if (!Array.isArray(x) || x.length === 0 || x.length > MAX_MEDIA_PER_MESSAGE) return null;
  for (const e of x as Array<Record<string, unknown> | null>) {
    if (!e || typeof e !== 'object' || !isKind(e.kind)) return null;
    if (typeof e.mimeType !== 'string' || e.mimeType.length === 0 || e.mimeType.length > 256) return null;
    if (e.fileName !== undefined && (typeof e.fileName !== 'string' || e.fileName.length > 1024)) return null;
    if (e.size !== undefined && (!Number.isSafeInteger(e.size) || (e.size as number) < 0)) return null;
    const hasData = e.data !== undefined;
    if (hasData === (e.omitted !== undefined)) return null; // exactly one of them
    if (hasData && (typeof e.data !== 'string' || e.data === '' || decodedLength(e.data) < 0)) return null;
    if (!hasData && !OMITTED.has(e.omitted as string)) return null;
  }
  return x as RelayInboundMedia[];
}

/**
 * A file name that stays inside the message's inbox folder: the base name,
 * without control characters, at most MAX_FILE_NAME_BYTES (the extension
 * kept). Undefined when nothing safe is left.
 */
export function sanitizeFileName(name: string | undefined): string | undefined {
  if (!name) return undefined;
  // eslint-disable-next-line no-control-regex
  let base = (name.split(/[/\\]/).pop() ?? '').replace(/[\x00-\x1f\x7f]/g, '').trim();
  if (Buffer.byteLength(base, 'utf8') > MAX_FILE_NAME_BYTES) {
    const ext = path.extname(base);
    const keep = ext.length > 0 && ext.length <= 16 ? ext : '';
    let stem = base.slice(0, base.length - keep.length);
    while (Buffer.byteLength(stem + keep, 'utf8') > MAX_FILE_NAME_BYTES) stem = [...stem].slice(0, -1).join('');
    base = (stem.trimEnd() || 'file') + keep;
  }
  return isSafeAttachmentName(base) ? base : undefined;
}

/** Extension for a generated name: by MIME type, else by kind (voice notes are Ogg Opus). */
const KIND_EXT: Record<RelayMediaKind, string> = {
  image: 'jpg',
  video: 'mp4',
  audio: 'ogg',
  voice: 'ogg',
  document: 'bin',
  sticker: 'webp',
};

/**
 * A size in MiB to two decimals, rounded up: a note about a size over a limit
 * never prints the limit itself (16 MiB + 1 byte is "16.01 MiB", not "16.00").
 */
export const mb = (bytes: number) => `${(Math.ceil((bytes / (1024 * 1024)) * 100) / 100).toFixed(2)} MiB`;

/** The note the agent reads for an attachment it doesn't get. Same wording as the native adapter for a failed download. */
function omittedNote(
  kind: RelayMediaKind,
  name: string | undefined,
  reason: 'too-large' | 'download-failed',
  size?: number,
) {
  const what = name ? `${kind} ${name}` : kind;
  if (reason === 'download-failed') return `[${what} could not be downloaded]`;
  return `[${what} not received: too large${size !== undefined ? ` (${mb(size)})` : ''}]`;
}

/**
 * The router's media as host attachments, plus a note for each one the
 * agent won't get (omitted by the router, or decoded over 25 MiB here).
 */
export function inboundAttachments(
  media: RelayInboundMedia[],
  now: number = Date.now(),
): { attachments: InboundAttachment[]; notes: string[] } {
  const attachments: InboundAttachment[] = [];
  const notes: string[] = [];
  const used = new Set<string>();
  media.forEach((m, i) => {
    const given = sanitizeFileName(m.fileName);
    if (m.data === undefined) return notes.push(omittedNote(m.kind, given, m.omitted, m.size));
    const size = decodedLength(m.data);
    if (size > MAX_INBOUND_MEDIA_BYTES) return notes.push(omittedNote(m.kind, given, 'too-large', size));
    let name = given ?? `${m.kind}-${now}${i > 0 ? `-${i}` : ''}.${extForMime(m.mimeType) || KIND_EXT[m.kind]}`;
    // The host never overwrites a file in the inbox: two of one name would lose the second.
    const ext = path.extname(name);
    const stem = path.basename(name, ext);
    for (let n = 2; used.has(name); n++) name = `${stem}-${n}${ext}`;
    used.add(name);
    attachments.push({
      type: m.kind,
      name,
      mimeType: m.mimeType,
      data: m.data,
      size,
      ...(m.kind === 'voice' && { isVoiceNote: true as const }),
    });
  });
  return { attachments, notes };
}

/** The text with the notes on their own lines after it. */
export function withNotes(text: string, notes: string[]): string {
  if (notes.length === 0) return text;
  return text ? `${text}\n${notes.join('\n')}` : notes.join('\n');
}

// --- Outbound -------------------------------------------------------------

const EXT_MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  svg: 'image/svg+xml',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  webm: 'video/webm',
  '3gp': 'video/3gpp',
  mp3: 'audio/mpeg',
  ogg: 'audio/ogg; codecs=opus',
  opus: 'audio/ogg; codecs=opus',
  m4a: 'audio/mp4',
  aac: 'audio/aac',
  wav: 'audio/wav',
  amr: 'audio/amr',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  html: 'text/html',
  json: 'application/json',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};

export function mimeForFileName(name: string): string {
  return EXT_MIME[path.extname(name).slice(1).toLowerCase()] ?? 'application/octet-stream';
}

// What WhatsApp plays or shows inline; the same sets as the native adapter's buildMediaMessage.
const INLINE: Record<string, RelayMediaKind> = {
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/gif': 'image',
  'image/webp': 'image',
  'video/mp4': 'video',
  'video/quicktime': 'video',
  'video/x-msvideo': 'video',
  'video/x-matroska': 'video',
  'audio/mpeg': 'audio',
  'audio/ogg': 'audio',
  'audio/mp4': 'audio',
  'audio/aac': 'audio',
  'audio/wav': 'audio',
};

/** The kind WhatsApp should send a file as; anything it doesn't show inline goes as a document. */
export function kindForMime(mime: string): RelayMediaKind {
  return INLINE[mime.split(';')[0].trim().toLowerCase()] ?? 'document';
}

/** The note to send instead of a file that can't go (empty, over 16 MiB), else undefined. Reads only the size. */
export function fileNotSentNote(file: OutboundFile): string | undefined {
  const label = sanitizeFileName(file.filename) ?? 'a file';
  if (file.data.byteLength === 0) return `[${label} not sent: it is empty]`;
  if (file.data.byteLength > MAX_OUTBOUND_MEDIA_BYTES) {
    return `[${label} not sent: ${mb(file.data.byteLength)} is over WhatsApp's 16 MiB limit]`;
  }
  return undefined;
}

/** The note for a file the router refused (400/413). */
export function fileRefusedNote(file: OutboundFile): string {
  return `[${sanitizeFileName(file.filename) ?? 'a file'} not sent]`;
}

/** One file as router media, base64-encoded, or the note to send instead when it can't go. */
export function toRelayMedia(file: OutboundFile): RelayOutboundMedia | string {
  const note = fileNotSentNote(file);
  if (note) return note;
  const fileName = sanitizeFileName(file.filename);
  const mimeType = mimeForFileName(file.filename);
  return {
    kind: kindForMime(mimeType),
    mimeType,
    data: file.data.toString('base64'),
    ...(fileName && { fileName }),
  };
}
