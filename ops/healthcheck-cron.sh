#!/usr/bin/env bash
# Wrapper for ops/healthcheck.js meant to run on a schedule (cron/launchd — see below). Always
# appends the full report to healthcheck.log; appends ONLY failures to alerts.log so a human (or
# a future notifier hook) can tail one file and see nothing unless something is actually wrong.
set -uo pipefail
cd "$(dirname "$0")/.."
LOG_DIR="ops/.logs"
mkdir -p "$LOG_DIR"

REPORT=$(DATABASE_URL="${DATABASE_URL:-postgresql:///konfirm_btc_dev}" node ops/healthcheck.js)
STATUS=$?

echo "$REPORT" >> "$LOG_DIR/healthcheck.log"
if [ "$STATUS" -ne 0 ]; then
  echo "$REPORT" >> "$LOG_DIR/alerts.log"

  # A failure written only to a log nobody tails is not an alert. Push it to a human:
  # - KONFIRM_ALERT_WEBHOOK set → POST a Slack/Discord-style {"text": ...} payload (opt-in, no
  #   dependency, no secret checked in — set it in the launchd plist or the invoking shell);
  # - otherwise, on macOS, a local notification so a dev box still surfaces failures on screen.
  if [ -n "${KONFIRM_ALERT_WEBHOOK:-}" ] && command -v curl >/dev/null 2>&1; then
    PAYLOAD=$(echo "$REPORT" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(json.dumps({"text": "konfirm-on-bitcoin healthcheck DEGRADED, failing: " + ", ".join(d["failing"])}))')
    curl -s -m 10 -X POST -H 'Content-Type: application/json' -d "$PAYLOAD" "$KONFIRM_ALERT_WEBHOOK" >/dev/null 2>&1 || \
      echo "$(date -u +%Y-%m-%dT%H:%M:%SZ) alert webhook delivery failed" >> "$LOG_DIR/alerts.log"
  elif command -v osascript >/dev/null 2>&1; then
    osascript -e 'display notification "konfirm-on-bitcoin healthcheck DEGRADED — see ops/.logs/alerts.log" with title "konfirm-on-bitcoin"' >/dev/null 2>&1 || true
  fi
fi
exit "$STATUS"
