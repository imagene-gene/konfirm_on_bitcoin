// A merchant's own API server — the thing being sold, e.g. "an AI agent's paid tool call."
// Deliberately contains ZERO Lightning code: no lightning-cli, no node, no channel, no
// liquidity concern. It only ever talks to Konfirm's facilitator over plain HTTP. This is the
// proof that the architecture actually satisfies the brief's own Jobs principle — a real
// merchant integrating Konfirm would write exactly this file and nothing else.
const http = require('http');

const FACILITATOR_URL = process.env.FACILITATOR_URL || 'http://127.0.0.1:4030';
const MERCHANT_API_KEY = process.env.MERCHANT_API_KEY; // issued once by facilitator/provision-merchant.js
const PRICE_SATS = 1;
const RESOURCE_ID = 'the-answer';

if (!MERCHANT_API_KEY) {
  console.error('MERCHANT_API_KEY is required — provision one with bm1/facilitator/provision-merchant.js');
  process.exit(1);
}

function post(url, body) {
  return new Promise((resolve, reject) => {
    const data = JSON.stringify(body);
    const req = http.request(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Authorization': `Bearer ${MERCHANT_API_KEY}` } }, (res) => {
      let out = '';
      res.on('data', (d) => (out += d));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
    });
    req.on('error', reject);
    req.end(data);
  });
}

function get(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let out = '';
      res.on('data', (d) => (out += d));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(out) }));
    }).on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  if (req.url !== '/paid-resource') return res.writeHead(404).end();
  try {
    const auth = req.headers['authorization'];

    if (!auth || !auth.startsWith('L402 ')) {
      // Ask Konfirm for a charge — this is the merchant's entire integration surface.
      const { body: charge } = await post(`${FACILITATOR_URL}/v1/charges`, { amount_sats: PRICE_SATS, resource_id: RESOURCE_ID });
      res.writeHead(402, {
        'Content-Type': 'application/json',
        'WWW-Authenticate': `L402 macaroon="${charge.macaroon}", invoice="${charge.invoice}"`,
      });
      return res.end(JSON.stringify(charge));
    }

    const [macaroon] = auth.slice('L402 '.length).split(':');
    const [chargeId] = macaroon.split('.');
    const { status: httpStatus, body: status } = await get(`${FACILITATOR_URL}/v1/charges/${chargeId}?macaroon=${encodeURIComponent(macaroon)}`);

    if (httpStatus === 401) return res.writeHead(401).end('invalid macaroon');
    if (!status.settled) return res.writeHead(402).end('charge not settled yet');

    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, resource: 'the answer is 42', paid_sat: PRICE_SATS }));
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});

const PORT = process.env.PORT || 4031;
server.listen(PORT, () => console.log(`merchant backend on :${PORT} — zero Lightning code, talks only to ${FACILITATOR_URL}`));
