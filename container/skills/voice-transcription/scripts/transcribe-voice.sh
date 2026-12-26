#!/usr/bin/env bash
# Transcribe a voice note with Groq Whisper. Prints plain text.
#
#   transcribe-voice.sh <audio-file> [language]
#
# language is an optional ISO-639-1 code (en, he, ...); it improves accuracy
# and latency. Without it Whisper detects the language.
#
# API: https://console.groq.com/docs/speech-to-text
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

[ $# -ge 1 ] && [ $# -le 2 ] || {
  echo "usage: transcribe-voice.sh <audio-file> [language]" >&2
  exit 2
}
in=$1
lang=${2:-}
[ -f "$in" ] || vt_die "no such file: $in"

url=${GROQ_TRANSCRIBE_URL:-https://api.groq.com/openai/v1/audio/transcriptions}
model=${GROQ_TRANSCRIBE_MODEL:-whisper-large-v3-turbo}
# Groq's free-tier upload limit is 25 MB; stay under it.
max_bytes=${GROQ_MAX_BYTES:-24000000}
# Chunk length when a recording is still too big after re-encoding (~11 MB/hour).
chunk_seconds=${GROQ_CHUNK_SECONDS:-3600}

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

file=$in
case "$(vt_ext "$in")" in
  flac | mp3 | mp4 | mpeg | mpga | m4a | ogg | wav | webm) ;;
  *) file=$(vt_to_opus "$in" "$work/audio.ogg") ;; # e.g. .opus, .aac, .amr, .mov
esac
if [ "$(vt_size "$file")" -gt "$max_bytes" ] && [ "$file" = "$in" ]; then
  file=$(vt_to_opus "$in" "$work/audio.ogg")
fi

chunks=("$file")
if [ "$(vt_size "$file")" -gt "$max_bytes" ]; then
  vt_require_ffmpeg
  ffmpeg -nostdin -hide_banner -loglevel error -y -i "$file" -f segment \
    -segment_time "$chunk_seconds" -c copy "$work/chunk-%03d.ogg" >&2 ||
    vt_die "ffmpeg could not split $file"
  chunks=("$work"/chunk-*.ogg)
fi

for chunk in "${chunks[@]}"; do
  args=(-sS -o "$work/reply" -w '%{http_code}' -X POST "$url"
    -H "Authorization: Bearer placeholder"
    -F "model=$model" -F "response_format=text" -F "file=@$chunk")
  [ -n "$lang" ] && args+=(-F "language=$lang")
  code=$(curl "${args[@]}") || vt_die "could not reach $url"
  vt_check_http "$code" "$work/reply" "Groq transcription"
  cat "$work/reply"
  echo
done
