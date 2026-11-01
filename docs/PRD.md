# konfirm_on_bitcoin PRD

Source: the original working brief (2026-10-26 working brief, copied in — this repo lives at
`/Users/mac/konfirm_on_bitcoin`, a sibling of `/Users/mac/konfirm`, not nested inside it). This
is a parallel product sharing Konfirm's backend/admin conventions — not a port of the four
Soroban contracts, which don't translate to Bitcoin (Script isn't Turing-complete, no native
multi-asset layer). See `/Users/mac/konfirm/docs/PRD.md` for the Stellar product this parallels.

## Decided wedge
Same as Stellar Konfirm: agent-to-agent micropayments. On Bitcoin the nearest-fit analog is
Lightning + L402 (HTTP 402 over Lightning), not a straight port of the `channel` contract.

## Build order (smallest/most-uncertain question first)
- [x] **BM1 — Answer Einstein's question (2026-10-27, regtest).** One agent, one resource
  server, one L402-gated API call, paid over a real Lightning channel. **Yes** — see
  `docs/VERIFY.md` for the recorded run and cross-checked evidence. **Signet repeat is
  in progress, not closed**: public signet `bitcoind` IBD finished 2026-10-29, but the agent
  node's real funding deposit (address `tb1q8a07tn66ttg3y6nmth8s7qmg5vdlc0xqnjnkh7`, provided
  by the user) hadn't arrived as of 2026-10-31 — this is a real external-faucet/manual-funding
  dependency, not a code blocker. Started BM2 in the meantime since it doesn't depend on this.
- [x] **BM2 — Treasury-on-Bitcoin (2026-10-31, regtest).** 2-of-3 P2WSH multisig + PSBT
  propose/approve/execute, mirroring the Stellar treasury admin flow. Two real settlements
  broadcast and confirmed (two different signer pairs), plus a fail-safe test proving
  under-signed PSBTs are refused, not faked. See `docs/VERIFY.md`. Signet repeat not done yet —
  same real-network-conditions gap as BM1.
- [x] **BM3 — Classic payment acceptance (2026-11-01, regtest).** Sats-denominated payment
  links + an L1 reconciler that independently attests confirmed payments, deduped by txid — "a
  confirmed Bitcoin tx already is the attestation," no contract needed. Four recorded cases:
  unpaid (no false attestation), paid-in-full (attested with real txid), dedup (rerun finds
  nothing new), and a real underpayment (correctly flagged `underpaid`, not silently accepted).
  See `docs/VERIFY.md`. Signet repeat not done yet — same gap as BM1/BM2.
- [ ] BM4 — Taproot Assets channel (stablecoin-denominated). Highest technical risk — last,
  smallest real-money exposure, treated as an experiment with a defined kill criterion.

## BM1 scope (current)
- Two local Lightning nodes (core-lightning), one channel, funded on regtest first for fast
  correctness proof, then signet for real evidence per `docs/VERIFY.md` discipline (real nodes,
  recorded result — no mocks).
- `resource-server/`: a tiny HTTP API that 402s an unpaid request with an L402 challenge
  (macaroon + BOLT11 invoice), and only serves the resource once presented a valid
  `Authorization: L402 <macaroon>:<preimage>` matching a settled invoice.
- `agent-client/`: calls the resource server, parses the 402 challenge, pays the invoice via the
  agent node's Lightning RPC, retries with the L402 header.
- No custom contract-equivalent logic — reuse CLN's own HTLC/invoice mechanics (Wozniak rule:
  fewer custom lines is a security property).

## Explicitly out of scope for BM1
Treasury, compliance, multi-asset, UI, channel liquidity/routing automation, watchtower. These
are Musk's "build for scale" concerns for BM2+ once BM1 proves the mechanism works at all.

## BM2 scope (current)
- `bm2/treasury/propose-settlement.sh`, `approve-settlement.sh`, `execute-settlement.sh` — thin
  `bitcoin-cli` wrappers, no hand-rolled PSBT/multisig logic (Wozniak rule).
- P2WSH 2-of-3 multisig, not Taproot MuSig2 — simpler, more battle-tested; MuSig2 key
  aggregation is a later optimization, not needed to prove the propose/approve/execute shape.
- Reuses BM1's regtest `bitcoind` rather than a dedicated BM2 devnet — one less moving part.

## Explicitly out of scope for BM2
Admin UI (mirrors where Stellar's treasury was before its UI landed), real key custody
(hardware/KMS — same gap flagged for the Stellar facilitator key), signet/mainnet.

## BM3 scope (current)
- `bm3/payment-links/create-link.js`: fresh address + expected amount, recorded locally.
- `bm3/reconciler/reconcile.js`: independently verifies each link against bitcoind
  (`listreceivedbyaddress` + `gettransaction`), attests once confirmations clear, dedupes by
  txid, flags real underpayment rather than accepting it silently.
- Dedicated `merchant-payments` wallet (receiving only, separate from `miner`/`treasury`/signers).

## Explicitly out of scope for BM3
Payment-link UI, QR/deep-link checkout, a real database (local JSON stands in for
konfirm-backend's Postgres model), overpayment/refund handling, signet/mainnet.
