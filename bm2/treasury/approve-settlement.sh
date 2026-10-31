#!/usr/bin/env bash
# approve_settlement — one signer partially signs the proposed PSBT with their own wallet key.
# No descriptor import needed on the signer's wallet: the PSBT itself carries the witnessScript,
# and walletprocesspsbt signs whatever inputs match a key the wallet already holds.
set -euo pipefail
: "${BASE:=/Users/mac/konfirm_on_bitcoin/bm1/devnet}"
SIGNER="${1:?usage: approve-settlement.sh <signer_wallet> <psbt_b64>}"
PSBT="${2:?usage: approve-settlement.sh <signer_wallet> <psbt_b64>}"

bcli() { bitcoin-cli -regtest -datadir="$BASE/bitcoind" -conf="$BASE/bitcoin.conf" -rpcuser=konfirm -rpcpassword=konfirm "$@"; }

bcli -rpcwallet="$SIGNER" walletprocesspsbt "$PSBT" | python3 -c "import json,sys;print(json.load(sys.stdin)['psbt'])"
