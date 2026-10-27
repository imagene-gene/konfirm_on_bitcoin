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
  `docs/VERIFY.md` for the recorded run and cross-checked evidence. Still needs a signet repeat
  (real confirmation times, real faucet) before this milestone is fully closed — regtest only
  proves the mechanism, not real-network conditions.
- [ ] BM2 — Treasury-on-Bitcoin: native multisig (P2WSH/Taproot MuSig2) + PSBT
  propose/approve/execute, mirroring the Stellar treasury admin UX.
- [ ] BM3 — Classic payment acceptance: sats-denominated payment links, L1 reconciler watching
  confirmations.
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
