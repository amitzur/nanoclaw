/** Relay media: the wire checks, file names, size caps and notes, both ways. */
import { describe, expect, it } from 'vitest';

import {
  decodedLength,
  fileNotSentNote,
  fileRefusedNote,
  inboundAttachments,
  kindForMime,
  MAX_FILE_NAME_BYTES,
  MAX_INBOUND_MEDIA_BYTES,
  MAX_OUTBOUND_MEDIA_BYTES,
  mb,
  mimeForFileName,
  parseInboundMedia,
  type RelayInboundMedia,
  sanitizeFileName,
  toRelayMedia,
  withNotes,
} from './relay-media.js';

const b64 = (s: string) => Buffer.from(s).toString('base64');
/** Padded base64 of exactly `bytes` zero bytes, without allocating them. */
const zerosB64 = (bytes: number) => {
  const rem = bytes % 3;
  return 'A'.repeat(Math.floor(bytes / 3) * 4) + (rem === 0 ? '' : rem === 1 ? 'AA==' : 'AAA=');
};

describe('decodedLength', () => {
  it('counts decoded bytes from padded base64 without decoding', () => {
    for (const s of ['', 'a', 'ab', 'abc', 'abcd', 'hello world']) expect(decodedLength(b64(s))).toBe(s.length);
    expect(decodedLength(zerosB64(MAX_INBOUND_MEDIA_BYTES + 1))).toBe(MAX_INBOUND_MEDIA_BYTES + 1);
  });

  it('refuses what is not padded base64', () => {
    for (const s of ['abc', 'ab=c', 'ab$d', 'abcd====', 'YQ']) expect(decodedLength(s)).toBe(-1);
  });
});

describe('parseInboundMedia', () => {
  const voice = { kind: 'voice', mimeType: 'audio/ogg; codecs=opus', size: 3, data: b64('ogg') };

  it('accepts the router shapes: data, or omitted with or without a size', () => {
    expect(parseInboundMedia([voice])).toEqual([voice]);
    expect(
      parseInboundMedia([{ kind: 'video', mimeType: 'video/mp4', size: 9e7, omitted: 'too-large' }]),
    ).not.toBeNull();
    expect(parseInboundMedia([{ kind: 'image', mimeType: 'image/jpeg', omitted: 'download-failed' }])).not.toBeNull();
    expect(parseInboundMedia([{ ...voice, kind: 'document', fileName: 'a.pdf' }])).not.toBeNull();
  });

  it('refuses a broken entry', () => {
    const bad: unknown[] = [
      [],
      'x',
      [null],
      [{ ...voice, kind: 'gif' }],
      [{ ...voice, mimeType: '' }],
      [{ ...voice, mimeType: 'x'.repeat(257) }],
      [{ ...voice, fileName: 7 }],
      [{ ...voice, size: -1 }],
      [{ ...voice, data: '' }],
      [{ ...voice, data: 'not base64!' }],
      [{ ...voice, omitted: 'too-large' }], // both
      [{ kind: 'voice', mimeType: 'audio/ogg' }], // neither
      [{ kind: 'voice', mimeType: 'audio/ogg', omitted: 'lost' }],
      Array(11).fill(voice),
    ];
    for (const x of bad) expect(parseInboundMedia(x)).toBeNull();
  });
});

describe('sanitizeFileName', () => {
  it('keeps only the base name, with no way out of the folder', () => {
    expect(sanitizeFileName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeFileName('..\\..\\win.ini')).toBe('win.ini');
    expect(sanitizeFileName('/abs/report.pdf')).toBe('report.pdf');
    for (const n of ['..', '.', '../', 'a/..', '', undefined, '\x00\x01']) expect(sanitizeFileName(n)).toBeUndefined();
  });

  it('strips control characters and NUL', () => {
    expect(sanitizeFileName('re\x00port\n.pdf')).toBe('report.pdf');
  });

  it('caps the length in UTF-8 bytes, keeping the extension', () => {
    const long = sanitizeFileName(`${'א'.repeat(300)}.pdf`)!;
    expect(Buffer.byteLength(long)).toBeLessThanOrEqual(MAX_FILE_NAME_BYTES);
    expect(long.endsWith('.pdf')).toBe(true);
    expect(sanitizeFileName('a'.repeat(500))).toBe('a'.repeat(MAX_FILE_NAME_BYTES));
    expect(sanitizeFileName('short.txt')).toBe('short.txt');
  });
});

describe('inboundAttachments', () => {
  const NOW = 1767261600000;
  const one = (m: Partial<RelayInboundMedia>) => inboundAttachments([m as RelayInboundMedia], NOW);

  it('makes a voice note the native adapter shape: voice-<ts>.ogg, flagged', () => {
    const { attachments, notes } = one({ kind: 'voice', mimeType: 'audio/ogg; codecs=opus', data: b64('ogg') });
    expect(notes).toEqual([]);
    expect(attachments).toEqual([
      {
        type: 'voice',
        name: `voice-${NOW}.ogg`,
        mimeType: 'audio/ogg; codecs=opus',
        data: b64('ogg'),
        size: 3,
        isVoiceNote: true,
      },
    ]);
  });

  it('names an image by its MIME type, a document by its sanitized file name', () => {
    expect(one({ kind: 'image', mimeType: 'image/png', data: b64('png') }).attachments[0].name).toBe(
      `image-${NOW}.png`,
    );
    const doc = one({ kind: 'document', mimeType: 'application/pdf', fileName: '../../x.pdf', data: b64('pdf') });
    expect(doc.attachments[0]).toMatchObject({ type: 'document', name: 'x.pdf' });
    expect(doc.attachments[0].isVoiceNote).toBeUndefined();
  });

  it('gives two attachments of one name distinct names (the host never overwrites)', () => {
    const d = { kind: 'document', mimeType: 'text/plain', fileName: 'a.txt', data: b64('x') } as const;
    expect(inboundAttachments([d, d, d], NOW).attachments.map((a) => a.name)).toEqual(['a.txt', 'a-2.txt', 'a-3.txt']);
  });

  it('turns an omitted attachment into a note', () => {
    expect(one({ kind: 'video', mimeType: 'video/mp4', size: 40 * 1024 * 1024, omitted: 'too-large' })).toEqual({
      attachments: [],
      notes: ['[video not received: too large (40.00 MiB)]'],
    });
    expect(one({ kind: 'document', mimeType: 'x/y', fileName: 'big.zip', omitted: 'too-large' }).notes).toEqual([
      '[document big.zip not received: too large]',
    ]);
    expect(one({ kind: 'image', mimeType: 'image/jpeg', omitted: 'download-failed' }).notes).toEqual([
      '[image could not be downloaded]',
    ]);
  });

  it('refuses media that decodes to over 25 MiB, with a note, and takes exactly 25 MiB', () => {
    const over = one({ kind: 'video', mimeType: 'video/mp4', data: zerosB64(MAX_INBOUND_MEDIA_BYTES + 1) });
    expect(over.attachments).toEqual([]);
    expect(over.notes).toEqual(['[video not received: too large (25.01 MiB)]']);
    const at = one({ kind: 'video', mimeType: 'video/mp4', data: zerosB64(MAX_INBOUND_MEDIA_BYTES) });
    expect(at.attachments[0].size).toBe(MAX_INBOUND_MEDIA_BYTES);
  });
});

describe('mb', () => {
  it('prints two decimals, rounded up, so a size just over a limit never reads as the limit', () => {
    expect(mb(MAX_OUTBOUND_MEDIA_BYTES)).toBe('16.00 MiB');
    expect(mb(MAX_OUTBOUND_MEDIA_BYTES + 1)).toBe('16.01 MiB');
    expect(mb(MAX_INBOUND_MEDIA_BYTES + 1)).toBe('25.01 MiB');
    expect(mb(40 * 1024 * 1024)).toBe('40.00 MiB');
    expect(mb(1536 * 1024)).toBe('1.50 MiB');
  });
});

describe('withNotes', () => {
  it('appends notes on their own lines, or is just the notes', () => {
    expect(withNotes('hi', [])).toBe('hi');
    expect(withNotes('hi', ['[a]', '[b]'])).toBe('hi\n[a]\n[b]');
    expect(withNotes('', ['[a]'])).toBe('[a]');
  });
});

describe('outbound media', () => {
  it('derives MIME from the extension and kind from MIME', () => {
    expect(mimeForFileName('a.JPG')).toBe('image/jpeg');
    expect(mimeForFileName('a.opus')).toBe('audio/ogg; codecs=opus');
    expect(mimeForFileName('noext')).toBe('application/octet-stream');
    expect(kindForMime('image/jpeg')).toBe('image');
    expect(kindForMime('video/mp4')).toBe('video');
    expect(kindForMime('audio/ogg; codecs=opus')).toBe('audio');
    expect(kindForMime('image/heic')).toBe('document');
    expect(kindForMime('application/pdf')).toBe('document');
  });

  it('encodes a file as router media', () => {
    expect(toRelayMedia({ filename: 'chart.png', data: Buffer.from('png') })).toEqual({
      kind: 'image',
      mimeType: 'image/png',
      data: b64('png'),
      fileName: 'chart.png',
    });
  });

  it('refuses a file over 16 MiB or an empty one with a note, and takes exactly 16 MiB', () => {
    expect(toRelayMedia({ filename: 'big.mp4', data: Buffer.alloc(MAX_OUTBOUND_MEDIA_BYTES + 1) })).toBe(
      "[big.mp4 not sent: 16.01 MiB is over WhatsApp's 16 MiB limit]",
    );
    expect(toRelayMedia({ filename: 'e.txt', data: Buffer.alloc(0) })).toBe('[e.txt not sent: it is empty]');
    expect(toRelayMedia({ filename: 'max.mp4', data: Buffer.alloc(MAX_OUTBOUND_MEDIA_BYTES) })).toMatchObject({
      kind: 'video',
    });
  });
});

describe('outbound file notes', () => {
  it('checks a file by size alone: a note when it cannot go, undefined when it can', () => {
    expect(fileNotSentNote({ filename: 'max.mp4', data: Buffer.alloc(MAX_OUTBOUND_MEDIA_BYTES) })).toBeUndefined();
    expect(fileNotSentNote({ filename: 'big.mp4', data: Buffer.alloc(MAX_OUTBOUND_MEDIA_BYTES + 1) })).toBe(
      "[big.mp4 not sent: 16.01 MiB is over WhatsApp's 16 MiB limit]",
    );
  });

  it('names a refused file, or says "a file" without a usable name', () => {
    expect(fileRefusedNote({ filename: 'dir/chart.png', data: Buffer.from('x') })).toBe('[chart.png not sent]');
    expect(fileRefusedNote({ filename: '', data: Buffer.from('x') })).toBe('[a file not sent]');
  });
});
