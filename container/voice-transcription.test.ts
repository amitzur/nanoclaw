import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

// Runs the voice-transcription skill's scripts under bash against a fake curl
// and ffmpeg on PATH: what each script sends (endpoint, model, fields), how it
// converts or splits audio, and that a gateway refusal surfaces the vault link
// (exit 3) instead of failing silently. No network, no real ffmpeg.
const here = dirname(fileURLToPath(import.meta.url));
const scripts = join(here, 'skills', 'voice-transcription', 'scripts');

interface Route {
  method: string;
  url: string; // substring match
  replies: { code: number; body: unknown }[]; // served in order; the last repeats
}
interface Call {
  method: string;
  url: string;
  args: string[];
  data?: string;
}

const FAKE_CURL = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
let out, method, url, data;
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === '-o') out = args[++i];
  else if (a === '-X') method = args[++i];
  else if (a === '--data-binary') data = fs.readFileSync(args[++i].replace(/^@/, ''), 'utf8');
  else if (/^https?:/.test(a)) url = a;
}
if (!method) method = args.includes('-F') || data ? 'POST' : 'GET';
fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ method, url, args, data }) + '\\n');
const state = JSON.parse(fs.readFileSync(process.env.FAKE_ROUTES, 'utf8'));
const route = state.find((r) => r.method === method && url.includes(r.url));
if (!route) { process.stderr.write('fake curl: no route for ' + method + ' ' + url + '\\n'); process.exit(7); }
const reply = route.replies.length > 1 ? route.replies.shift() : route.replies[0];
fs.writeFileSync(process.env.FAKE_ROUTES, JSON.stringify(state));
const body = typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body);
if (out && out !== '/dev/null') fs.writeFileSync(out, body);
if (args.includes('-w')) process.stdout.write(String(reply.code));
`;

// Writes FAKE_FFMPEG_BYTES bytes to the output; a segment pattern gets two chunks.
const FAKE_FFMPEG = `#!/usr/bin/env bash
echo "$*" >> "$FAKE_FFMPEG_LOG"
out="\${@: -1}"
if [[ "$out" == *%03d* ]]; then
  for n in 000 001; do printf 'chunk' > "\${out/\\%03d/$n}"; done
else
  head -c "\${FAKE_FFMPEG_BYTES:-100}" /dev/zero > "$out"
fi
`;

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'vt-test-'));
  const bin = join(dir, 'bin');
  spawnSync('mkdir', ['-p', bin, join(dir, 'in')]);
  writeFileSync(join(bin, 'curl'), FAKE_CURL);
  writeFileSync(join(bin, 'ffmpeg'), FAKE_FFMPEG);
  chmodSync(join(bin, 'curl'), 0o755);
  chmodSync(join(bin, 'ffmpeg'), 0o755);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function audio(name: string, bytes = 1000): string {
  const p = join(dir, 'in', name);
  writeFileSync(p, Buffer.alloc(bytes));
  return p;
}

function run(script: string, args: string[], routes: Route[], env: Record<string, string> = {}) {
  writeFileSync(join(dir, 'routes.json'), JSON.stringify(routes));
  writeFileSync(join(dir, 'calls.log'), '');
  writeFileSync(join(dir, 'ffmpeg.log'), '');
  const r = spawnSync('bash', [join(scripts, script), ...args], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      FAKE_ROUTES: join(dir, 'routes.json'),
      FAKE_LOG: join(dir, 'calls.log'),
      FAKE_FFMPEG_LOG: join(dir, 'ffmpeg.log'),
      VT_OUT_DIR: join(dir, 'out'),
      REPLICATE_POLL_SECONDS: '0',
      ...env,
    },
  });
  const calls: Call[] = readFileSync(join(dir, 'calls.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
  const ffmpeg = readFileSync(join(dir, 'ffmpeg.log'), 'utf8').split('\n').filter(Boolean);
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls, ffmpeg };
}

/** The `-F name=value` fields of one curl call. */
function fields(call: Call): Record<string, string> {
  const f: Record<string, string> = {};
  call.args.forEach((a, i) => {
    if (call.args[i - 1] === '-F') {
      const eq = a.indexOf('=');
      f[a.slice(0, eq)] = a.slice(eq + 1);
    }
  });
  return f;
}

const GROQ = 'https://api.groq.com/openai/v1/audio/transcriptions';
const groqOk = (text: string): Route => ({ method: 'POST', url: GROQ, replies: [{ code: 200, body: text }] });
const gatewayRefusal = {
  error: 'credential_not_found',
  message: 'No credential stored for api.groq.com',
  secret_url: 'https://onecli.example/secrets/new?host=api.groq.com',
};

describe('transcribe-voice.sh (Groq)', () => {
  it('uploads a WhatsApp .ogg voice note as-is to whisper-large-v3-turbo and prints the text', () => {
    const note = audio('voice-1.ogg');
    const r = run('transcribe-voice.sh', [note, 'he'], [groqOk('shalom')]);
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('shalom');
    expect(r.ffmpeg).toEqual([]);
    expect(r.calls).toHaveLength(1);
    expect(r.calls[0].url).toBe(GROQ);
    expect(r.calls[0].args).toContain('Authorization: Bearer placeholder');
    expect(fields(r.calls[0])).toEqual({
      model: 'whisper-large-v3-turbo',
      response_format: 'text',
      file: `@${note}`,
      language: 'he',
    });
  });

  it('omits language when not given', () => {
    const r = run('transcribe-voice.sh', [audio('a.mp3')], [groqOk('hi')]);
    expect(r.status).toBe(0);
    expect(fields(r.calls[0])).not.toHaveProperty('language');
  });

  it('re-encodes a format Groq rejects to mono 16 kHz Opus first', () => {
    const r = run('transcribe-voice.sh', [audio('note.opus')], [groqOk('hi')]);
    expect(r.status).toBe(0);
    expect(r.ffmpeg).toHaveLength(1);
    expect(r.ffmpeg[0]).toMatch(/-ac 1 -ar 16000 -c:a libopus/);
    expect(fields(r.calls[0]).file).toMatch(/\/audio\.ogg$/);
  });

  it('re-encodes an oversized file, then splits it if still too big, transcribing chunks in order', () => {
    const r = run(
      'transcribe-voice.sh',
      [audio('long.wav', 5000)],
      [
        {
          method: 'POST',
          url: GROQ,
          replies: [
            { code: 200, body: 'part one' },
            { code: 200, body: 'part two' },
          ],
        },
      ],
      { GROQ_MAX_BYTES: '1000', FAKE_FFMPEG_BYTES: '2000' },
    );
    expect(r.status).toBe(0);
    expect(r.ffmpeg).toHaveLength(2);
    expect(r.ffmpeg[1]).toMatch(/-f segment/);
    expect(r.calls.map((c) => fields(c).file.replace(/.*\//, ''))).toEqual(['chunk-000.ogg', 'chunk-001.ogg']);
    expect(r.stdout.trim().split('\n')).toEqual(['part one', 'part two']);
  });

  it('exits 3 with the gateway reply (and its secret_url) on stderr when no key is stored', () => {
    const r = run(
      'transcribe-voice.sh',
      [audio('v.ogg')],
      [{ method: 'POST', url: GROQ, replies: [{ code: 401, body: gatewayRefusal }] }],
    );
    expect(r.status).toBe(3);
    expect(r.stdout).toBe('');
    expect(r.stderr).toContain(gatewayRefusal.secret_url);
  });

  it('exits 1 with the service error on any other failure', () => {
    const r = run(
      'transcribe-voice.sh',
      [audio('v.ogg')],
      [{ method: 'POST', url: GROQ, replies: [{ code: 400, body: { error: { message: 'could not decode' } } }] }],
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/HTTP 400[\s\S]*could not decode/);
  });

  it('exits 2 on bad usage and 1 on a missing file', () => {
    expect(run('transcribe-voice.sh', [], []).status).toBe(2);
    expect(run('transcribe-voice.sh', [join(dir, 'nope.ogg')], []).status).toBe(1);
  });
});

const API = 'https://api.replicate.com/v1';
const FILE_URL = `${API}/files/abc123`;
const PRED_URL = `${API}/predictions/p1`;
const segments = [
  { start: 1.2, end: 3, speaker: 'SPEAKER_00', text: ' Hi there.' },
  { start: 3.1, end: 4, speaker: 'SPEAKER_00', text: ' How are you?' },
  { start: 65, end: 70, speaker: 'SPEAKER_01', text: ' Fine, thanks.' },
];

function replicateRoutes(
  prediction: { code: number; body: unknown }[],
  poll: { code: number; body: unknown }[],
): Route[] {
  return [
    { method: 'POST', url: `${API}/files`, replies: [{ code: 201, body: { id: 'abc123', urls: { get: FILE_URL } } }] },
    { method: 'POST', url: `${API}/predictions`, replies: prediction },
    { method: 'GET', url: PRED_URL, replies: poll },
    { method: 'DELETE', url: FILE_URL, replies: [{ code: 204, body: '' }] },
  ];
}

describe('transcribe-speakers.sh (Replicate diarization)', () => {
  it('uploads, runs the pinned model, polls to success, prints speaker turns and deletes the upload', () => {
    const rec = audio('meeting.m4a');
    const r = run(
      'transcribe-speakers.sh',
      [rec, '2', 'en'],
      replicateRoutes(
        [{ code: 201, body: { id: 'p1', status: 'starting', urls: { get: PRED_URL } } }],
        [
          { code: 200, body: { id: 'p1', status: 'processing', urls: { get: PRED_URL } } },
          { code: 200, body: { id: 'p1', status: 'succeeded', urls: { get: PRED_URL }, output: { segments } } },
        ],
      ),
    );
    expect(r.status).toBe(0);
    expect(r.stdout.trim().split('\n')).toEqual([
      '[00:01] SPEAKER_00: Hi there. How are you?',
      '[01:05] SPEAKER_01: Fine, thanks.',
    ]);
    expect(r.calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `POST ${API}/files`,
      `POST ${API}/predictions`,
      `GET ${PRED_URL}`,
      `GET ${PRED_URL}`,
      `DELETE ${FILE_URL}`,
    ]);
    expect(fields(r.calls[0])).toEqual({ content: `@${rec}` });
    const create = r.calls[1];
    expect(create.args).toContain('Prefer: wait=60');
    expect(JSON.parse(create.data!)).toEqual({
      version: '744c4f2bffae674f82e79ed46f9cc54796d4903b3e20e68353e05a93eb10a55c',
      input: { file: FILE_URL, num_speakers: 2, language: 'en' },
    });
    for (const c of r.calls) expect(c.args).toContain('Authorization: Bearer placeholder');
    const saved = JSON.parse(readFileSync(join(dir, 'out', 'meeting.diarized.json'), 'utf8'));
    expect(saved.segments).toHaveLength(3);
  });

  it('autodetects speakers when num-speakers is empty', () => {
    const r = run(
      'transcribe-speakers.sh',
      [audio('a.mp3'), ''],
      replicateRoutes(
        [{ code: 201, body: { status: 'succeeded', urls: { get: PRED_URL }, output: { segments } } }],
        [],
      ),
    );
    expect(r.status).toBe(0);
    expect(JSON.parse(r.calls[1].data!).input).toEqual({ file: FILE_URL });
  });

  it('re-encodes a file over the upload limit before uploading', () => {
    const r = run(
      'transcribe-speakers.sh',
      [audio('big.wav', 5000)],
      replicateRoutes(
        [{ code: 201, body: { status: 'succeeded', urls: { get: PRED_URL }, output: { segments } } }],
        [],
      ),
      { REPLICATE_MAX_BYTES: '1000' },
    );
    expect(r.status).toBe(0);
    expect(r.ffmpeg).toHaveLength(1);
    expect(fields(r.calls[0]).content).toMatch(/\/audio\.ogg$/);
  });

  it('exits 1 with the model error when the prediction fails, still deleting the upload', () => {
    const r = run(
      'transcribe-speakers.sh',
      [audio('a.mp3')],
      replicateRoutes(
        [{ code: 201, body: { status: 'failed', error: 'CUDA out of memory', urls: { get: PRED_URL } } }],
        [],
      ),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('CUDA out of memory');
    expect(r.calls.at(-1)?.method).toBe('DELETE');
  });

  it('exits 1 with the reason when the account is out of credit', () => {
    const r = run(
      'transcribe-speakers.sh',
      [audio('a.mp3')],
      replicateRoutes([{ code: 402, body: { title: 'Insufficient credit', status: 402 } }], []),
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/HTTP 402[\s\S]*Insufficient credit/);
  });

  it('exits 3 with the gateway connect link when Replicate has no key', () => {
    const refusal = { error: 'app_not_connected', connect_url: 'https://onecli.example/connect/replicate' };
    const r = run(
      'transcribe-speakers.sh',
      [audio('a.mp3')],
      [{ method: 'POST', url: `${API}/files`, replies: [{ code: 403, body: refusal }] }],
    );
    expect(r.status).toBe(3);
    expect(r.stderr).toContain(refusal.connect_url);
  });

  it('rejects an out-of-range speaker count', () => {
    expect(run('transcribe-speakers.sh', [audio('a.mp3'), '51'], []).status).toBe(2);
    expect(readdirSync(dir)).not.toContain('out');
  });
});
