// BM1 agent client — the AI-agent side of Einstein's question. Hits the resource server,
// parses the L402 challenge, pays the BOLT11 invoice over a real channel via agent-node, then
// retries with the macaroon+preimage. No mocks: `pay` is a real lightningd RPC call that only
// returns a preimage once the HTLC is actually fulfilled.
const http = require('http');
const { execFile } = require('child_process');
const { promisify } = require('util');
const execFileAsync = promisify(execFile);

const LIGHTNING_DIR = process.env.LIGHTNING_DIR; // node-b's --lightning-dir
const RESOURCE_URL = process.env.RESOURCE_URL || 'http://127.0.0.1:4021/paid-resource';

async function cli(...args) {
  const { stdout } = await execFileAsync('lightning-cli', [`--lightning-dir=${LIGHTNING_DIR}`, '-N', 'none', ...args]);
  return JSON.parse(stdout);
}

function get(url, headers = {}) {
  return new Promise((resolve, reject) => {
    http.get(url, { headers }, (res) => {
      let body = '';
      res.on('data', (d) => (body += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    }).on('error', reject);
  });
}

function parseChallenge(wwwAuth) {
  const macaroon = /macaroon="([^"]+)"/.exec(wwwAuth)[1];
  const invoice = /invoice="([^"]+)"/.exec(wwwAuth)[1];
  return { macaroon, invoice };
}

(async () => {
  console.log('[agent] requesting resource without payment...');
  const first = await get(RESOURCE_URL);
  console.log(`[agent] got ${first.status}, challenge: ${first.headers['www-authenticate']}`);
  if (first.status !== 402) throw new Error('expected 402 challenge');

  const { macaroon, invoice } = parseChallenge(first.headers['www-authenticate']);

  console.log('[agent] paying invoice over the real Lightning channel...');
  const payResult = await cli('-k', 'xpay', `invstring=${invoice}`); // xpay: `pay` is removed after CLN v27.03
  console.log(`[agent] payment settled, preimage=${payResult.payment_preimage}`);

  console.log('[agent] retrying with L402 credential...');
  const second = await get(RESOURCE_URL, { Authorization: `L402 ${macaroon}:${payResult.payment_preimage}` });
  console.log(`[agent] got ${second.status}: ${second.body}`);
  if (second.status !== 200) throw new Error('BM1 FAILED: resource not served after real payment');
  console.log('[agent] BM1 PASSED: one AI agent paid one resource server one sat over Lightning via L402, end to end.');
})().catch((e) => {
  console.error('[agent] BM1 FAILED:', e);
  process.exit(1);
});
