// The facilitator — this is "Konfirm" itself. It owns the only Lightning node a merchant ever
// has to know about. A merchant backend integrates via these two HTTP endpoints and never runs
// lightning-cli, never peers a channel, never touches liquidity.
//
// v2 (launch-readiness pass): charge state and the macaroon secret are now Postgres-backed
// (db/schema.sql) instead of in-memory — a restart no longer silently loses in-flight charges
// or invalidates every macaroon issued before it. POST /v1/charges now requires a per-merchant
// API key (provision-merchant.js), so a second real merchant can actually be onboarded instead
// of sharing one implicit identity.
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);
const { pool } = require('../../lib/db');

const LIGHTNING_DIR = process.env.LIGHTNING_DIR; // the facilitator's own hub node

async function cli(...args) {
  const { stdout } = await execFileAsync('lightning-cli', [`--lightning-dir=${LIGHTNING_DIR}`, '-N', 'none', ...args]);
  return JSON.parse(stdout);
}

// Named-parameter form (key=value). Payouts use xpay: `pay` is deprecated in CLN v26.06 and
// removed after v27.03, so building payouts on it would break at the next node upgrade.
const cliNamed = (...args) => cli('-k', ...args);

const INVOICE_EXPIRY_SECS = 24 * 60 * 60;
const CURRENCY_BY_NETWORK ={ regtest: 'bcrt', bitcoin: 'bc', testnet: 'tb', signet: 'tbs' };
let hubNodeId;
let hubCurrency;

// A charge is credited to the merchant when the HUB NODE says its invoice is paid — never on
// our row state alone. Late payment wins: an 'expired' row whose invoice got paid still settles.
async function syncChargeWithNode(charge) {
  if (charge.status === 'settled') return charge.status;
  const { invoices } = await cli('listinvoices', `payment_hash=${charge.payment_hash}`);
  const inv = invoices.find((i) => i.payment_hash === charge.payment_hash);
  if (inv && inv.status === 'paid') {
    await pool.query("UPDATE charges SET status = 'settled', settled_at = now() WHERE id = $1", [charge.id]);
    return 'settled';
  }
  if (inv && inv.status === 'expired' && charge.status === 'pending') {
    await pool.query("UPDATE charges SET status = 'expired' WHERE id = $1", [charge.id]);
    return 'expired';
  }
  return charge.status;
}

// Credits charges an agent paid but nobody polled afterwards (the merchant-backend only polls
// when the agent retries) — otherwise a paid charge would never reach the merchant's balance.
// Reads only invoices the hub node changed since the last sync (CLN's updated_index cursor,
// stored in facilitator_config), so the cost tracks new events, not how many unpaid challenges
// have piled up. Per-charge polling took ~9 ms per open charge (1.8 s at 200, ~45 s for the
// dev merchant's 4.8k healthcheck junk). Idempotent: concurrent syncs only re-apply the same
// updates, and the cursor never moves backwards.
// Paged: a full catch-up is ~30 MB of JSON, over execFile's 1 MB stdout cap; 500 invoices ≈ 0.5 MB.
const SYNC_PAGE = 500;
async function syncSettlements() {
  for (;;) {
    const { rows } = await pool.query("SELECT value FROM facilitator_config WHERE key = 'invoices_updated_cursor'");
    const cursor = rows.length ? Number(rows[0].value) : 0;
    const { invoices } = await cliNamed('listinvoices', 'index=updated', `start=${cursor + 1}`, `limit=${SYNC_PAGE}`);
    if (!invoices.length) return;

    const paid = invoices.filter((i) => i.status === 'paid' && i.label.startsWith('charge-')).map((i) => i.payment_hash);
    if (paid.length) {
      await pool.query(
        "UPDATE charges SET status = 'settled', settled_at = now() WHERE payment_hash = ANY($1) AND status <> 'settled'",
        [paid],
      );
    }
    const next = invoices.reduce((m, i) => Math.max(m, i.updated_index || 0), cursor);
    await pool.query(
      `INSERT INTO facilitator_config (key, value) VALUES ('invoices_updated_cursor', $1)
       ON CONFLICT (key) DO UPDATE SET value = GREATEST(facilitator_config.value::bigint, EXCLUDED.value::bigint)::text`,
      [String(next)],
    );
    if (invoices.length < SYNC_PAGE) return;
  }
}

// A pending payout reserves funds until resolved; without this, a merchant who never polls that
// payout would have the reservation stuck forever even after the node failed or completed it.
async function resolvePendingPayouts(merchantId) {
  const { rows } = await pool.query("SELECT * FROM payouts WHERE merchant_id = $1 AND status = 'pending'", [merchantId]);
  for (const p of rows) await resolvePayout(p);
}

async function balanceOf(db, merchantId) {
  const { rows } = await db.query(
    `SELECT
       COALESCE((SELECT sum(amount_msat) FROM charges WHERE merchant_id = $1 AND status = 'settled'), 0)::bigint AS settled,
       COALESCE((SELECT sum(amount_msat + fee_msat) FROM payouts WHERE merchant_id = $1 AND status = 'succeeded'), 0)::bigint AS paid_out,
       COALESCE((SELECT sum(amount_msat + max_fee_msat) FROM payouts WHERE merchant_id = $1 AND status = 'pending'), 0)::bigint AS reserved`,
    [merchantId],
  );
  const settled = Number(rows[0].settled);
  const paidOut = Number(rows[0].paid_out);
  const reserved = Number(rows[0].reserved);
  return { settled_msat: settled, paid_out_msat: paidOut, reserved_msat: reserved, available_msat: settled - paidOut - reserved };
}

// The outcome of a payout is whatever the hub node's own payment ledger (listpays) says — not
// whether our xpay call returned or threw. A thrown error can still mean "in flight".
async function resolvePayout(payout, attemptError) {
  if (payout.status !== 'pending') return payout;
  const { pays } = await cliNamed('listpays', `payment_hash=${payout.payment_hash}`);
  const p = pays.find((x) => x.payment_hash === payout.payment_hash);
  let update = null;
  if (p && p.status === 'complete') {
    const fee = Number(p.amount_sent_msat) - Number(p.amount_msat);
    update = ["UPDATE payouts SET status = 'succeeded', fee_msat = $2, preimage = $3, completed_at = now() WHERE id = $1 AND status = 'pending' RETURNING *",
      [payout.id, fee, p.preimage]];
  } else if (p && p.status === 'failed') {
    update = ["UPDATE payouts SET status = 'failed', failure_reason = $2, completed_at = now() WHERE id = $1 AND status = 'pending' RETURNING *",
      [payout.id, attemptError || 'payment failed']];
  } else if (!p && (attemptError || Date.now() - new Date(payout.created_at).getTime() > 5 * 60 * 1000)) {
    // No ledger entry at all: the node never sent a single HTLC (xpay errored before routing, or
    // the process died between reserving and paying). Nothing left the node, so release it.
    update = ["UPDATE payouts SET status = 'failed', failure_reason = $2, completed_at = now() WHERE id = $1 AND status = 'pending' RETURNING *",
      [payout.id, attemptError || 'never attempted']];
  }
  if (!update) return payout;
  const { rows } = await pool.query(...update);
  const resolved = rows[0] || (await pool.query('SELECT * FROM payouts WHERE id = $1', [payout.id])).rows[0];
  console.log(`payout ${resolved.id} merchant ${resolved.merchant_id} ${resolved.status}${resolved.failure_reason ? ` (${resolved.failure_reason})` : ''}`);
  return resolved;
}

function payoutView(p) {
  return {
    payout_id: p.id,
    status: p.status,
    amount_msat: Number(p.amount_msat),
    fee_msat: p.fee_msat === null ? null : Number(p.fee_msat),
    max_fee_msat: Number(p.max_fee_msat),
    payment_hash: p.payment_hash,
    preimage: p.preimage,
    failure_reason: p.failure_reason,
    created_at: p.created_at,
    completed_at: p.completed_at,
  };
}

let macaroonSecret; // hex string, loaded/created once at boot, persisted so restarts don't invalidate outstanding macaroons

async function loadOrCreateMacaroonSecret() {
  const { rows } = await pool.query("SELECT value FROM facilitator_config WHERE key = 'macaroon_secret'");
  if (rows.length) return rows[0].value;
  const secret = crypto.randomBytes(32).toString('hex');
  await pool.query(
    "INSERT INTO facilitator_config (key, value) VALUES ('macaroon_secret', $1) ON CONFLICT (key) DO NOTHING",
    [secret],
  );
  const after = await pool.query("SELECT value FROM facilitator_config WHERE key = 'macaroon_secret'");
  return after.rows[0].value;
}

function makeMacaroon(chargeId) {
  const sig = crypto.createHmac('sha256', Buffer.from(macaroonSecret, 'hex')).update(chargeId).digest('hex');
  return `${chargeId}.${sig}`;
}

function verifyMacaroon(token) {
  const [chargeId, sig] = (token || '').split('.');
  if (!chargeId || !sig) return null;
  const expected = crypto.createHmac('sha256', Buffer.from(macaroonSecret, 'hex')).update(chargeId).digest('hex');
  const sigBuf = Buffer.from(sig, 'hex');
  const expBuf = Buffer.from(expected, 'hex');
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) return null;
  return chargeId;
}

async function authenticateMerchant(req) {
  const auth = req.headers['authorization'];
  if (!auth || !auth.startsWith('Bearer ')) return null;
  const apiKey = auth.slice('Bearer '.length).trim();
  const apiKeyHash = crypto.createHash('sha256').update(apiKey).digest('hex');
  const { rows } = await pool.query(
    'SELECT id FROM merchants WHERE api_key_hash = $1 AND disabled_at IS NULL',
    [apiKeyHash],
  );
  return rows.length ? rows[0].id : null;
}

// Parsing happens inside the promise so a malformed body rejects here instead of throwing
// inside the stream's 'end' event, where the request handler's try/catch could never see it
// (that path used to take the whole process down — see ops/prove-all.js regression test).
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (d) => {
      body += d;
      if (body.length > 1e6) { // hard cap: never buffer unbounded input
        req.destroy();
        return reject(Object.assign(new Error('request body too large'), { statusCode: 413 }));
      }
    });
    req.on('end', () => {
      try {
        resolve(body ? JSON.parse(body) : {});
      } catch {
        reject(Object.assign(new Error('request body is not valid JSON'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  try {
    // POST /v1/charges — a merchant backend calls this with its own API key. It never sees a
    // Lightning node, and it can only ever create charges attributed to its own merchant_id.
    if (req.method === 'POST' && req.url === '/v1/charges') {
      const merchantId = await authenticateMerchant(req);
      if (!merchantId) return json(res, 401, { error: 'invalid or missing merchant API key' });

      const { amount_sats, resource_id } = await readBody(req);
      if (!amount_sats || !resource_id) return json(res, 400, { error: 'amount_sats and resource_id required' });
      if (!Number.isInteger(amount_sats) || amount_sats <= 0) {
        return json(res, 400, { error: 'amount_sats must be a positive integer number of sats' });
      }
      if (typeof resource_id !== 'string' || resource_id.length > 200) {
        return json(res, 400, { error: 'resource_id must be a string of at most 200 characters' });
      }

      const chargeId = crypto.randomUUID();
      const amountMsat = amount_sats * 1000;
      // Invoice lifetime matches the charge's 24h expiry; CLN's 7-day default left "expired"
      // charges payable for six more days.
      const inv = await cli('invoice', `${amountMsat}msat`, `charge-${chargeId}`, `konfirm charge for ${resource_id}`, String(INVOICE_EXPIRY_SECS));

      await pool.query(
        `INSERT INTO charges (id, merchant_id, resource_id, amount_msat, payment_hash, bolt11)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [chargeId, merchantId, resource_id, amountMsat, inv.payment_hash, inv.bolt11],
      );

      return json(res, 200, {
        charge_id: chargeId,
        macaroon: makeMacaroon(chargeId),
        invoice: inv.bolt11,
        payment_hash: inv.payment_hash,
      });
    }

    // GET /v1/charges/:id?macaroon=... — a merchant backend polls this to find out if it got
    // paid. The macaroon is verified server-side (HMAC, secret never leaves the facilitator, now
    // persisted so this still works across a facilitator restart). Settlement is cross-checked
    // against the hub node's own invoice status, never trusted from the client or from our own
    // cached flag alone.
    const url = new URL(req.url, 'http://localhost');
    const match = url.pathname.match(/^\/v1\/charges\/([a-f0-9-]+)$/);
    if (req.method === 'GET' && match) {
      const chargeId = match[1];
      const macaroon = url.searchParams.get('macaroon');
      if (verifyMacaroon(macaroon) !== chargeId) return json(res, 401, { error: 'invalid macaroon' });

      // Expire stale charges first (24h default, mirroring BM3's link policy in db/schema.sql):
      // BOLT11 invoices expire on their own, but the charge row used to stay 'pending' forever —
      // the 2026-11-10 evidence run left 56 of them. Late payment still wins (handled below),
      // because the node's invoice status is authoritative, not our row state.
      await pool.query(
        "UPDATE charges SET status = 'expired' WHERE status = 'pending' AND created_at < now() - interval '24 hours'",
      );

      const { rows } = await pool.query('SELECT * FROM charges WHERE id = $1', [chargeId]);
      if (!rows.length) return json(res, 404, { error: 'unknown charge' });
      const charge = rows[0];
      charge.status = await syncChargeWithNode(charge);

      return json(res, 200, {
        charge_id: chargeId,
        resource_id: charge.resource_id,
        status: charge.status,
        settled: charge.status === 'settled',
      });
    }

    // POST /v1/charges/:id/redeem { macaroon, preimage } — the merchant backend calls this once
    // per paid request. The preimage must hash to the charge's payment_hash (only the payer gets
    // it), the hub node must say the invoice is paid, and redeemed_at flips exactly once.
    const redeemMatch = url.pathname.match(/^\/v1\/charges\/([a-f0-9-]+)\/redeem$/);
    if (req.method === 'POST' && redeemMatch) {
      const merchantId = await authenticateMerchant(req);
      if (!merchantId) return json(res, 401, { error: 'invalid or missing merchant API key' });
      const chargeId = redeemMatch[1];
      const { macaroon, preimage } = await readBody(req);
      if (verifyMacaroon(macaroon) !== chargeId) return json(res, 401, { error: 'invalid macaroon' });

      const { rows } = await pool.query('SELECT * FROM charges WHERE id = $1 AND merchant_id = $2', [chargeId, merchantId]);
      if (!rows.length) return json(res, 404, { error: 'unknown charge' });
      const charge = rows[0];
      const preimageOk = typeof preimage === 'string' && /^[0-9a-f]{64}$/.test(preimage)
        && crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex') === charge.payment_hash;
      if (!preimageOk) return json(res, 401, { error: 'preimage does not match this charge' });

      charge.status = await syncChargeWithNode(charge);
      if (charge.status !== 'settled') return json(res, 402, { error: 'charge not settled', status: charge.status });

      const r = await pool.query('UPDATE charges SET redeemed_at = now() WHERE id = $1 AND redeemed_at IS NULL RETURNING id', [chargeId]);
      if (!r.rowCount) return json(res, 409, { error: 'charge already redeemed' });
      return json(res, 200, { charge_id: chargeId, resource_id: charge.resource_id, redeemed: true });
    }

    // GET /v1/balance — what the merchant can withdraw right now.
    if (req.method === 'GET' && url.pathname === '/v1/balance') {
      const merchantId = await authenticateMerchant(req);
      if (!merchantId) return json(res, 401, { error: 'invalid or missing merchant API key' });
      await syncSettlements();
      await resolvePendingPayouts(merchantId);
      return json(res, 200, await balanceOf(pool, merchantId));
    }

    // POST /v1/payouts — { bolt11 } from the merchant's own wallet, Idempotency-Key header
    // required. Paid from the hub node, never more than the merchant's settled balance.
    if (req.method === 'POST' && url.pathname === '/v1/payouts') {
      const merchantId = await authenticateMerchant(req);
      if (!merchantId) return json(res, 401, { error: 'invalid or missing merchant API key' });
      const idemKey = req.headers['idempotency-key'];
      if (!idemKey || idemKey.length > 200) return json(res, 400, { error: 'Idempotency-Key header required (max 200 chars)' });
      const { bolt11 } = await readBody(req);
      if (typeof bolt11 !== 'string' || !bolt11) return json(res, 400, { error: 'bolt11 required' });

      // Replay of the same request returns the original payout instead of paying again.
      const prior = await pool.query('SELECT * FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2', [merchantId, idemKey]);
      if (prior.rows.length) {
        if (prior.rows[0].bolt11 !== bolt11) return json(res, 409, { error: 'Idempotency-Key already used with a different invoice' });
        return json(res, 200, payoutView(await resolvePayout(prior.rows[0])));
      }

      let inv;
      try {
        inv = await cli('decode', bolt11);
      } catch {
        return json(res, 400, { error: 'not a decodable invoice' });
      }
      if (inv.type !== 'bolt11 invoice' || !inv.valid) return json(res, 400, { error: 'only valid bolt11 invoices are accepted' });
      if (inv.currency !== hubCurrency) return json(res, 400, { error: `invoice is for network '${inv.currency}', hub is '${hubCurrency}'` });
      if (!inv.amount_msat) return json(res, 400, { error: 'invoice must specify an amount' });
      if (inv.created_at + inv.expiry <= Math.floor(Date.now() / 1000)) return json(res, 400, { error: 'invoice has expired' });
      if (inv.payee === hubNodeId) return json(res, 400, { error: 'invoice is payable to the hub itself' });
      const allowed = await pool.query(
        'SELECT 1 FROM payout_destinations WHERE merchant_id = $1 AND payee_node_id = $2', [merchantId, inv.payee]);
      if (!allowed.rowCount) {
        console.warn(`payout refused: merchant ${merchantId} → unregistered payee ${inv.payee}`);
        return json(res, 403, { error: "invoice payee is not on this merchant's payout allowlist", payee: inv.payee });
      }

      const amountMsat = Number(inv.amount_msat);
      const maxFeeMsat = Math.max(5000, Math.ceil(amountMsat * 0.01)); // xpay's own default rule
      const payoutId = crypto.randomUUID();

      await syncSettlements();
      await resolvePendingPayouts(merchantId);
      const client = await pool.connect();
      let payout;
      try {
        await client.query('BEGIN');
        // Row lock serializes payouts per merchant: two concurrent requests can't both pass the
        // balance check against the same funds.
        await client.query('SELECT id FROM merchants WHERE id = $1 FOR UPDATE', [merchantId]);
        const bal = await balanceOf(client, merchantId);
        if (amountMsat + maxFeeMsat > bal.available_msat) {
          await client.query('ROLLBACK');
          return json(res, 409, { error: 'insufficient balance', needed_msat: amountMsat + maxFeeMsat, available_msat: bal.available_msat });
        }
        const ins = await client.query(
          `INSERT INTO payouts (id, merchant_id, idempotency_key, bolt11, payment_hash, amount_msat, max_fee_msat)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
          [payoutId, merchantId, idemKey, bolt11, inv.payment_hash, amountMsat, maxFeeMsat],
        );
        await client.query('COMMIT');
        payout = ins.rows[0];
      } catch (e) {
        await client.query('ROLLBACK').catch(() => {});
        if (e.code === '23505' && /payment_hash/.test(e.constraint || e.detail || '')) {
          return json(res, 409, { error: 'this invoice has already been submitted for payout' });
        }
        if (e.code === '23505') { // lost a race on the same Idempotency-Key
          const again = await pool.query('SELECT * FROM payouts WHERE merchant_id = $1 AND idempotency_key = $2', [merchantId, idemKey]);
          return json(res, 200, payoutView(await resolvePayout(again.rows[0])));
        }
        throw e;
      } finally {
        client.release();
      }
      console.log(`payout ${payoutId} merchant ${merchantId} reserved ${amountMsat}+${maxFeeMsat} msat`);

      let attemptError = null;
      try {
        await cliNamed('xpay', `invstring=${bolt11}`, `maxfee=${maxFeeMsat}msat`, 'retry_for=30', `label=payout-${payoutId}`);
      } catch (e) {
        attemptError = String(e.stderr || e.stdout || e.message).trim().slice(0, 500);
      }
      // xpay can return before CLN writes the final status to listpays (seen 2026-12-02: xpay had
      // failed, listpays still said pending). Give the ledger a few seconds to catch up.
      let resolved = await resolvePayout(payout, attemptError);
      for (let i = 0; i < 10 && resolved.status === 'pending'; i++) {
        await new Promise((r) => setTimeout(r, 500));
        resolved = await resolvePayout(resolved, attemptError);
      }
      return json(res, 200, payoutView(resolved));
    }

    // GET /v1/payouts/:id — a merchant can only see its own payouts.
    const payoutMatch = url.pathname.match(/^\/v1\/payouts\/([a-f0-9-]+)$/);
    if (req.method === 'GET' && payoutMatch) {
      const merchantId = await authenticateMerchant(req);
      if (!merchantId) return json(res, 401, { error: 'invalid or missing merchant API key' });
      const { rows } = await pool.query('SELECT * FROM payouts WHERE id = $1 AND merchant_id = $2', [payoutMatch[1], merchantId]);
      if (!rows.length) return json(res, 404, { error: 'unknown payout' });
      return json(res, 200, payoutView(await resolvePayout(rows[0])));
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    if (e.statusCode) return json(res, e.statusCode, { error: e.message });
    // Never echo internals (lightning-cli command lines, local paths) to the caller.
    console.error(`${req.method} ${req.url} failed:`, e);
    json(res, 500, { error: 'internal error' });
  }
});

const PORT = process.env.PORT || 4030;
const HOST = process.env.HOST || '127.0.0.1';
Promise.all([loadOrCreateMacaroonSecret(), cli('getinfo')])
  .then(([secret, info]) => {
    macaroonSecret = secret;
    hubNodeId = info.id;
    hubCurrency = CURRENCY_BY_NETWORK[info.network];
    server.listen(PORT, HOST, () => console.log(`Konfirm facilitator on ${HOST}:${PORT}, hub node dir ${LIGHTNING_DIR}, DB-backed`));
    // Catch up on settlements at boot, not on the first merchant request (a cold catch-up of
    // 41k invoices took 113 s).
    syncSettlements().catch((e) => console.error('boot settlement sync failed:', e));
  })
  .catch((e) => {
    console.error('startup failed (DB or hub node unreachable):', e);
    process.exit(1);
  });
