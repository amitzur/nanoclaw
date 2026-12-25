# Shared helpers for the voice-transcription scripts. Sourced, not executed.
#
# Exit codes every script uses:
#   0  transcript on stdout
#   1  the transcription failed (service error, bad file, timeout)
#   2  usage error
#   3  the credential gateway has no usable key for the service; the gateway's
#      error body (with its connect_url / secret_url) is on stderr

vt_die() {
  echo "voice-transcription: $*" >&2
  exit 1
}

vt_size() {
  wc -c <"$1" | tr -d ' '
}

# Lowercased file extension without the dot ("" when there is none).
vt_ext() {
  local base=${1##*/}
  case "$base" in
    *.*) printf '%s' "${base##*.}" | tr '[:upper:]' '[:lower:]' ;;
    *) printf '' ;;
  esac
}

vt_require_ffmpeg() {
  command -v ffmpeg >/dev/null 2>&1 || vt_die "ffmpeg is not installed, and this file needs converting first"
}

# Re-encode the audio track to mono 16 kHz Opus in Ogg: speech stays intact
# and an hour is about 11 MB at 24 kbit/s. Prints the output path.
vt_to_opus() {
  local in=$1 out=$2
  vt_require_ffmpeg
  ffmpeg -nostdin -hide_banner -loglevel error -y -i "$in" \
    -vn -map 0:a:0 -ac 1 -ar 16000 -c:a libopus -b:a 24k "$out" >&2 ||
    vt_die "ffmpeg could not convert $in"
  printf '%s' "$out"
}

# A gateway refusal names its error code in the JSON body. Credentials live in
# the gateway, so the agent must show the user the link rather than retry.
vt_gateway_error() {
  local body=$1
  if grep -Eq '"(app_not_connected|credential_not_found|access_restricted)"' "$body" 2>/dev/null; then
    {
      echo "voice-transcription: the credential gateway refused the request."
      echo "Show the user the connect_url / secret_url below as a bare URL (see the onecli-gateway skill):"
      cat "$body"
      echo
    } >&2
    exit 3
  fi
}

# Fail on any non-2xx reply, routing gateway refusals to exit 3.
vt_check_http() {
  local code=$1 body=$2 what=$3
  case "$code" in
    2??) return 0 ;;
  esac
  vt_gateway_error "$body"
  {
    echo "voice-transcription: $what failed with HTTP $code:"
    cat "$body"
    echo
  } >&2
  exit 1
}

# Read one dotted path (e.g. urls.get) out of a JSON file. node ships in the
# base image (node:*-slim); jq does not.
vt_json() {
  NODE_NO_WARNINGS=1 node -e '
    const fs = require("fs");
    let v = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    for (const k of process.argv[2].split(".")) v = v == null ? undefined : v[k];
    if (v != null) process.stdout.write(typeof v === "object" ? JSON.stringify(v) : String(v));
  ' "$1" "$2"
}
