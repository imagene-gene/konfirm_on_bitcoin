// BM3 reconciler — the Bitcoin-native analog of konfirm-backend's Horizon reconciler. A
// confirmed Bitcoin tx already *is* the attestation (no payment contract needed, per the brief);
// this independently verifies each pending/underpaid link against bitcoind directly — never
// trusts what a payer claims. Dedup is now a DB constraint (payment_attestations.txid PRIMARY
// KEY), not an in-process Set — was a local JSON file, see db/schema.sql.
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
  // Expire anything past its window first (underpayment policy default — see schema.sql comment):
  // no silent refund (no return address exists in this flow), just stop treating it as open.
  const expired = await pool.query(
    `UPDATE payment_links SET status = 'expired'
     WHERE status IN ('pending', 'underpaid') AND expires_at < now()
     RETURNING id`,
  );
  if (expired.rowCount) console.log(`expired ${expired.rowCount} stale link(s)`);

  const { rows: links } = await pool.query(
    `SELECT * FROM payment_links WHERE status IN ('pending', 'underpaid')`,
  );

  let newAttestations = 0;
  const newRows = [];

  for (const link of links) {
    const received = bcli('listreceivedbyaddress', '0', 'false', 'true', link.address);
    const entry = received.find((r) => r.address === link.address);
    if (!entry || entry.txids.length === 0) continue;

    for (const txid of entry.txids) {
      const tx = bcli('gettransaction', txid);
      const confirmations = tx.confirmations || 0;
      if (confirmations < MIN_CONF) continue;

      const detail = tx.details.find((d) => d.address === link.address && d.category === 'receive');
      if (!detail) continue;

      const receivedBtc = detail.amount;
      const matches = Math.abs(receivedBtc - Number(link.amount_btc)) < 1e-8;

      // txid is the PRIMARY KEY — ON CONFLICT DO NOTHING is the dedup, enforced by Postgres,
      // not by an in-process cache that resets on restart.
      const inserted = await pool.query(
        `INSERT INTO payment_attestations
           (txid, link_id, address, expected_btc, received_btc, matches_expected, confirmations, block_height)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (txid) DO NOTHING
         RETURNING *`,
        [txid, link.id, link.address, link.amount_btc, receivedBtc, matches, confirmations, tx.blockheight || null],
      );
      if (inserted.rowCount === 0) continue; // already attested

      newAttestations += 1;
      newRows.push(inserted.rows[0]);

      await pool.query('UPDATE payment_links SET status = $1 WHERE id = $2', [matches ? 'attested' : 'underpaid', link.id]);
    }
  }

  console.log(`reconciled: ${newAttestations} new attestation(s)`);
  console.log(JSON.stringify(newRows, null, 2));
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
