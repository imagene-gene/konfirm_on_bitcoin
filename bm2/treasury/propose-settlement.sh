#!/usr/bin/env bash
# propose_settlement — build an unsigned PSBT paying a merchant from the treasury multisig.
# Mirrors the Stellar treasury contract's propose_settlement call, but reuses bitcoind's own
# PSBT machinery instead of custom contract logic (Wozniak rule).
set -euo pipefail
: "${BASE:=/Users/mac/konfirm_on_bitcoin/bm1/devnet}"
: "${TREASURY_ADDR:=bcrt1qmpphs4lcmgal2vz89gj8u3eqrstlzdnuueza8427n4snmamavcuqs5u6la}"
MERCHANT_ADDR="${1:?usage: propose-settlement.sh <merchant_addr> <amount_btc>}"
AMOUNT="${2:?usage: propose-settlement.sh <merchant_addr> <amount_btc>}"

bcli() { bitcoin-cli -regtest -datadir="$BASE/bitcoind" -conf="$BASE/bitcoin.conf" -rpcuser=konfirm -rpcpassword=konfirm "$@"; }

bcli -rpcwallet=treasury walletcreatefundedpsbt '[]' \
  "[{\"$MERCHANT_ADDR\":$AMOUNT}]" 0 \
  "{\"includeWatching\":true,\"changeAddress\":\"$TREASURY_ADDR\"}" \
  | python3 -c "import json,sys;print(json.load(sys.stdin)['psbt'])"
