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

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (d) => (body += d));
    req.on('end', () => resolve(body ? JSON.parse(body) : {}));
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

      const chargeId = crypto.randomUUID();
      const amountMsat = amount_sats * 1000;
      const inv = await cli('invoice', `${amountMsat}msat`, `charge-${chargeId}`, `konfirm charge for ${resource_id}`);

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

      const { rows } = await pool.query('SELECT * FROM charges WHERE id = $1', [chargeId]);
      if (!rows.length) return json(res, 404, { error: 'unknown charge' });
      const charge = rows[0];

      if (charge.status !== 'settled') {
        const all = await cli('listinvoices');
        const inv = all.invoices.find((i) => i.payment_hash === charge.payment_hash);
        if (inv && inv.status === 'paid') {
          await pool.query("UPDATE charges SET status = 'settled', settled_at = now() WHERE id = $1", [chargeId]);
          charge.status = 'settled';
        }
      }

      return json(res, 200, { charge_id: chargeId, resource_id: charge.resource_id, settled: charge.status === 'settled' });
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e) });
  }
});

const PORT = process.env.PORT || 4030;
loadOrCreateMacaroonSecret()
  .then((secret) => {
    macaroonSecret = secret;
    server.listen(PORT, () => console.log(`Konfirm facilitator on :${PORT}, hub node dir ${LIGHTNING_DIR}, DB-backed`));
  })
  .catch((e) => {
    console.error('failed to load macaroon secret from DB', e);
    process.exit(1);
  });
