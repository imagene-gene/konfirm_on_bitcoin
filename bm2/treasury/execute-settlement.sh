#!/usr/bin/env bash
# execute_settlement — combine any 2-of-3 approvals, finalize, and broadcast. Traps (does not
# fake success) if fewer than the threshold signed: finalizepsbt's `complete` stays false and
# sendrawtransaction is skipped.
set -euo pipefail
: "${BASE:=/Users/mac/konfirm_on_bitcoin/bm1/devnet}"
PSBT_A="${1:?usage: execute-settlement.sh <signed_psbt_a> <signed_psbt_b>}"
PSBT_B="${2:?usage: execute-settlement.sh <signed_psbt_a> <signed_psbt_b>}"

bcli() { bitcoin-cli -regtest -datadir="$BASE/bitcoind" -conf="$BASE/bitcoin.conf" -rpcuser=konfirm -rpcpassword=konfirm "$@"; }

COMBINED=$(bcli combinepsbt "[\"$PSBT_A\",\"$PSBT_B\"]")
FINALIZED=$(bcli finalizepsbt "$COMBINED")
COMPLETE=$(echo "$FINALIZED" | python3 -c "import json,sys;print(json.load(sys.stdin)['complete'])")

if [ "$COMPLETE" != "True" ]; then
  echo "NOT ENOUGH SIGNATURES — settlement not executed" >&2
  exit 1
fi

HEX=$(echo "$FINALIZED" | python3 -c "import json,sys;print(json.load(sys.stdin)['hex'])")
bcli sendrawtransaction "$HEX"
