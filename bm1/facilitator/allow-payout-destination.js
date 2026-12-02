// Operator-only: allow a merchant's payouts to go to one Lightning node (its wallet's node id).
// Deliberately NOT an API endpoint — if the API key could edit this list, a stolen key could add
// the thief's node and drain the balance.
// shortcut: custodial wallets put many users behind one node, so allowlisting one lets any user
// of that provider receive the payout; move to registered BOLT12 offers before onboarding them.
// Usage: node allow-payout-destination.js <merchant_id> <payee_node_id>
const { pool } = require('../../lib/db');

const [merchantId, payee] = process.argv.slice(2);
if (!merchantId || !/^0[23][0-9a-f]{64}$/.test(payee || '')) {
  console.error('usage: node allow-payout-destination.js <merchant_id> <66-hex-char payee node id>');
  process.exit(1);
}

(async () => {
  const { rowCount } = await pool.query('SELECT 1 FROM merchants WHERE id = $1', [merchantId]);
  if (!rowCount) throw new Error(`no merchant ${merchantId}`);
  await pool.query(
    'INSERT INTO payout_destinations (merchant_id, payee_node_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
    [merchantId, payee],
  );
  console.log(`merchant ${merchantId} may now be paid out to ${payee}`);
  await pool.end();
})().catch(async (e) => {
  console.error(e.message || e);
  await pool.end();
  process.exit(1);
});
