// Minimum-viable ops safety net (launch-readiness gap #5): until this, nobody would know the
// hub node, a channel, or the facilitator was down until a merchant complained. Checks every
// component independently — bitcoind, each CLN node + its channel states, the facilitator HTTP
// endpoint, the merchant-backend HTTP endpoint, and the Postgres connection — and reports a
// single ok/degraded verdict with the specific failing checks, never a blanket "it's fine."
// Usage: node ops/healthcheck.js   (exit 0 = all ok, exit 1 = at least one check failed)
const { execFile } = require('child_process');
const { promisify } = require('util');
const http = require('http');
const execFileAsync = promisify(execFile);
const { pool } = require('../lib/db');

const BASE = process.env.BASE || '/Users/mac/konfirm_on_bitcoin/bm1/devnet';
const NODES = {
  hub: `${BASE}/node-a`,
  relay: `${BASE}/node-relay`,
  agent: `${BASE}/node-b`,
};
// A response is only healthy if it says what a live, correctly-authenticating service would say:
// the facilitator probe (a GET with no macaroon) must answer 401, the merchant-backend (a GET
// with no L402 header) must answer 402. Any status — or a 500 — used to count as "up".
const HTTP_ENDPOINTS = {
  facilitator: {
    url: process.env.FACILITATOR_URL || 'http://127.0.0.1:4030/v1/charges/00000000-0000-0000-0000-000000000000',
    expect: [401],
  },
  // A forged L402 credential, not a bare GET: a bare GET makes the merchant create a real charge
  // and hub invoice on every probe (53k junk invoices by 2026-12-01). This still exercises
  // merchant-backend → facilitator end to end, and must come back 401.
  'merchant-backend': {
    url: process.env.MERCHANT_URL || 'http://127.0.0.1:4031/paid-resource',
    headers: { Authorization: 'L402 00000000-0000-0000-0000-000000000000.00:00' },
    expect: [401],
  },
};

async function cli(dir, ...args) {
  const { stdout } = await execFileAsync('lightning-cli', [`--lightning-dir=${dir}`, '-N', 'none', ...args]);
  return JSON.parse(stdout);
}

function httpGet(url, expect = [], headers = {}) {
  return new Promise((resolve) => {
    const req = http.get(url, { timeout: 3000, headers }, (res) => {
      res.resume();
      const status = res.statusCode;
      resolve({ ok: expect.length === 0 ? true : expect.includes(status), status });
    });
    req.on('error', (e) => resolve({ ok: false, error: String(e.message) }));
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'timeout' }); });
  });
}

async function checkBitcoind() {
  try {
    const { stdout } = await execFileAsync('bitcoin-cli', [
      '-regtest', `-datadir=${BASE}/bitcoind`, `-conf=${BASE}/bitcoin.conf`,
      '-rpcuser=konfirm', '-rpcpassword=konfirm', 'getblockchaininfo',
    ]);
    const info = JSON.parse(stdout);
    return { ok: true, blocks: info.blocks };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function checkNode(name, dir) {
  try {
    const info = await cli(dir, 'getinfo');
    const peerChannels = await cli(dir, 'listpeerchannels');
    const abnormal = peerChannels.channels
      .filter((c) => !['CHANNELD_NORMAL', 'ONCHAIN'].includes(c.state))
      .map((c) => ({ peer: c.peer_id.slice(0, 12), state: c.state }));
    return {
      ok: abnormal.length === 0,
      node_id: info.id.slice(0, 12),
      blockheight: info.blockheight,
      channels: peerChannels.channels.length,
      abnormal_channels: abnormal,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

// The hub can be "up" with every channel normal and still be useless: with no outbound
// liquidity every merchant payout fails at routing; with no inbound, no agent can pay a charge.
// That was the real state on 2026-11-30 (hub spendable 0) and the old checks reported green.
const HUB_MIN_OUTBOUND_MSAT = Number(process.env.HUB_MIN_OUTBOUND_MSAT || 100000);
const HUB_MIN_INBOUND_MSAT = Number(process.env.HUB_MIN_INBOUND_MSAT || 100000);
async function checkHubLiquidity() {
  try {
    const { channels } = await cli(NODES.hub, 'listpeerchannels');
    const normal = channels.filter((c) => c.state === 'CHANNELD_NORMAL');
    const outbound = normal.reduce((s, c) => s + Number(c.spendable_msat), 0);
    const inbound = normal.reduce((s, c) => s + Number(c.receivable_msat), 0);
    return {
      ok: outbound >= HUB_MIN_OUTBOUND_MSAT && inbound >= HUB_MIN_INBOUND_MSAT,
      outbound_msat: outbound,
      inbound_msat: inbound,
      min_outbound_msat: HUB_MIN_OUTBOUND_MSAT,
      min_inbound_msat: HUB_MIN_INBOUND_MSAT,
    };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

async function checkDb() {
  try {
    await pool.query('SELECT 1');
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String(e.message || e) };
  }
}

(async () => {
  const results = { bitcoind: await checkBitcoind(), db: await checkDb() };
  for (const [name, dir] of Object.entries(NODES)) results[`node:${name}`] = await checkNode(name, dir);
  results['hub:liquidity'] = await checkHubLiquidity();
  for (const [name, { url, expect, headers }] of Object.entries(HTTP_ENDPOINTS)) results[`http:${name}`] = await httpGet(url, expect, headers);

  const failing = Object.entries(results).filter(([, r]) => !r.ok).map(([k]) => k);
  const report = { timestamp: new Date().toISOString(), status: failing.length ? 'degraded' : 'ok', failing, results };
  console.log(JSON.stringify(report, null, 2));
  await pool.end();
  process.exit(failing.length ? 1 : 0);
})();
