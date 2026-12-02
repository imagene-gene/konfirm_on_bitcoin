-- Konfirm on Bitcoin — facilitator persistence.
-- Fixes two launch-blocking gaps flagged in docs/VERIFY.md: (1) charge state was in-memory and
-- lost on every restart, (2) there was no merchant account concept, so a second real merchant
-- could never be onboarded (one shared macaroon secret, no API keys).

CREATE TABLE IF NOT EXISTS facilitator_config (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
-- Holds the macaroon HMAC secret (hex). Must survive restarts — otherwise every macaroon issued
-- before a restart becomes unverifiable and any in-flight charge is unrecoverable even though
-- the charge row itself persists.

CREATE TABLE IF NOT EXISTS merchants (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name          TEXT NOT NULL,
  api_key_hash  TEXT NOT NULL UNIQUE, -- sha256(api_key), never store the raw key
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  disabled_at   TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS charges (
  id            UUID PRIMARY KEY,
  merchant_id   UUID NOT NULL REFERENCES merchants(id),
  resource_id   TEXT NOT NULL,
  amount_msat   BIGINT NOT NULL,
  payment_hash  TEXT NOT NULL,
  bolt11        TEXT NOT NULL,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled', 'expired')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS charges_merchant_id_idx ON charges (merchant_id);
CREATE INDEX IF NOT EXISTS charges_payment_hash_idx ON charges (payment_hash);
CREATE INDEX IF NOT EXISTS charges_status_created_at_idx ON charges (status, created_at);
-- Charges expire 24h after creation if unpaid (mirrors the BM3 link policy below): BOLT11
-- invoices expire on their own, but the charge row must not stay 'pending' forever — the
-- 2026-11-10 evidence run left 56 of them. A late payment still wins: the hub node's invoice
-- status is authoritative, not this column (see facilitator/server.js).
-- The ALTER pair below migrates an existing DB in place; DROP+ADD is idempotent as a pair.
-- One payment buys one call: set once, atomically, by POST /v1/charges/:id/redeem. Without it a
-- single paid credential unlocked the resource forever (proven live 2026-12-01).
ALTER TABLE charges ADD COLUMN IF NOT EXISTS redeemed_at TIMESTAMPTZ;
ALTER TABLE charges DROP CONSTRAINT IF EXISTS charges_status_check;
ALTER TABLE charges ADD CONSTRAINT charges_status_check CHECK (status IN ('pending', 'settled', 'expired'));

-- BM3 payment links + reconciler. Was a local JSON file (bm3/.state/*.json) — fine to prove the
-- reconciler logic, not durable, no concurrency safety, no dedup guarantee beyond an in-process
-- Set. Moved to Postgres: txid PRIMARY KEY makes dedup a DB constraint, not an app-level check.
CREATE TABLE IF NOT EXISTS payment_links (
  id          UUID PRIMARY KEY,
  address     TEXT NOT NULL,
  amount_btc  NUMERIC(16,8) NOT NULL,
  label       TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'attested', 'underpaid', 'overpaid', 'expired')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Underpayment policy (previously an explicitly undecided product call, per docs/VERIFY.md):
  -- an underpaid or still-pending link expires 24h after creation rather than staying open
  -- forever. No automatic refund — BM3 has no return address to refund to; a human/support flow
  -- handles expired links. This is a default, not a researched product decision — revisit.
  expires_at  TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours')
);
-- 'overpaid' (2026-11-11): a real overpayment used to be labeled 'underpaid' by the reconciler's
-- float comparison — flagged, not silently accepted, same policy stance as underpaid. The ALTER
-- pair below migrates an existing DB in place (DROP+ADD is idempotent as a pair).
ALTER TABLE payment_links DROP CONSTRAINT IF EXISTS payment_links_status_check;
ALTER TABLE payment_links ADD CONSTRAINT payment_links_status_check
  CHECK (status IN ('pending', 'attested', 'underpaid', 'overpaid', 'expired'));

CREATE TABLE IF NOT EXISTS payment_attestations (
  txid              TEXT PRIMARY KEY,
  link_id           UUID NOT NULL REFERENCES payment_links(id),
  address           TEXT NOT NULL,
  expected_btc      NUMERIC(16,8) NOT NULL,
  received_btc      NUMERIC(16,8) NOT NULL,
  matches_expected  BOOLEAN NOT NULL,
  confirmations     INTEGER NOT NULL,
  block_height      INTEGER,
  attested_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS payment_attestations_link_id_idx ON payment_attestations (link_id);

-- Merchant payouts: settled charge proceeds leave the hub node to an invoice from the merchant's
-- own wallet. Before this, money settled into Konfirm's node and never left.
-- Balance = settled charges − succeeded payouts (amount + actual fee) − pending payouts
-- (amount + max_fee, reserved until the node says how it ended).
CREATE TABLE IF NOT EXISTS payouts (
  id               UUID PRIMARY KEY,
  merchant_id      UUID NOT NULL REFERENCES merchants(id),
  idempotency_key  TEXT NOT NULL,
  bolt11           TEXT NOT NULL,
  payment_hash     TEXT NOT NULL UNIQUE, -- one invoice can never be paid out twice, by anyone
  amount_msat      BIGINT NOT NULL CHECK (amount_msat > 0),
  max_fee_msat     BIGINT NOT NULL CHECK (max_fee_msat >= 0),
  fee_msat         BIGINT,
  preimage         TEXT,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'succeeded', 'failed')),
  failure_reason   TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at     TIMESTAMPTZ,
  UNIQUE (merchant_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS payouts_merchant_status_idx ON payouts (merchant_id, status);

-- Where a merchant's money may go. Managed only by the operator script
-- bm1/facilitator/allow-payout-destination.js — never through the API — so a stolen API key can
-- withdraw only to the merchant's own registered wallet node(s).
CREATE TABLE IF NOT EXISTS payout_destinations (
  merchant_id    UUID NOT NULL REFERENCES merchants(id),
  payee_node_id  TEXT NOT NULL CHECK (payee_node_id ~ '^0[23][0-9a-f]{64}$'),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (merchant_id, payee_node_id)
);
