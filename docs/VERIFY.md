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

---

# BM2 — Verification Evidence

Native Bitcoin treasury (2-of-3 P2WSH multisig + PSBT), proven live on regtest, 2026-10-31.
Same `propose → approve → execute` shape as the Stellar treasury contract, but built entirely
from bitcoind's own PSBT/multisig RPCs — no custom contract-equivalent logic (Wozniak rule).

## Environment
- Reused the already-funded regtest `bitcoind` from BM1 (`bm1/devnet`), rather than standing up
  a fifth node.
- Three signer wallets (`signer1`/`signer2`/`signer3`), each a normal descriptor wallet holding
  one real private key — mirrors the Stellar `deployer`/`signer2`/`signer3` roles.
- One dedicated watch-only `treasury` wallet (`disable_private_keys=true`) holding the
  `wsh(multi(2,...))` descriptor — this is where the multisig UTXOs live and where PSBTs get
  built. Signer wallets never import this descriptor; a PSBT already carries its own
  witnessScript, so `walletprocesspsbt` signs correctly using only the signer's own key.
- Treasury address: `bcrt1qmpphs4lcmgal2vz89gj8u3eqrstlzdnuueza8427n4snmamavcuqs5u6la`, funded
  with 5 BTC.
- Scripts: `bm2/treasury/propose-settlement.sh`, `approve-settlement.sh`,
  `execute-settlement.sh` — thin wrappers over `bitcoin-cli`, no hand-rolled PSBT parsing.

## Result (two recorded runs)
**Happy path, signer1+signer2 approve:**
- `propose-settlement.sh <merchant_addr> 1.5` → unsigned PSBT
- `approve-settlement.sh signer1 <psbt>` → partial sig, `complete: false`
- `approve-settlement.sh signer2 <psbt>` → partial sig, `complete: false`
- `execute-settlement.sh <sig1> <sig2>` → combined, `complete: true`, broadcast
  `a94c3fc30683194f2e4aaeea35e9ece2bec1f7f215932254d204041abbdb8184`
- After 1 confirmation: merchant received exactly 1.5 BTC
  (`getreceivedbyaddress` cross-checked, not just the broadcast exit code); treasury balance
  moved 5.0 → 3.49999811 (1.5 paid + ~0.0000019 real network fee).

**Happy path again, signer2+signer3 approve (proves the threshold isn't hardcoded to one pair):**
- Second settlement, 0.75 BTC to a second merchant address, broadcast
  `fc173e296cf166be099002c5a560d2178cc9238f5f80bcebadf982e668debc70`, 1 confirmation, merchant
  balance cross-checked at exactly 0.75 BTC, treasury balance moved 3.49999811 → 2.74999622.

**Fail-safe path (matches the Stellar M2 evidence discipline — trap, don't fake success):**
- Called `execute-settlement.sh` with only one real signature (same signer's PSBT passed twice,
  simulating 1-of-2). Script correctly refused: `NOT ENOUGH SIGNATURES — settlement not
  executed`, exit code 1, nothing broadcast. `finalizepsbt`'s own `complete: false` is checked
  before ever calling `sendrawtransaction` — not inferred from a try/catch.

## What this is not (yet)
- **Regtest, not signet/mainnet.** No real-money or real-network-timing pressure tested yet.
- **P2WSH, not Taproot MuSig2.** Simpler and more battle-tested, per the brief's own call —
  MuSig2 key aggregation is a real upgrade path later, not needed to prove the mechanism.
  Same tradeoff logic as BM1 choosing a hand-rolled L402 flow over `aperture`: prove the shape
  first, optimize the primitive later.
- **No admin UI yet.** This is the backend/scripting layer only, mirroring where the Stellar
  treasury work was before its admin UI got built (backend PR #221 before frontend PR #224).
- **Keys live in bitcoind wallets, not hardware/KMS.** Fine for proving the flow; a real signer
  needs real key custody, exactly as flagged for the Stellar facilitator key hardening work.

## How to rerun BM1
Historical: `bm1/resource-server/` was deleted 2026-12-01 (recover it from git history). The
current BM1 path is the facilitator + merchant-backend rerun further down, or `node ops/prove-all.js`.
```
BASE=bm1/devnet
LIGHTNING_DIR="$BASE/node-a" PORT=4021 node bm1/resource-server/server.js &
LIGHTNING_DIR="$BASE/node-b" RESOURCE_URL="http://127.0.0.1:4021/paid-resource" node bm1/agent-client/client.js
```
Nodes are left running after this verification run; see `bm1/devnet/node-a/config` and
`node-b/config` for ports. Stop with `lightning-cli --lightning-dir=bm1/devnet/node-a stop` (and
`node-b`), then `bitcoin-cli ... stop`.

## How to rerun BM2
```
export BASE=bm1/devnet   # reuses BM1's funded regtest bitcoind
PSBT=$(bm2/treasury/propose-settlement.sh <merchant_addr> <amount_btc>)
S1=$(bm2/treasury/approve-settlement.sh signer1 "$PSBT")
S2=$(bm2/treasury/approve-settlement.sh signer2 "$PSBT")
bm2/treasury/execute-settlement.sh "$S1" "$S2"
```
Any 2 of `signer1`/`signer2`/`signer3` work. Wallets (`treasury`, `signer1-3`, `miner`) persist
in `bm1/devnet/bitcoind`; `loadwallet` them after a bitcoind restart — they aren't auto-loaded.

---

# BM3 — Verification Evidence

Classic payment acceptance, proven live on regtest, 2026-11-01. Per the brief: "a confirmed
Bitcoin tx already is the attestation" — no payment contract needed, just a reconciler that
independently verifies against the chain, same discipline as konfirm-backend's Horizon
reconciler never trusting a client's say-so.

## Environment
- Reused BM1/BM2's regtest `bitcoind` (`bm1/devnet`), plus a new dedicated
  `merchant-payments` wallet (receiving only — distinct from `miner`, `treasury`, `signer1-3`).
- `bm3/payment-links/create-link.js`: issues a fresh address + expected amount, recorded in
  `bm3/.state/links.json`.
- `bm3/reconciler/reconcile.js`: for each pending link, asks bitcoind directly
  (`listreceivedbyaddress` + `gettransaction`) what was actually received — never trusts the
  payer — and attests once confirmations clear the threshold. One attestation per txid,
  deduped, written to `bm3/.state/attestations.json`.

## Result (three recorded cases)
1. **Before payment:** reconciler run against a pending link → `0 new attestation(s)`. Confirms
   it doesn't fabricate an attestation just because a link exists.
2. **Paid in full:** link for 0.25 BTC, paid via a real `sendtoaddress` from `miner`
   (txid `dcf0af597f1053367eac7156780eec8caa66237201fb9e40144de5ec7f8d5c67`), 2 confirmations.
   Reconciler attested it: `received_btc: 0.25`, `matches_expected: true`. Link status flipped
   to `attested`.
3. **Dedup:** reran the reconciler with no new payment → `0 new attestation(s)`, confirming the
   first txid isn't re-attested.
4. **Underpaid (real short payment, not simulated):** link for 0.5 BTC, paid only 0.3 BTC
   (txid `c9414649cc41b3101e595178c06fe34687b30b9b39aa2121a17329d8332bedd3`), 1 confirmation.
   Reconciler recorded the real amount received (`received_btc: 0.3`) with
   `matches_expected: false` and set link status to `underpaid` — it does not silently treat a
   short payment as settled.

## What this is not (yet)
- **Regtest, not L1 mainnet/signet.** No real fee-market or mempool pressure tested.
- **No payment links UI, no QR/SEP-7-equivalent deep link.** Backend/reconciler layer only,
  same stage BM1 and BM2 are at.
- **State is a local JSON file, not a database.** Fine for proving the reconciler logic; a real
  deployment needs the same Postgres-backed model konfirm-backend already uses.
- **No overpayment handling, no partial-refund path.** Underpaid is detected and flagged; what
  to do about it (wait for a top-up? refund? mark failed after a timeout?) is a product decision
  not made here.

## How to rerun BM3
```
export BASE=bm1/devnet
node bm3/payment-links/create-link.js 0.25 "order-123"
# pay the printed address from any wallet, mine confirmations, then:
node bm3/reconciler/reconcile.js 1   # 1 = min confirmations required
```

---

# BM1 rebuild — architecture stress test and fix (2026-11-02)

**Finding (user-requested stress test against the original working brief's own design rules):**
the original BM1 (`bm1/resource-server/`) had the "merchant" shell out to its *own*
`lightning-cli`. That directly violates the brief's own Jobs principle — *"the integration
contract stays one API call, exactly like Stripe... never exposed to the merchant"* — and the
original test only ever used a direct private channel, which never proved Lightning's actual
value (multi-hop routing) over a bespoke 2-party channel. BM1 as first built was a tech demo of
the L402 mechanism, not a demo of Konfirm as a payment processor.

## What changed
- **`bm1/facilitator/`** — this *is* Konfirm. It owns the Lightning node. Exposes
  `POST /v1/charges` (merchant requests an L402 challenge) and
  `GET /v1/charges/:id?macaroon=...` (merchant polls settlement, macaroon verified server-side
  by HMAC before any status is revealed). A merchant never touches a node.
- **`bm1/merchant-backend/`** — the rebuilt "resource server." Contains zero Lightning or
  Bitcoin CLI calls (verified: `grep -c "lightning-cli\|lightningd\|bitcoin-cli"` on the file
  matches only the comment explaining this, not actual code). Only ever calls the facilitator
  over plain HTTP.
- **Topology changed from a direct channel to a real 2-hop route**: closed the original
  agent↔hub direct channel (`close` call, mutual close, confirmed
  `f99c6971b0bfa01c5ee82c8504969ac8bc4e91bef6a225ab66ec7e1e2f92a5b4`) and opened
  `agent-node ↔ relay-node ↔ hub-node` instead, so the agent genuinely has no direct channel to
  the invoice-issuing node.
- `bm1/resource-server/` and `bm1/agent-client/` are left in place (agent-client needed no
  changes — it was already topology-agnostic) for history; `resource-server/` is superseded by
  `facilitator/` + `merchant-backend/` and should not be used as the integration model
  (deleted 2026-12-01; it lives in git history).

## Result (recorded run)
```
[agent] requesting resource without payment...
[agent] got 402, challenge: L402 macaroon="b2b720e1-...", invoice="lnbcrt10n1p4ws0l9..."
[agent] paying invoice over the real Lightning channel...
[agent] payment settled, preimage=e36bf7397309cbe27077843052ac3d7ce4e74cd41407ae6637e5f30a780e675d
[agent] retrying with L402 credential...
[agent] got 200: {"ok":true,"resource":"the answer is 42","paid_sat":1}
[agent] BM1 PASSED
```

Cross-checked independently, same discipline as the original BM1 (never trust the happy-path
exit code alone):
- **Multi-hop proof**: relay-node's own `listforwards` (not the agent's or hub's say-so) shows
  it received 1001 msat on `180x2x0` (from agent) and forwarded exactly 1000 msat out on
  `180x1x0` (to hub), 1 msat fee, `status: settled`. The agent had zero direct channel to the
  hub — this payment could not have settled without genuinely routing through relay-node.
- **Hub's own invoice record** (`listinvoices` on the facilitator's node, independent of the
  facilitator process's in-memory claim): `status: paid`, `amount_received_msat: 1000`.
- **Merchant code audit**: zero real Lightning/Bitcoin CLI invocations in
  `merchant-backend/server.js` — the architecture claim is actually true, not just asserted.

## What this still is not
- **Facilitator state is in-memory, not persisted.** Same gap as BM1's original macaroon store;
  a restart loses in-flight charges. Needs the same Postgres model as konfirm-backend before
  this is more than a proof.
- **One facilitator node, no redundancy, no liquidity management.** Proves the shape works;
  running a real LSP-grade hub (inbound liquidity for merchants, rebalancing, watchtowers) is
  still the Musk-principle gap flagged from the start and not addressed here.
- **Regtest only.** Same signet-repeat gap as before — multi-hop routing over real-network
  conditions (actual fee markets, real peer selection, real failure modes) is unverified.
- **Facilitator and merchant-backend auth is a bearer macaroon, no merchant account system.**
  Fine to prove the shape; a real Konfirm needs merchant onboarding/API keys, matching how
  Stripe (and Stellar Konfirm's own backend) actually gate `POST /v1/charges`-equivalent calls.

## How to rerun
```
export BASE=bm1/devnet
LIGHTNING_DIR="$BASE/node-a" PORT=4030 node bm1/facilitator/server.js &
FACILITATOR_URL="http://127.0.0.1:4030" PORT=4031 node bm1/merchant-backend/server.js &
LIGHTNING_DIR="$BASE/node-b" RESOURCE_URL="http://127.0.0.1:4031/paid-resource" node bm1/agent-client/client.js
```
Requires the `agent-node ↔ relay-node ↔ hub-node` topology (see `bm1/devnet/node-relay/`) —
a direct agent↔hub channel would let payment route directly and defeat the multi-hop proof.

---

# Launch-readiness pass (2026-11-10)

Addresses the top-5 risk-ranked gaps plus the secondary scope items from the launch-readiness
review. Regtest only — nothing here changes the signet/mainnet status below.

## 2. Key custody — backup + restore drill built and proven
`ops/backup-keys.sh` / `ops/restore-drill.sh`. Previously: `hsm_secret` (node identity/channel
keys) and `emergency.recover` (SCB) for all three CLN nodes, plus the three signer wallets'
private descriptors and the facilitator's Postgres-persisted macaroon secret, existed in exactly
one place with no backup — disk loss meant total, unrecoverable loss.
- Backup: one AES-256-CBC/PBKDF2-encrypted archive (openssl, no new dependency) + a sealed
  SHA-256 manifest. Ran live: `ops/.backups/konfirm-btc-backup-20261110T085656Z.tar.enc`.
- Restore drill run live: decrypted into a scratch dir, all 10 files verified byte-for-byte
  against the sealed manifest — **PASSED**.
- Negative case run live: wrong passphrase → `bad decrypt`, exit 1, no silent corruption.
- **Still open**: the archive only exists on this one machine right now. The script's own
  output tells the operator to move it off-machine; that physical step hasn't been done. An
  untested backup sitting next to the thing it backs up is not yet a real mitigation.

## 3. Signet — still blocked, re-checked live
`scantxoutset` against the funding address `tb1q8a07tn66ttg3y6nmth8s7qmg5vdlc0xqnjnkh7` on
2026-11-10: `total_amount: 0.0`. Signet `bitcoind` itself is fully synced (height 330219). The
deposit still has not arrived, 10 days after the first check. External dependency, unchanged.

## 4. Facilitator persistence + merchant accounts — rebuilt on Postgres, proven
`db/schema.sql`, `lib/db.js`, `bm1/facilitator/server.js` (v2), `bm1/facilitator/provision-merchant.js`.
- Charge state and the macaroon HMAC secret moved from in-memory to Postgres (`konfirm_btc_dev`).
- Per-merchant API keys (`provision-merchant.js`, sha256-hashed at rest, raw key shown once) —
  `POST /v1/charges` now requires `Authorization: Bearer <api_key>` and attributes every charge
  to a specific `merchant_id`; a second real merchant can now actually be onboarded.
- **Restart-durability test run live**: created a charge, paid the real BOLT11 invoice over the
  agent↔relay↔hub route, then `kill -9`'d the facilitator process mid-flow and restarted it fresh.
  The macaroon issued by the dead process still verified against the new process (secret reloaded
  from Postgres), and `GET /v1/charges/:id` correctly reported `settled: true` — cross-checked
  independently against the hub node's own `listinvoices` (`status: paid`,
  `amount_received_msat: 1000`), not the facilitator's cached flag.
- **Auth-rejection test run live**: no API key → 401; garbage API key → 401; real API key → 200.
- Full BM1 happy path rerun end-to-end against the new facilitator — still `BM1 PASSED`.

## 5. Ops safety net — monitoring built and proven; watchtower confirmed absent, not faked
`ops/healthcheck.js`, `ops/healthcheck-cron.sh`.
- Independently checks bitcoind, all three CLN nodes (and flags any channel not
  `CHANNELD_NORMAL`/`ONCHAIN`), the facilitator HTTP endpoint, the merchant-backend HTTP endpoint,
  and the Postgres connection. Reports a single `ok`/`degraded` verdict naming the specific
  failing check, exits nonzero on any failure.
- **Run live, both states**: all green → exit 0; `kill -9`'d the facilitator → correctly reported
  `degraded`, `failing: ["http:facilitator"]`, exit 1.
- Cron wrapper logs every run to `ops/.logs/healthcheck.log`, failures additionally to
  `ops/.logs/alerts.log`.
- **Installed into launchd (2026-11-10), confirmed live**: `~/Library/LaunchAgents/com.konfirm-on-bitcoin.healthcheck.plist`,
  `StartInterval=300` (every 5 min), `RunAtLoad=true`. Bootstrapped with `launchctl bootstrap`
  (exit 0), confirmed running via `launchctl list`, and confirmed it actually fired on schedule —
  not just loaded — by observing a new timestamped entry in `ops/.logs/healthcheck.log`
  (`2026-11-10T10:18:45Z`) distinct from the manual test run before it.
  Manage with: `launchctl list | grep konfirm-on-bitcoin` (check it's running),
  `launchctl bootout gui/$(id -u) ~/Library/LaunchAgents/com.konfirm-on-bitcoin.healthcheck.plist`
  (stop it).
- **Watchtower: searched for, confirmed absent.** No `teos`/watchtower binary exists anywhere on
  this machine (checked, not assumed). CLN's own `chanbackup` plugin is active (confirmed via
  `staticbackup`) — that protects against operator data loss, not against a counterparty cheating
  while the hub is offline. A real watchtower (e.g. TEOS) is still an open gap, not implemented.

## Secondary items (previously "not in top 5")
- **BM3 state moved from local JSON to Postgres** (`payment_links`, `payment_attestations` —
  `db/schema.sql`). Dedup is now a DB constraint (`txid PRIMARY KEY`), not an in-process `Set`
  that resets on restart. The 2026-11-01 evidence (both links, both attestations) was carried
  over via `bm3/migrate-json-to-db.js` — not lost.
- **Underpayment/expiry policy decided and implemented** (previously an explicitly undecided
  product call): a pending or underpaid link expires 24h after creation; no automatic refund (no
  return address exists in this flow). This is a default, not a researched product decision —
  revisit before launch. **Proven live**: created a link, fast-forwarded its `expires_at` into
  the past, reran the reconciler — correctly flipped to `expired`.
- **Full BM3 flow rerun end-to-end on the new DB backend**: created a link, paid it from `miner`,
  mined a confirmation, reconciled → attested; reran reconciler → `0 new attestation(s)` (dedup
  via DB constraint, not memory).
- **Aperture L402 swap: evaluated, rejected.** Aperture is built on LND's gRPC; this entire stack
  is core-lightning. Forcing the swap means discarding proven BM1 work or hand-building an
  LND-shaped adapter — worse than the hand-rolled scheme it would replace. Kept the hand-rolled
  macaroon flow, now hardened (persisted secret, timing-safe compare, per-merchant auth).
- **BM4 (Taproot Assets): deliberately not started.** Flagged in the PRD as highest technical
  risk; `tapd` is also LND-native, same compatibility problem as aperture, and starting it as a
  tail-end add here risked a half-finished result. Needs its own dedicated slice with a defined
  kill criterion.

## What is still not done
- The encrypted backup exists but **has not been moved off this machine**.
- No real watchtower. No HSM/KMS (keys are still in local wallet files, now at least backed up).
- Still regtest-only; signet is still blocked on an external deposit.
- ~~No merchant payout leg~~ — closed 2026-11-30, see "Merchant payouts" below.

## How to rerun the launch-readiness checks
```
export DATABASE_URL="postgresql:///konfirm_btc_dev"
node db/migrate.js                                   # idempotent

# facilitator (now DB-backed, requires a provisioned merchant API key)
node bm1/facilitator/provision-merchant.js "Some Merchant"
LIGHTNING_DIR=bm1/devnet/node-a PORT=4030 node bm1/facilitator/server.js &
MERCHANT_API_KEY="<key from above>" FACILITATOR_URL="http://127.0.0.1:4030" PORT=4031 \
  node bm1/merchant-backend/server.js &
LIGHTNING_DIR=bm1/devnet/node-b RESOURCE_URL="http://127.0.0.1:4031/paid-resource" \
  node bm1/agent-client/client.js

# bm3, now DB-backed
node bm3/payment-links/create-link.js 0.1 "order-x"
node bm3/reconciler/reconcile.js 1

# ops
node ops/healthcheck.js
BACKUP_PASSPHRASE="..." ops/backup-keys.sh
BACKUP_PASSPHRASE="..." ops/restore-drill.sh ops/.backups/<archive>.tar.enc
```

---

# Merchant payouts (2026-11-30, regtest)

Before this, a merchant's charge proceeds settled into Konfirm's hub node and never left — the
product took money and paid nobody. Now a merchant withdraws to an invoice from its own wallet
(any Lightning wallet; still no node required).

## What was built
- `payouts` table (`db/schema.sql`): `payment_hash UNIQUE` (an invoice can never be paid out
  twice, by anyone), `UNIQUE (merchant_id, idempotency_key)`.
- Facilitator (`bm1/facilitator/server.js`):
  - `GET /v1/balance` — settled charges − succeeded payouts (amount + actual fee) − pending
    payouts (amount + max fee, reserved). Paid-but-never-polled charges are synced from the hub
    node first, so an agent that pays and walks away still credits the merchant.
  - `POST /v1/payouts {bolt11}` + required `Idempotency-Key` header. Rejects undecodable,
    amountless, expired, wrong-network and hub-payable invoices. Balance check + reservation run
    under a `SELECT ... FOR UPDATE` row lock on the merchant. Paid with **`xpay`** (`pay` is
    deprecated in CLN v26.06, removed after v27.03). Max fee = max(5000 msat, 1%).
  - `GET /v1/payouts/:id` — scoped to the calling merchant.
  - Outcome is read from the hub node's own `listpays` ledger, never inferred from whether the
    `xpay` call threw: `complete` → succeeded (fee recorded), `failed` → failed (reservation
    released), no ledger entry → failed only if the attempt errored or the row is >5 min old.
- `ops/healthcheck.js`: new `hub:liquidity` check (outbound and inbound vs thresholds,
  `HUB_MIN_OUTBOUND_MSAT` / `HUB_MIN_INBOUND_MSAT`, default 100000 msat).

## Findings along the way
- **The hub had zero outbound liquidity.** The relay opened the hub's only channel, so everything
  the hub had received sat under its channel reserve — `spendable_msat: 0`. Konfirm could take
  payments and could not pay out one sat, while every health check reported green. Fixed
  operationally: funded the hub on-chain (0.05 BTC) and opened a hub-funded 2M sat channel to the
  relay (`215x1x0`, funding tx `2d4e18ef...79927`). Fixed for detection: `hub:liquidity` check,
  verified both ways (green at real liquidity; `degraded`, exit 1, when the threshold exceeds it).
- **The first concurrency test was fake.** A 2-request race still passed with the row lock
  deliberately removed (the requests never overlapped). Rewritten as 8 simultaneous requests with
  room for one; against the lock-less code it **failed for real** — 2 payouts succeeded and the
  relay received 16000 msat. With the lock restored it passes: 1 paid, 7 × 409.

## Result — `node ops/prove-all.js`: ALL PROOFS PASSED 26/26
New payout proofs (9), each cross-checked on the recipient node's own `listinvoices`:
- no balance → 409, recipient received nothing
- 3 × 10 sat charges paid by the agent, never polled → balance 30000 msat
- rejects missing Idempotency-Key, garbage, amountless, hub-payable invoices (400)
- payout of 10 sat succeeds; relay ledger shows 10000 msat received; hub `listpays` complete
- replay with the same key → same `payout_id`; relay still received exactly 10000 msat once
- same invoice under a new key → 409; reused key with a new invoice → 409
- another merchant's API key cannot read the payout (404)
- destination rejects the payment (invoice deleted at the wallet, CLN code 203) → payout
  `failed`, reservation released, balance back to exactly where it was
- 8 concurrent payouts against a balance with room for one → exactly 1 succeeds, 7 × 409,
  relay received 8000 msat total (verified to FAIL with the lock removed)

## Open, and why it matters
- **API-key compromise drains a merchant's balance.** Anyone with the key can withdraw to any
  invoice. Mitigation not built: payout-destination allowlist, withdrawal limits, or a second
  factor on payouts. This is the cheapest attack on the system now that money can leave.
- **Liquidity is manual.** The check now alerts; nothing rebalances or tops up automatically.
- The agent side (`agent-client`, harness) still uses the deprecated `pay`; migrate to `xpay`
  before upgrading CLN past v27.03.

---

# Audit + prioritized fix loop (2026-12-01 → 2026-12-02, regtest)

Whole-repo audit, then fix → test → verify, highest priority first. Every fix has a regression
test in `ops/prove-all.js`; the money/security ones were first reproduced live on the old code.

## Fixed (with the evidence that the bug was real)
| Priority | Bug | Proof it was real | Fix |
|---|---|---|---|
| Must | One payment = unlimited calls; preimage never checked | Live: 1 sat paid → three 200s; garbage preimage → 200 | `POST /v1/charges/:id/redeem` checks sha256(preimage) = payment_hash, node says paid, `redeemed_at` set once → replay 409, wrong preimage 401 |
| Must | Healthcheck ran every ~10 s, not 5 min | 2,616 runs in one morning, 43 MB log | `KeepAlive` off for the healthcheck job (`ops/install-services.sh` + live plist) |
| Must | Each healthcheck created a real charge + invoice | 53,629 hub invoices, 35 ever paid | Probe with a forged L402 credential → 401, creates nothing; test asserts charge count unchanged |
| Must | Reconciler never saw late money | Code path: expiry ran before the scan, attested/expired links never rescanned | Scan every link < 30 days old first, expire only links with no confirmed funds; test: confirm-after-expiry → attested, second payment → overpaid |
| Must | Stolen API key can withdraw to any wallet | Design: payout destination was whatever invoice the caller sent | `payout_destinations` allowlist, editable only via operator script `bm1/facilitator/allow-payout-destination.js`; test: thief-wallet invoice → 403, thief invoice stays unpaid, balance untouched |
| Should | Balance/payout polled the node once per open charge | Measured: 1,777 ms at 200 unpaid charges (~9 ms each; ~45 s for the dev merchant's junk) | Cursor sync on CLN's `updated_index`, paged 500/page (an unpaged catch-up hit execFile's 1 MB cap → 500, caught on the first try); steady state 320 ms; boot-time catch-up (cold: 41k invoices, 113 s) |
| Should | Failed payout could keep its reservation forever | Live: xpay returned failure before listpays said `failed`; row stayed `pending` | Re-check the ledger up to 5 s after xpay; every balance/payout call resolves the merchant's pending payouts; test forces a stale `pending` row and asserts release |
| Should | Hub kept every expired invoice forever | 41,583 expired + 12,825 unpaid invoices | CLN autoclean: `autoclean-expiredinvoices-age=86400` (paid invoices never cleaned — they are settlement evidence), persisted in `node-a/regtest/config.setconfig` |
| Should | Services listened on all interfaces | `lsof`: `*:4030`, `*:4031` | Bind `127.0.0.1` unless `HOST` is set; verified `127.0.0.1:4030/4031` |
| Should | 500s leaked command lines/paths and weren't logged | Code read: error text echoed to caller | Log server-side, return `internal error`; test forces a real 500 and asserts no `lightning-cli`/path in the body |
| Should | Charges "expired" at 24 h, invoices payable 7 days | CLN default invoice expiry | Invoices created with 86400 s expiry |
| Should | `resource_id` unvalidated | `{"resource_id":{"a":1}}` stored as `[object Object]` | string, ≤ 200 chars |
| Should | Agent side used deprecated `pay` | `pay` removed after CLN v27.03 | `xpay` in `agent-client` and the harness |
| Lean | Dead code | Grep: no references | Deleted `bm1/resource-server/`, `bm3/migrate-json-to-db.js` (git history keeps both); `cliNamed` one line; `migrate.js` reuses `lib/db` |

## Not done, and why
- **Stale key backup** — archive sealed 2026-11-10; hub and relay channel backups changed 2026-12-02;
  28 payouts, 27 merchants and the allowlist are not in it. Needs the operator's passphrase: re-run
  `ops/backup-keys.sh` + `ops/restore-drill.sh`, then replace the off-machine copies.
- **Hardcoded `-regtest` + RPC creds in 8 files** — deferred until signet is funded. The signet
  `bitcoind` is not running (not launchd-supervised); last check 2026-11-30: funding address 0.
- **Existing merchants have empty payout allowlists** — their payouts now return 403 until the
  operator registers their wallet node (intended: fail closed).
- **Custodial wallets** share one node id, so allowlisting one admits any user of that provider —
  marked `shortcut:` in `allow-payout-destination.js`; move to registered BOLT12 offers first.

## Result
`node ops/prove-all.js` → **ALL PROOFS PASSED 30/30**, run twice back to back (2026-12-02), with
the agent side on `xpay`. Healthcheck `ok`. Hub autoclean: expired invoices 41,583 → 5,653
(the rest are < 1 day past expiry and go in later hourly cycles); paid invoices 78 → 78, untouched.
