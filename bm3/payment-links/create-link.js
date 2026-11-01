// BM3 payment links — a merchant-facing payment request: a fresh receiving address plus the
// expected amount, recorded so the reconciler (reconciler/reconcile.js) can independently verify
// against bitcoind rather than trusting whatever the payer later claims to have sent.
// Usage: node create-link.js <amount_btc> [label]
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const BASE = process.env.BASE || '/Users/mac/konfirm_on_bitcoin/bm1/devnet';
const STATE_FILE = path.join(__dirname, '..', '.state', 'links.json');

function bcli(...args) {
  const out = execFileSync('bitcoin-cli', [
    '-regtest', `-datadir=${BASE}/bitcoind`, `-conf=${BASE}/bitcoin.conf`,
    '-rpcuser=konfirm', '-rpcpassword=konfirm', '-rpcwallet=merchant-payments', ...args,
  ]);
  return out.toString().trim();
}

function loadState() {
  if (!fs.existsSync(STATE_FILE)) return { links: [] };
  return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
}

const amountBtc = process.argv[2];
const label = process.argv[3] || 'payment-link';
if (!amountBtc) {
  console.error('usage: node create-link.js <amount_btc> [label]');
  process.exit(1);
}

const address = bcli('getnewaddress', label, 'bech32');
const link = {
  id: crypto.randomUUID(),
  address,
  amount_btc: Number(amountBtc),
  label,
  created_at: new Date().toISOString(),
  status: 'pending',
};

const state = loadState();
state.links.push(link);
saveState(state);

console.log(JSON.stringify(link, null, 2));
