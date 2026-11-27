#!/usr/bin/env bash
# One command for a live session: pick a window (or the main display), record
# screen + system audio + mic with transcripts, and turn it into a live board
# stream as it records. Watch it in the viewer (cd viewer && npm run dev):
# pick "● live/<session>".
#
#   capture/live.sh                  # asks what to capture
#   capture/live.sh --app "Microsoft Teams"
#   capture/live.sh --display --duration 600
# Any replicator-capture option works (see: capture/live.sh --help).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(dirname "$here")"

if [[ " $* " == *" --help "* || " $* " == *" -h "* || " $* " == *" --list "* ]]; then
  swift build -c release --package-path "$here" >&2
  exec "$here/.build/release/replicator-capture" "$@"
fi

swift build -c release --package-path "$here" >&2
mkdir -p "$repo/samples/live"
out="$repo/samples/live/$(date +%Y%m%d-%H%M%S)"
uv="$(command -v uv || echo "$HOME/.local/uv-venv/bin/uv")"

# the consumer waits for the session to start, then follows it until it ends
(cd "$repo/pipeline" && "$uv" run python -m replicator.live "$out" >"$out.live.log" 2>&1) &
consumer=$!
trap 'kill $consumer 2>/dev/null || true' EXIT

status=0
"$here/.build/release/replicator-capture" --out "$out" "$@" || status=$?
if [[ $status -ne 0 && ! -f "$out/session.json" ]]; then rm -f "$out.live.log"; exit $status; fi
echo "finishing the board stream…" >&2
wait $consumer || true
trap - EXIT
mv "$out.live.log" "$out/live.log" 2>/dev/null || true
echo "session: $out  (events.log = board + speech, transcript.jsonl, them.wav, me.wav)" >&2
exit $status
