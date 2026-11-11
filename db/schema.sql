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
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'settled')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  settled_at    TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS charges_merchant_id_idx ON charges (merchant_id);
CREATE INDEX IF NOT EXISTS charges_payment_hash_idx ON charges (payment_hash);

-- BM3 payment links + reconciler. Was a local JSON file (bm3/.state/*.json) — fine to prove the
-- reconciler logic, not durable, no concurrency safety, no dedup guarantee beyond an in-process
-- Set. Moved to Postgres: txid PRIMARY KEY makes dedup a DB constraint, not an app-level check.
CREATE TABLE IF NOT EXISTS payment_links (
  id          UUID PRIMARY KEY,
  address     TEXT NOT NULL,
  amount_btc  NUMERIC(16,8) NOT NULL,
  label       TEXT,
  status      TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'attested', 'underpaid', 'expired')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- Underpayment policy (previously an explicitly undecided product call, per docs/VERIFY.md):
  -- an underpaid or still-pending link expires 24h after creation rather than staying open
  -- forever. No automatic refund — BM3 has no return address to refund to; a human/support flow
  -- handles expired links. This is a default, not a researched product decision — revisit.
  expires_at  TIMESTAMPTZ NOT NULL DEFAULT (now() + interval '24 hours')
);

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
