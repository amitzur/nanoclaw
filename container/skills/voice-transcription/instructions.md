## Voice notes are messages

When an inbound message carries a `[voice: ...]` or `[audio: ...]` attachment, transcribe it with the `voice-transcription` skill before you reply, then answer what was said. Never guess at audio you haven't transcribed. Credentials come from the gateway; never ask for a Groq or Replicate key.
