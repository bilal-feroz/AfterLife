#!/bin/sh
# Re-files the live night's Morning Report with the Night Clerk in this checkout,
# from the run's own files, and checks the result against the two reports kept here.
# Run from anywhere: sh runs/2026-12-20-live-shift-refiled/refile.sh
set -eu
HERE=$(cd "$(dirname "$0")" && pwd)
REPO=$(cd "$HERE/../.." && pwd)
RUN="$REPO/runs/2026-12-20-live-shift"
WORK=$(mktemp -d)
trap 'rm -rf "${WORK:?}"' EXIT

# The six files the Night Clerk reads, copied from the run where it expects them.
mkdir -p "$WORK/morning" "$WORK/runs" "$WORK/.afterlife/gate"
for f in manifest-2026-12-20.json matrix-2026-12-20.json resurrect-2026-12-20.json resurrect-cycles-2026-12-20.jsonl; do
  cp "$RUN/morning/$f" "$WORK/morning/"
done
cp "$RUN/night-shift.jsonl" "$WORK/runs/"
cp "$RUN/crew-state/gate-2026-12-20-20.json" "$WORK/.afterlife/gate/2026-12-20-20.json"

# The run's settings: the night at 00:34 UTC, times in IST. No Discord post, no model pass.
(cd "$WORK" && env -u DISCORD_WEBHOOK_URL -u OMEGA_LIVE_MODEL \
  NIGHT_AT=00:34 AFTERLIFE_TZ=Asia/Kolkata MORNING_REPORT_STYLE=coroner MORNING_REPORT_VOICE=off \
  node "$REPO/crew/clerk/report.ts" --night 2026-12-20 > "$WORK/clerk.log" 2>&1)

status=0
for f in 2026-12-20.md 2026-12-20.html; do
  if cmp -s "$WORK/morning/$f" "$HERE/$f"; then
    echo "same: $f"
  else
    echo "different: $f"; diff "$HERE/$f" "$WORK/morning/$f" || true; status=1
  fi
done
exit $status
