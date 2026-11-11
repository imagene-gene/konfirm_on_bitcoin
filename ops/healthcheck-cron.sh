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
fi
exit "$STATUS"
