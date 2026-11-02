// The facilitator — this is "Konfirm" itself. It owns the only Lightning node a merchant ever
// has to know about. A merchant backend integrates via these two HTTP endpoints and never runs
// lightning-cli, never peers a channel, never touches liquidity. That's the whole point: the
// brief's own Jobs principle ("the integration contract stays one API call, exactly like
// Stripe... never exposed to the merchant") was violated by BM1's first cut, where the resource
// server shelled out to its own node. This fixes that.
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const LIGHTNING_DIR = process.env.LIGHTNING_DIR; // the facilitator's own hub node
const macaroonSecret = crypto.randomBytes(32);
const charges = new Map(); // charge_id -> { paymentHash, amountMsat, resourceId, settled }

async function cli(...args) {
  const { stdout } = await execFileAsync('lightning-cli', [`--lightning-dir=${LIGHTNING_DIR}`, '-N', 'none', ...args]);
  return JSON.parse(stdout);
}

function makeMacaroon(chargeId) {
  const sig = crypto.createHmac('sha256', macaroonSecret).update(chargeId).digest('hex');
  return `${chargeId}.${sig}`;
}

function verifyMacaroon(token) {
  const [chargeId, sig] = (token || '').split('.');
  if (!chargeId || !sig) return null;
  const expected = crypto.createHmac('sha256', macaroonSecret).update(chargeId).digest('hex');
  if (expected !== sig) return null;
  return charges.get(chargeId) ? chargeId : null;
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
    // POST /v1/charges — a merchant backend calls this; it never sees a Lightning node.
    if (req.method === 'POST' && req.url === '/v1/charges') {
      const { amount_sats, resource_id } = await readBody(req);
      if (!amount_sats || !resource_id) return json(res, 400, { error: 'amount_sats and resource_id required' });

      const chargeId = crypto.randomUUID();
      const inv = await cli('invoice', `${amount_sats * 1000}msat`, `charge-${chargeId}`, `konfirm charge for ${resource_id}`);
      charges.set(chargeId, { paymentHash: inv.payment_hash, amountMsat: amount_sats * 1000, resourceId: resource_id, settled: false });

      return json(res, 200, {
        charge_id: chargeId,
        macaroon: makeMacaroon(chargeId),
        invoice: inv.bolt11,
        payment_hash: inv.payment_hash,
      });
    }

    // GET /v1/charges/:id?macaroon=... — a merchant backend polls this to find out if it got
    // paid. The macaroon is verified server-side (HMAC, secret never leaves the facilitator) so
    // a merchant can't be tricked into trusting a chargeId it didn't actually get a real
    // macaroon for. The facilitator independently checks its own node's invoice status too; it
    // never trusts a client's say-so on either axis.
    const url = new URL(req.url, 'http://localhost');
    const match = url.pathname.match(/^\/v1\/charges\/([a-f0-9-]+)$/);
    if (req.method === 'GET' && match) {
      const chargeId = match[1];
      const macaroon = url.searchParams.get('macaroon');
      if (verifyMacaroon(macaroon) !== chargeId) return json(res, 401, { error: 'invalid macaroon' });

      const charge = charges.get(chargeId);
      if (!charge) return json(res, 404, { error: 'unknown charge' });

      if (!charge.settled) {
        const all = await cli('listinvoices');
        const inv = all.invoices.find((i) => i.payment_hash === charge.paymentHash);
        if (inv && inv.status === 'paid') charge.settled = true;
      }

      return json(res, 200, { charge_id: chargeId, resource_id: charge.resourceId, settled: charge.settled });
    }

    json(res, 404, { error: 'not found' });
  } catch (e) {
    json(res, 500, { error: String(e) });
  }
});

const PORT = process.env.PORT || 4030;
server.listen(PORT, () => console.log(`Konfirm facilitator on :${PORT}, hub node dir ${LIGHTNING_DIR}`));
