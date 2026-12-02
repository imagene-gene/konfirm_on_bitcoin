// BM3 reconciler — the Bitcoin-native analog of konfirm-backend's Horizon reconciler. A
// confirmed Bitcoin tx already *is* the attestation (no payment contract needed, per the brief);
// this independently verifies every recent link against bitcoind directly — never
// trusts what a payer claims. Dedup is a DB constraint (payment_attestations.txid PRIMARY
// KEY), not an in-process Set — was a local JSON file, see db/schema.sql.
//
// Comparison semantics (2026-11-11 fix, regression-tested in ops/prove-all.js):
// - amounts are compared as integer SATS, not floats — `Math.abs(a-b) < 1e-8` on BTC floats
//   was fragile and labeled overpayments as 'underpaid';
// - the link's status is decided by the AGGREGATE of all confirmed received txs, so a top-up
//   (0.01 + 0.01 against a 0.02 link) correctly attests instead of reading as two mismatches;
// - overpayment gets its own 'overpaid' status — flagged, not silently accepted (no auto-refund
//   exists in this flow, same policy stance as underpaid).
// Usage: node reconcile.js [min_confirmations]
const { execFileSync } = require('child_process');
const { pool } = require('../../lib/db');

const BASE = process.env.BASE || '/Users/mac/konfirm_on_bitcoin/bm1/devnet';
const MIN_CONF = Number(process.argv[2] || 1);

function bcli(...args) {
  const out = execFileSync('bitcoin-cli', [
    '-regtest', `-datadir=${BASE}/bitcoind`, `-conf=${BASE}/bitcoin.conf`,
    '-rpcuser=konfirm', '-rpcpassword=konfirm', '-rpcwallet=merchant-payments', ...args,
  ]);
  return JSON.parse(out.toString());
}

(async () => {
  // Every recent link is rescanned whatever its status, and expiry is decided AFTER looking at the
  // chain. The old order (expire first, then scan only pending/underpaid) never saw money that
  // confirmed just after the 24h window, a top-up after expiry, or a second payment to an
  // already-attested link — the merchant was simply never told.
  // shortcut: one RPC per link created in the last 30 days; fine for hundreds of links, move to
  // listsinceblock-driven scanning before thousands.
  const { rows: links } = await pool.query(
    `SELECT *, expires_at < now() AS past_expiry FROM payment_links WHERE created_at > now() - interval '30 days'`,
  );

  let newAttestations = 0;
  let expiredCount = 0;
  const newRows = [];

  for (const link of links) {
    const received = bcli('listreceivedbyaddress', '0', 'false', 'true', link.address);
    const entry = received.find((r) => r.address === link.address);
    if (!entry || entry.txids.length === 0) {
      // Nothing ever arrived: an open link past its window expires (policy in db/schema.sql).
      if (link.status === 'pending' && link.past_expiry) {
        await pool.query("UPDATE payment_links SET status = 'expired' WHERE id = $1", [link.id]);
        expiredCount += 1;
      }
      continue;
    }

    // Pass 1: collect every confirmed receive for this address, summed in integer sats.
    const confirmed = [];
    let confirmedSats = 0;
    for (const txid of entry.txids) {
      const tx = bcli('gettransaction', txid);
      const confirmations = tx.confirmations || 0;
      if (confirmations < MIN_CONF) continue;

      const detail = tx.details.find((d) => d.address === link.address && d.category === 'receive');
      if (!detail) continue;

      confirmedSats += Math.round(detail.amount * 1e8);
      confirmed.push({ txid, detail, confirmations, blockHeight: tx.blockheight || null });
    }
    if (confirmed.length === 0) continue; // only unconfirmed funds so far: leave it open

    // The aggregate decides the link's status (top-up friendly); each txid still gets its own
    // attestation row as historical evidence, deduped by the PRIMARY KEY. A short payment past
    // the window is 'expired' — but a later top-up flips it to attested on the next run.
    // 'overpaid' never expires: the excess funds need a human, expiry would hide the flag.
    const expectedSats = Math.round(Number(link.amount_btc) * 1e8);
    const matches = confirmedSats === expectedSats;
    let aggregateStatus =
      confirmedSats === expectedSats ? 'attested' : confirmedSats < expectedSats ? 'underpaid' : 'overpaid';
    if (aggregateStatus === 'underpaid' && link.past_expiry) aggregateStatus = 'expired';

    for (const c of confirmed) {
      // txid is the PRIMARY KEY — ON CONFLICT DO NOTHING is the dedup, enforced by Postgres,
      // not by an in-process cache that resets on restart. matches_expected records the
      // AGGREGATE verdict as of this attestation (per-tx amounts stay in received_btc).
      const inserted = await pool.query(
        `INSERT INTO payment_attestations
           (txid, link_id, address, expected_btc, received_btc, matches_expected, confirmations, block_height)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (txid) DO NOTHING
         RETURNING *`,
        [c.txid, link.id, link.address, link.amount_btc, c.detail.amount, matches, c.confirmations, c.blockHeight],
      );
      if (inserted.rowCount === 0) continue; // already attested

      newAttestations += 1;
      newRows.push(inserted.rows[0]);
    }

    if (aggregateStatus !== link.status) {
      await pool.query('UPDATE payment_links SET status = $1 WHERE id = $2', [aggregateStatus, link.id]);
      if (aggregateStatus === 'expired') expiredCount += 1;
    }
  }

  if (expiredCount) console.log(`expired ${expiredCount} stale link(s)`);
  console.log(`reconciled: ${newAttestations} new attestation(s)`);
  console.log(JSON.stringify(newRows, null, 2));
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
