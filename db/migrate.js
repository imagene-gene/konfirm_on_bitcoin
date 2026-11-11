// Applies db/schema.sql. Idempotent (IF NOT EXISTS everywhere) — safe to rerun.
const fs = require('fs');
const path = require('path');
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgresql:///konfirm_btc_dev' });

(async () => {
  await pool.query('CREATE EXTENSION IF NOT EXISTS pgcrypto'); // gen_random_uuid()
  const sql = fs.readFileSync(path.join(__dirname, 'schema.sql'), 'utf8');
  await pool.query(sql);
  console.log('migration applied');
  await pool.end();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
