// BM1 resource server — gates one API response behind an L402 challenge, settled over a real
// Lightning channel. No mocks: invoices and payment status come from lightningd
// (resource-server-node) via `lightning-cli` itself — reusing CLN's own tooling instead of
// hand-rolling its RPC wire format (Wozniak rule: fewer custom lines is a security property).
const http = require('http');
const crypto = require('crypto');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const LIGHTNING_DIR = process.env.LIGHTNING_DIR; // node-a's --lightning-dir
const PRICE_SAT = 1; // Einstein's question: one sat is enough to answer it
const macaroonSecret = crypto.randomBytes(32);
const issued = new Map(); // macaroonId -> { paymentHash, settled }

async function cli(...args) {
  const { stdout } = await execFileAsync('lightning-cli', [`--lightning-dir=${LIGHTNING_DIR}`, ...args]);
  return JSON.parse(stdout);
}

function makeMacaroon(paymentHash) {
  const id = crypto.randomBytes(16).toString('hex');
  const sig = crypto.createHmac('sha256', macaroonSecret).update(id).digest('hex');
  issued.set(id, { paymentHash, settled: false });
  return `${id}.${sig}`;
}

function verifyMacaroon(id, sig) {
  if (!id || !sig) return null;
  const expected = crypto.createHmac('sha256', macaroonSecret).update(id).digest('hex');
  if (expected !== sig) return null;
  return issued.get(id) || null;
}

async function handle402(res) {
  const inv = await cli('invoice', `${PRICE_SAT * 1000}msat`, `bm1-${crypto.randomUUID()}`, 'konfirm-lightning BM1: one L402-gated API call');
  const macaroon = makeMacaroon(inv.payment_hash);
  res.writeHead(402, {
    'Content-Type': 'application/json',
    'WWW-Authenticate': `L402 macaroon="${macaroon}", invoice="${inv.bolt11}"`,
  });
  res.end(JSON.stringify({ macaroon, invoice: inv.bolt11, payment_hash: inv.payment_hash }));
}

async function handleResource(res, token) {
  const [macaroon, preimage] = token.split(':');
  const [id, sig] = (macaroon || '').split('.');
  const entry = verifyMacaroon(id, sig);
  if (!entry) return res.writeHead(401).end('bad macaroon');

  if (!entry.settled) {
    const all = await cli('listinvoices');
    const inv = all.invoices.find((i) => i.payment_hash === entry.paymentHash);
    if (!inv || inv.status !== 'paid') return res.writeHead(402).end('invoice not settled yet');
    const preimageHash = crypto.createHash('sha256').update(Buffer.from(preimage, 'hex')).digest('hex');
    if (preimageHash !== entry.paymentHash) return res.writeHead(401).end('preimage does not match payment_hash');
    entry.settled = true;
  }

  res.writeHead(200, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: true, resource: 'the answer is 42', paid_sat: PRICE_SAT }));
}

const server = http.createServer(async (req, res) => {
  if (req.url !== '/paid-resource') return res.writeHead(404).end();
  try {
    const auth = req.headers['authorization'];
    if (!auth || !auth.startsWith('L402 ')) return await handle402(res);
    return await handleResource(res, auth.slice('L402 '.length));
  } catch (e) {
    res.writeHead(500).end(String(e));
  }
});

const PORT = process.env.PORT || 4021;
server.listen(PORT, () => console.log(`BM1 resource server on :${PORT}, LN dir ${LIGHTNING_DIR}`));
