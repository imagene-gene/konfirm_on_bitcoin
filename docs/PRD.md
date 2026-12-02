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
- [x] **BM1 — Answer Einstein's question (2026-10-27, regtest; rebuilt 2026-11-02).** One
  agent, one resource server, one L402-gated API call, paid over a real Lightning channel.
  **Yes** — see `docs/VERIFY.md`. **Rebuilt after a user-requested stress test found the first
  cut violated the brief's own Jobs principle**: the "merchant" ran its own Lightning node,
  which no real merchant would do. Rebuilt as `facilitator/` (Konfirm's own node, the only one
  anyone else has to touch) + `merchant-backend/` (zero Lightning code, HTTP-only), and the
  topology changed from a direct agent↔merchant channel to a real 2-hop route
  (`agent↔relay↔hub`), independently proven via `relay-node`'s own forwarding ledger — not just
  asserted. See `docs/VERIFY.md`'s "BM1 rebuild" section. **Signet repeat still not closed**:
  public signet `bitcoind` IBD finished 2026-10-29, but the agent node's funding deposit
  (address `tb1q8a07tn66ttg3y6nmth8s7qmg5vdlc0xqnjnkh7`, user-provided) hadn't arrived as of
  2026-10-31 — external dependency, not a code blocker.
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
  Deliberately not started during the 2026-11-10 launch-readiness pass: `tapd` is LND-native,
  same CLN-compatibility gap as the rejected aperture swap below, and needs its own dedicated
  slice, not a tail-end add.

## Launch-readiness pass (2026-11-10, regtest) — see `docs/VERIFY.md` for proof
Closed: facilitator persistence + per-merchant API keys (Postgres, restart-durability proven
live), BM3 moved from local JSON to Postgres (dedup now a DB constraint), key-custody backup +
restore drill (proven live, both the happy path and a wrong-passphrase failure), ops health
monitoring (proven live against both a healthy and a killed facilitator), a documented
underpayment/expiry default for BM3 (24h, no auto-refund).
Monitoring is now wired into `launchd` (every 5 min, confirmed firing on schedule) — see
`docs/VERIFY.md`.
**Still open, unchanged in kind, not just unfinished detail**: the encrypted key backup hasn't been moved off this machine; there is
still no real watchtower or HSM/KMS; signet is
still blocked on the same external deposit as of 2026-11-30; ~~the facilitator has no payout leg~~
(closed 2026-11-30: merchant payouts via `xpay`, idempotent, row-locked, 26/26 proofs — see
`docs/VERIFY.md` "Merchant payouts"; new top open risk: a stolen API key can withdraw a merchant's
balance). Evaluated and rejected: swapping to Lightning
Labs' `aperture` for L402 (LND-only, incompatible with this CLN-based stack).

## BM1 scope (current, post-rebuild)
- Three local Lightning nodes: `hub-node` (facilitator-owned, formerly `resource-server-node`),
  `relay-node` (proves multi-hop), `agent-node`. Topology is `agent↔relay↔hub`, not a direct
  agent↔hub channel — a direct channel would let payment route around the proof.
- `facilitator/`: this is Konfirm. Owns the hub node. Exposes `POST /v1/charges` and
  `GET /v1/charges/:id?macaroon=...` (server-verified). The only Lightning-aware HTTP service
  in the whole flow.
- `merchant-backend/`: a real merchant's own API server. Zero Lightning/Bitcoin CLI calls —
  only talks to the facilitator over HTTP. This is the piece that makes the integration
  contract actually "one API call, like Stripe," per the brief's own Jobs principle.
- `agent-client/`: unchanged from the original BM1 — it was already topology-agnostic, calling
  the resource server, parsing the 402 challenge, paying via its own Lightning RPC.
- `resource-server/` (original): superseded by the rebuild; deleted 2026-12-01 (in git history
  before that date). It's the thing the rebuild fixed — not an integration model.
- No custom contract-equivalent logic anywhere — reuse CLN's own HTLC/invoice/routing mechanics
  (Wozniak rule: fewer custom lines is a security property).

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
