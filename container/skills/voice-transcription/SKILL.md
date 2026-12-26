---
name: voice-transcription
description: Transcribe audio to text. Use when a message carries a voice note or audio attachment ([voice: ...] or [audio: ...], or an audio/video document), or when the user asks for a transcript, meeting notes, or "who said what" from a recording. Voice notes go to Groq Whisper; multi-speaker recordings go to Replicate with speaker diarization.
allowed-tools: Bash(bash /app/skills/voice-transcription/scripts/*), Bash(ffmpeg:*), Bash(ffprobe:*)
---

# Voice transcription

Two scripts, both curl-only. Credentials come from the OneCLI gateway: the
scripts send a placeholder `Authorization` header and the gateway swaps in
the real key. Never ask the user for a Groq or Replicate key.

```bash
# Voice note, or any recording where who-said-what doesn't matter. Plain text out.
bash /app/skills/voice-transcription/scripts/transcribe-voice.sh <file> [language]

# Several speakers, speaker labels wanted. "[mm:ss] SPEAKER_00: text" lines out.
bash /app/skills/voice-transcription/scripts/transcribe-speakers.sh <file> [num-speakers] [language]
```

`language` is an ISO-639-1 code (`en`, `he`, ...). Pass it when you know the
language; it improves accuracy. `num-speakers` (1-50) improves diarization
when known; pass `""` to autodetect and still give a language.

## Where audio comes from

Attachments land under `/workspace/inbox/<message-id>/` and the message names
the exact path:

- WhatsApp voice note (push-to-talk): `[voice: voice-<ts>.ogg — saved to /workspace/inbox/<id>/voice-<ts>.ogg]`
- WhatsApp forwarded or attached audio: `[audio: audio-<ts>.ogg — saved to ...]`
- A recording sent as a file: `[document: meeting.m4a — saved to ...]` (any
  audio or video format ffmpeg reads)

## Which path

| Situation | Script |
|-----------|--------|
| Voice note (`[voice: ...]`), short audio, dictation | `transcribe-voice.sh` |
| Meeting, call, interview, podcast; the user wants speakers told apart | `transcribe-speakers.sh` |
| Long recording, but the user only wants the gist or a summary | `transcribe-voice.sh` |

Default to `transcribe-voice.sh`: Groq is free and returns in seconds.
`transcribe-speakers.sh` is paid (Replicate bills per second of GPU time) and
takes from about a minute to several minutes, so use it only when speaker
labels matter. For a long job, tell the user it is running before you start.

Speaker labels are `SPEAKER_00`, `SPEAKER_01`, ... in order of first
appearance, not names. If the content makes it clear who is who, say so and
relabel; otherwise keep the generic labels. The full output, with word-level
timings, is saved to `/workspace/agent/transcripts/<name>.diarized.json`.

## Handling a voice note

A voice note is the user's message. Transcribe it, then answer what was said,
in the language spoken. Don't send the transcript back unless asked for it, or
unless it is long and you're unsure you heard it right.

## Format and size

The scripts deal with these themselves, using ffmpeg:

- Groq accepts flac, mp3, mp4, mpeg, mpga, m4a, ogg, wav, webm, up to 25 MB.
  Other formats (opus, aac, amr, mov, ...) and files over 24 MB are re-encoded
  to 16 kHz mono Opus (about 11 MB per hour). Anything still too big is split
  into one-hour chunks, transcribed in order.
- Replicate takes uploads up to 100 MB; larger files are re-encoded the same
  way. The upload is deleted from Replicate when the script exits.

## Errors

| Exit | Meaning | What to do |
|------|---------|------------|
| 0 | Transcript on stdout | |
| 1 | Service or file error; details on stderr | Tell the user briefly. Replicate HTTP 402 means its account is out of credit: say so; a retry won't help |
| 2 | Bad arguments | Fix the call |
| 3 | The gateway has no usable key (`credential_not_found`, `app_not_connected` or `access_restricted`); its JSON reply is on stderr | Follow the onecli-gateway skill: show the `connect_url` or `secret_url` from that reply as a bare URL on its own line, and don't retry until the user confirms |

If a voice note can't be transcribed, say so and ask the user to type the
message; don't guess at its content.
