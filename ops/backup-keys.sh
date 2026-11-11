#!/usr/bin/env bash
# Launch-readiness gap #2 (key custody): hsm_secret (node identity + channel-key seed),
# emergency.recover (SCB), the signer wallets' private descriptors, and the facilitator's
# persisted macaroon secret currently exist in exactly one place, on one machine, with no
# backup. Disk loss = total, unrecoverable loss of every channel and the treasury.
#
# This produces one AES-256-CBC-encrypted, PBKDF2-salted archive (openssl, no extra deps) plus a
# SHA-256 manifest. It is a backup of SECRETS — store the output file off this machine (separate
# disk, separate custodian) and NEVER commit it or leave it in this repo's working tree.
# Usage: BACKUP_PASSPHRASE="..." ops/backup-keys.sh
set -euo pipefail
cd "$(dirname "$0")/.."

: "${BACKUP_PASSPHRASE:?set BACKUP_PASSPHRASE — do not hardcode it, do not reuse another secret}"
BASE="${BASE:-/Users/mac/konfirm_on_bitcoin/bm1/devnet}"
TS=$(date -u +%Y%m%dT%H%M%SZ)
STAGE=$(mktemp -d)
OUT_DIR="ops/.backups"
mkdir -p "$OUT_DIR"

bcli() { bitcoin-cli -regtest -datadir="$BASE/bitcoind" -conf="$BASE/bitcoin.conf" -rpcuser=konfirm -rpcpassword=konfirm "$@"; }

echo "staging secrets in $STAGE ..."
mkdir -p "$STAGE/nodes/hub" "$STAGE/nodes/relay" "$STAGE/nodes/agent" "$STAGE/wallets" "$STAGE/db"

for pair in "hub:node-a" "relay:node-relay" "agent:node-b"; do
  name="${pair%%:*}"; dir="${pair##*:}"
  cp "$BASE/$dir/regtest/hsm_secret" "$STAGE/nodes/$name/hsm_secret"
  cp "$BASE/$dir/regtest/emergency.recover" "$STAGE/nodes/$name/emergency.recover"
done

# Signer wallets hold real private keys for the 2-of-3 treasury multisig — export full
# descriptors (private) per signer. The treasury wallet itself is watch-only by design (holds no
# private keys), so there is nothing secret to back up there beyond its public descriptor, which
# isn't a secret and is reconstructible from the signer pubkeys anyway.
for w in signer1 signer2 signer3; do
  bcli -rpcwallet="$w" listdescriptors true > "$STAGE/wallets/$w.descriptors.json"
done

# The facilitator's macaroon HMAC secret + all merchant/charge records.
pg_dump "${DATABASE_URL:-postgresql:///konfirm_btc_dev}" > "$STAGE/db/konfirm_btc_dev.sql"

(cd "$STAGE" && find . -type f -exec sha256sum {} \; | sort) > "$STAGE/MANIFEST.sha256"

ARCHIVE="$OUT_DIR/konfirm-btc-backup-$TS.tar.enc"
tar -C "$STAGE" -cf - . | openssl enc -aes-256-cbc -pbkdf2 -salt -pass env:BACKUP_PASSPHRASE -out "$ARCHIVE"
sha256sum "$ARCHIVE" > "$ARCHIVE.sha256" 2>/dev/null || shasum -a 256 "$ARCHIVE" > "$ARCHIVE.sha256"

rm -rf "$STAGE"
echo "backup written: $ARCHIVE"
echo "move this off-machine now — it is not protected by being in this repo's working tree (and must never be committed)."
