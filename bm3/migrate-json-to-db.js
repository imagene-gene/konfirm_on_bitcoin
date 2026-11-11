// One-time: carries the already-recorded BM3 evidence (bm3/.state/*.json) into Postgres so the
// 2026-11-01 proof run isn't lost when the JSON files are retired. Not part of the ongoing flow.
const fs = require('fs');
const path = require('path');
const { pool } = require('../lib/db');

const links = JSON.parse(fs.readFileSync(path.join(__dirname, '.state', 'links.json'), 'utf8')).links;
const attestations = JSON.parse(fs.readFileSync(path.join(__dirname, '.state', 'attestations.json'), 'utf8')).attestations;

(async () => {
  for (const l of links) {
    await pool.query(
      `INSERT INTO payment_links (id, address, amount_btc, label, status, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [l.id, l.address, l.amount_btc, l.label, l.status, l.created_at],
    );
  }
  for (const a of attestations) {
    await pool.query(
      `INSERT INTO payment_attestations
         (txid, link_id, address, expected_btc, received_btc, matches_expected, confirmations, block_height, attested_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) ON CONFLICT (txid) DO NOTHING`,
      [a.txid, a.link_id, a.address, a.expected_btc, a.received_btc, a.matches_expected, a.confirmations, a.block_height, a.attested_at],
    );
  }
  console.log(`migrated ${links.length} link(s), ${attestations.length} attestation(s)`);
  await pool.end();
})();
