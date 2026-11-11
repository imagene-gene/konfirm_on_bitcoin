const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL || 'postgresql:///konfirm_btc_dev' });

module.exports = { pool };
