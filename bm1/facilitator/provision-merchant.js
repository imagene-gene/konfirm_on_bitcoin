// Creates a merchant account and prints its API key ONCE — only the hash is stored, matching
// how Stripe/konfirm-backend issue secret keys. Usage: node provision-merchant.js "<merchant name>"
const crypto = require('crypto');
const { pool } = require('../../lib/db');

const name = process.argv[2];
if (!name) {
  console.error('usage: node provision-merchant.js "<merchant name>"');
  process.exit(1);
}

(async () => {
  const apiKey = `konfirm_live_${crypto.randomBytes(24).toString('hex')}`;
  const apiKeyHash = crypto.createHash('sha256').update(apiKey).digest('hex');

  const { rows } = await pool.query(
    'INSERT INTO merchants (name, api_key_hash) VALUES ($1, $2) RETURNING id, created_at',
    [name, apiKeyHash],
  );

  console.log(JSON.stringify({ merchant_id: rows[0].id, name, api_key: apiKey, created_at: rows[0].created_at }, null, 2));
  console.log('\nStore this api_key now — it is not recoverable, only its hash is stored.');
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
