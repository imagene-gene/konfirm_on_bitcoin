// BM3 payment links — a merchant-facing payment request: a fresh receiving address plus the
// expected amount, recorded in Postgres (was a local JSON file; see db/schema.sql) so the
// reconciler (reconciler/reconcile.js) can independently verify against bitcoind rather than
// trusting whatever the payer later claims to have sent.
// Usage: node create-link.js <amount_btc> [label]
const { execFileSync } = require('child_process');
const crypto = require('crypto');
const { pool } = require('../../lib/db');

const BASE = process.env.BASE || '/Users/mac/konfirm_on_bitcoin/bm1/devnet';

function bcli(...args) {
  const out = execFileSync('bitcoin-cli', [
    '-regtest', `-datadir=${BASE}/bitcoind`, `-conf=${BASE}/bitcoin.conf`,
    '-rpcuser=konfirm', '-rpcpassword=konfirm', '-rpcwallet=merchant-payments', ...args,
  ]);
  return out.toString().trim();
}

const amountBtc = process.argv[2];
const label = process.argv[3] || 'payment-link';
if (!amountBtc) {
  console.error('usage: node create-link.js <amount_btc> [label]');
  process.exit(1);
}

(async () => {
  const address = bcli('getnewaddress', label, 'bech32');
  const id = crypto.randomUUID();

  const { rows } = await pool.query(
    `INSERT INTO payment_links (id, address, amount_btc, label)
     VALUES ($1, $2, $3, $4)
     RETURNING id, address, amount_btc, label, status, created_at, expires_at`,
    [id, address, Number(amountBtc), label],
  );

  console.log(JSON.stringify(rows[0], null, 2));
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
