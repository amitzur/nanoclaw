#!/usr/bin/env bash
# Transcribe a multi-speaker recording with speaker labels, on Replicate
# (thomasmol/whisper-diarization: Whisper large-v3-turbo + pyannote).
#
#   transcribe-speakers.sh <audio-file> [num-speakers] [language]
#
# Prints one line per speaker turn: "[mm:ss] SPEAKER_00: text". The full
# model output (segments, words, timings) is saved as JSON and its path is
# printed on stderr. num-speakers may be "" to autodetect.
#
# API: https://replicate.com/docs/reference/http
# Model: https://replicate.com/thomasmol/whisper-diarization
set -euo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib.sh
. "$here/lib.sh"

[ $# -ge 1 ] && [ $# -le 3 ] || {
  echo "usage: transcribe-speakers.sh <audio-file> [num-speakers] [language]" >&2
  exit 2
}
in=$1
speakers=${2:-}
lang=${3:-}
[ -f "$in" ] || vt_die "no such file: $in"
case "$speakers" in
  "" | [1-9] | [1-4][0-9] | 50) ;;
  *) echo "num-speakers must be 1-50 or empty, got: $speakers" >&2; exit 2 ;;
esac

api=${REPLICATE_API:-https://api.replicate.com/v1}
# Pinned: community models only run by version id. Bump deliberately after
# checking the model's input/output schema has not changed.
version=${REPLICATE_DIARIZE_VERSION:-744c4f2bffae674f82e79ed46f9cc54796d4903b3e20e68353e05a93eb10a55c}
# Replicate's file upload limit is 100 MB; re-encode anything near it.
max_bytes=${REPLICATE_MAX_BYTES:-90000000}
poll_seconds=${REPLICATE_POLL_SECONDS:-5}
timeout_seconds=${REPLICATE_TIMEOUT_SECONDS:-3600}
out_dir=${VT_OUT_DIR:-/workspace/agent/transcripts}

work=$(mktemp -d)
file_url=""
cleanup() {
  # Uploaded audio is private; don't leave it on Replicate for its 24 h expiry.
  if [ -n "$file_url" ]; then
    curl -sS -o /dev/null -X DELETE "$file_url" -H "Authorization: Bearer placeholder" || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

file=$in
if [ "$(vt_size "$in")" -gt "$max_bytes" ]; then
  file=$(vt_to_opus "$in" "$work/audio.ogg")
  [ "$(vt_size "$file")" -le "$max_bytes" ] || vt_die "still over $max_bytes bytes after re-encoding"
fi

auth=(-H "Authorization: Bearer placeholder")

# 1. Upload. The returned urls.get is accepted as a prediction input.
code=$(curl -sS -o "$work/upload" -w '%{http_code}' -X POST "$api/files" "${auth[@]}" \
  -F "content=@$file") || vt_die "could not reach $api"
vt_check_http "$code" "$work/upload" "Replicate file upload"
file_url=$(vt_json "$work/upload" urls.get)
[ -n "$file_url" ] || vt_die "Replicate upload reply has no urls.get: $(cat "$work/upload")"

# 2. Create the prediction; Prefer: wait holds the request up to 60 s.
NODE_NO_WARNINGS=1 node -e '
  const [version, file, speakers, language] = process.argv.slice(1);
  const input = { file };
  if (speakers) input.num_speakers = Number(speakers);
  if (language) input.language = language;
  process.stdout.write(JSON.stringify({ version, input }));
' "$version" "$file_url" "$speakers" "$lang" >"$work/request"
code=$(curl -sS -o "$work/prediction" -w '%{http_code}' -X POST "$api/predictions" "${auth[@]}" \
  -H "Content-Type: application/json" -H "Prefer: wait=60" \
  --data-binary "@$work/request") || vt_die "could not reach $api"
vt_check_http "$code" "$work/prediction" "Replicate prediction"

# 3. Poll until it settles.
poll_url=$(vt_json "$work/prediction" urls.get)
deadline=$(($(date +%s) + timeout_seconds))
while :; do
  status=$(vt_json "$work/prediction" status)
  case "$status" in
    succeeded) break ;;
    failed | canceled) vt_die "Replicate prediction $status: $(vt_json "$work/prediction" error)" ;;
  esac
  [ -n "$poll_url" ] || vt_die "Replicate reply has no urls.get: $(cat "$work/prediction")"
  [ "$(date +%s)" -lt "$deadline" ] || vt_die "timed out after ${timeout_seconds}s; prediction: $poll_url"
  sleep "$poll_seconds"
  code=$(curl -sS -o "$work/prediction" -w '%{http_code}' "$poll_url" "${auth[@]}") ||
    vt_die "could not reach $poll_url"
  vt_check_http "$code" "$work/prediction" "Replicate prediction poll"
done

# 4. Save the raw output and print speaker turns.
mkdir -p "$out_dir"
base=${in##*/}
json="$out_dir/${base%.*}.diarized.json"
NODE_NO_WARNINGS=1 node -e '
  const fs = require("fs");
  const p = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  fs.writeFileSync(process.argv[2], JSON.stringify(p.output, null, 1));
  const stamp = (s) => {
    s = Math.floor(s || 0);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
    const mm = String(m).padStart(2, "0"), ss = String(r).padStart(2, "0");
    return h ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  };
  const turns = [];
  for (const seg of (p.output && p.output.segments) || []) {
    const text = String(seg.text || "").trim();
    if (!text) continue;
    const speaker = seg.speaker || "SPEAKER_?";
    const last = turns[turns.length - 1];
    if (last && last.speaker === speaker) last.text += " " + text;
    else turns.push({ speaker, start: seg.start, text });
  }
  for (const t of turns) console.log(`[${stamp(t.start)}] ${t.speaker}: ${t.text}`);
' "$work/prediction" "$json"
echo "voice-transcription: full output saved to $json" >&2
