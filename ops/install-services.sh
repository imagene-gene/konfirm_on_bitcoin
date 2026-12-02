#!/usr/bin/env bash
# Launchd supervision for the full regtest stack (launch-readiness Phase 0: services were
# previously started by hand — a reboot or a crash left bitcoind, the CLN nodes, the facilitator
# and the merchant-backend down until someone noticed, which is exactly what KeepAlive exists
# for). The healthcheck LaunchAgent (5-min interval) already existed; this now manages it too.
#
# Usage:
#   MERCHANT_API_KEY=<key from bm1/facilitator/provision-merchant.js> ops/install-services.sh
#   (if MERCHANT_API_KEY is omitted and a merchant-backend plist already exists, the existing
#    key is reused — the raw key is only ever printed once by provision-merchant.js)
#
# Managing the installed jobs:
#   launchctl list | grep konfirm-on-bitcoin        # what's running
#   launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.konfirm-on-bitcoin.<name>.plist
#   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.konfirm-on-bitcoin.<name>.plist
#
# Every job gets the invoking shell's PATH: launchd does NOT inherit it, and without it
# lightningd can't exec bitcoin-cli (proven the hard way 2026-11-11: "bitcoin-cli exec failed:
# No such file or directory") and the facilitator/healthcheck can't exec lightning-cli.
#
# NOTE: the merchant API key is written into the plist (chmod 600). This is a dev/regtest box;
# production key custody is a separate, still-open work item (HSM/KMS, docs/VERIFY.md).
# Idempotent: plists are regenerated and re-applied on every run (bootout + bootstrap).
set -euo pipefail

REPO=$(cd "$(dirname "$0")/.." && pwd)
AGENTS_DIR="$HOME/Library/LaunchAgents"
LOG_DIR="$REPO/ops/.logs"
mkdir -p "$AGENTS_DIR" "$LOG_DIR"

NODE_BIN=$(command -v node)
BITCOIND_BIN=$(command -v bitcoind)
LIGHTNINGD_BIN=$(command -v lightningd)
for b in "$NODE_BIN" "$BITCOIND_BIN" "$LIGHTNINGD_BIN"; do
  [ -n "$b" ] || { echo "required binary missing from PATH (node/bitcoind/lightningd)" >&2; exit 1; }
done

BASE="$REPO/bm1/devnet"
DATABASE_URL="${DATABASE_URL:-postgresql:///konfirm_btc_dev}"
export PATH # captured into every plist below

# merchant-backend secret: from env, or reuse the one already in an existing plist
MERCHANT_API_KEY="${MERCHANT_API_KEY:-}"
MERCHANT_PLIST="$AGENTS_DIR/com.konfirm-on-bitcoin.merchant-backend.plist"
if [ -z "$MERCHANT_API_KEY" ] && [ -f "$MERCHANT_PLIST" ]; then
  MERCHANT_API_KEY=$(plutil -extract EnvironmentVariables.MERCHANT_API_KEY raw -o - "$MERCHANT_PLIST" 2>/dev/null || true)
fi
if [ -z "$MERCHANT_API_KEY" ]; then
  echo "MERCHANT_API_KEY required (provision one: node bm1/facilitator/provision-merchant.js \"name\")" >&2
  exit 1
fi

# write_plist <name> — reads $STAGE/<name>.args (ProgramArguments lines) and optional
# $STAGE/<name>.env (extra EnvironmentVariables pairs). PATH is always set (see header).
write_plist() {
  local name="$1"
  local plist="$AGENTS_DIR/com.konfirm-on-bitcoin.$name.plist"
  local env_extra=""
  [ -f "$STAGE/$name.env" ] && env_extra=$(cat "$STAGE/$name.env")
  cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.konfirm-on-bitcoin.$name</string>
  <key>KeepAlive</key><$( [ "$name" = healthcheck ] && echo false || echo true )/>
  <key>RunAtLoad</key><true/>
  <key>WorkingDirectory</key><string>$REPO</string>
  <key>StandardOutPath</key><string>$LOG_DIR/launchd-$name.out.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/launchd-$name.err.log</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$PATH</string>
$env_extra
  </dict>
$(cat "$STAGE/$name.args")
$(cat "$STAGE/$name.extra" 2>/dev/null || true)
</dict>
</plist>
EOF
  chmod 600 "$plist"
}

STAGE=$(mktemp -d)
trap 'rm -rf "$STAGE"' EXIT

# bitcoind (regtest) — foreground (no -daemon): launchd supervises the process itself
cat > "$STAGE/bitcoind.args" <<EOF
  <key>ProgramArguments</key>
  <array>
    <string>$BITCOIND_BIN</string>
    <string>-regtest</string>
    <string>-datadir=$BASE/bitcoind</string>
    <string>-conf=$BASE/bitcoin.conf</string>
  </array>
EOF

# CLN nodes — foreground (no --daemon); each node reads its own $BASE/<dir>/config
for pair in "cln-hub:node-a" "cln-relay:node-relay" "cln-agent:node-b"; do
  name="${pair%%:*}"; dir="${pair##*:}"
  cat > "$STAGE/$name.args" <<EOF
  <key>ProgramArguments</key>
  <array>
    <string>$LIGHTNINGD_BIN</string>
    <string>--lightning-dir=$BASE/$dir</string>
  </array>
EOF
done

# facilitator — Konfirm's own service; DB-backed, so Postgres (independently running) is its
# only boot-time dependency; the hub node is only contacted per-request via lightning-cli.
cat > "$STAGE/facilitator.args" <<EOF
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$REPO/bm1/facilitator/server.js</string>
  </array>
EOF
cat > "$STAGE/facilitator.env" <<EOF
    <key>LIGHTNING_DIR</key><string>$BASE/node-a</string>
    <key>PORT</key><string>4030</string>
    <key>DATABASE_URL</key><string>$DATABASE_URL</string>
EOF

# merchant-backend — zero Lightning code, talks to the facilitator over HTTP
cat > "$STAGE/merchant-backend.args" <<EOF
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$REPO/bm1/merchant-backend/server.js</string>
  </array>
EOF
cat > "$STAGE/merchant-backend.env" <<EOF
    <key>FACILITATOR_URL</key><string>http://127.0.0.1:4030</string>
    <key>PORT</key><string>4031</string>
    <key>MERCHANT_API_KEY</key><string>$MERCHANT_API_KEY</string>
EOF

# healthcheck — every 5 min, failures alerted (see healthcheck-cron.sh). It exits after each run,
# so it must NOT be KeepAlive: launchd would restart it the moment it exits, ignoring
# StartInterval (it ran every ~10s from 2026-11-11 to 2026-12-01).
cat > "$STAGE/healthcheck.args" <<EOF
  <key>ProgramArguments</key>
  <array>
    <string>$REPO/ops/healthcheck-cron.sh</string>
  </array>
EOF
cat > "$STAGE/healthcheck.env" <<EOF
    <key>DATABASE_URL</key><string>$DATABASE_URL</string>
EOF
cat > "$STAGE/healthcheck.extra" <<EOF
  <key>StartInterval</key>
  <integer>300</integer>
EOF

UID_NUM=$(id -u)
echo "installing LaunchAgents into $AGENTS_DIR ..."
for name in bitcoind cln-hub cln-relay cln-agent facilitator merchant-backend healthcheck; do
  plist=$(write_plist "$name")
  label="com.konfirm-on-bitcoin.$name"
  # Idempotent re-apply: a loaded label is booted out and re-bootstrapped so plist changes
  # (PATH, env) take effect. KeepAlive=true means a bootout is a clean stop. bootout is
  # ASYNCHRONOUS — polling until the label is gone, otherwise bootstrap races the teardown
  # and dies with "Bootstrap failed: 5: Input/output error" (proven the hard way, 2026-11-11).
  if launchctl list 2>/dev/null | grep -q "$label"; then
    launchctl bootout "gui/$UID_NUM/$label" 2>/dev/null || true
    for _ in $(seq 1 20); do
      launchctl list 2>/dev/null | grep -q "$label" || break
      sleep 1
    done
  fi
  launchctl bootstrap "gui/$UID_NUM" "$plist" && echo "  $name: bootstrapped"
done

echo
echo "done. verify with: launchctl list | grep konfirm-on-bitcoin"
echo "stop one with:     launchctl bootout gui/$UID_NUM $AGENTS_DIR/com.konfirm-on-bitcoin.<name>.plist"
