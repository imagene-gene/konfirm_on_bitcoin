# BM1 — Verification Evidence

Einstein's question, answered live, 2026-10-27: **yes** — one agent paid one resource server one
sat over a real Lightning channel via L402, end to end. Regtest, not signet yet (see "What this
is not," below) — same codepath, faster iteration, no faucet/confirmation wait.

## Environment
- `bitcoind -regtest` on a dedicated port (18543/18544, isolated from other local regtest nodes
  already running on this machine) — `bm1/devnet/bitcoin.conf`.
- Two real `core-lightning` v26.06.9 nodes, no mocks: `resource-server-node`
  (`0219a5ef726a...`) and `agent-node` (`03aca54183...`) — `bm1/devnet/node-a`, `bm1/devnet/node-b`.
- One funded channel, `short_channel_id 157x1x0`, 500,000 sat capacity, state `CHANNELD_NORMAL`.
- `bm1/resource-server/server.js`: issues a real BOLT11 invoice via `lightning-cli invoice`,
  gates `/paid-resource` on a macaroon + a preimage that it independently verifies against
  `lightning-cli listinvoices` (status must be `paid`, preimage must hash to the invoice's
  `payment_hash`) — the server never trusts the client's say-so.
- `bm1/agent-client/client.js`: requests the resource, gets a real 402 + L402 challenge, pays
  the invoice via `lightning-cli pay` (an actual HTLC over the channel, not a stub), retries with
  `Authorization: L402 <macaroon>:<preimage>`.

## Result (recorded run)
```
[agent] requesting resource without payment...
[agent] got 402, challenge: L402 macaroon="9f48ae1d...", invoice="lnbcrt10n1p4wpn63..."
[agent] paying invoice over the real Lightning channel...
[agent] payment settled, preimage=ef079d868853ddf57a38575a3a94e2b3f978ac9923043944a4abcbafe4820f04
[agent] retrying with L402 credential...
[agent] got 200: {"ok":true,"resource":"the answer is 42","paid_sat":1}
[agent] BM1 PASSED
```

Cross-checked independently against both nodes (not just the client's exit code):
- `node-a listinvoices`: `status: paid`, `amount_received_msat: 1000`,
  `payment_hash: 35e6a985978411cf405654ebd252cab7600726a719100db24a4a11369b44d7f1`
- `node-b listpays`: `status: complete`,
  `preimage: ef079d868853ddf57a38575a3a94e2b3f978ac9923043944a4abcbafe4820f04` (matches)
- Channel balance moved: `to_us_msat` 500,000,000 → 499,998,000 after the payment (real HTLC
  settlement, not a simulated balance).

## What this is not (yet)
- **Signet, not regtest.** The PDF's BM1 spec says signet. Regtest proves the mechanism with
  zero external dependencies; signet proves it against real network conditions (propagation,
  real confirmation times, a real faucet). Next step: repeat this exact test on signet — needs
  signet BTC (faucet) and ~1-6 real confirmations for channel funding, which takes wall-clock
  time regtest doesn't.
- **No aperture/standard L402 library.** This hand-rolls the L402 challenge/macaroon exchange
  instead of using Lightning Labs' reference `aperture` reverse proxy. Fine for BM1 (prove the
  mechanism), worth revisiting before anything resembling BM2+ production use — reuse over
  custom logic, per the brief's own Wozniak rule.
- **In-memory macaroon store, no liquidity/routing design.** Explicitly out of scope per
  `docs/PRD.md` — BM1 is the yes/no gate, not the product.

## How to rerun
```
BASE=bm1/devnet
LIGHTNING_DIR="$BASE/node-a" PORT=4021 node bm1/resource-server/server.js &
LIGHTNING_DIR="$BASE/node-b" RESOURCE_URL="http://127.0.0.1:4021/paid-resource" node bm1/agent-client/client.js
```
Nodes are left running after this verification run; see `bm1/devnet/node-a/config` and
`node-b/config` for ports. Stop with `lightning-cli --lightning-dir=bm1/devnet/node-a stop` (and
`node-b`), then `bitcoin-cli ... stop`.
