// ops/prove-all.js — the automated version of docs/VERIFY.md's manual evidence runs.
//
// Every proof in this repo was verified by hand (correctly, with independent cross-checks) —
// but hand-run evidence doesn't re-run itself. This harness codifies the same discipline as
// code so every future change re-proves the core invariants: happy paths AND the trap cases
// (the fail-safe BM2 under-signing, the facilitator kill -9, the malformed-body 400, the
// underpayment/overpayment/expiry flags). It asserts against independent sources — the nodes'
// own RPC state and the database — never just an exit code.
//
// Requires the supervised stack (ops/install-services.sh): the kill -9 restart test relies on
// launchd KeepAlive to bring the facilitator back.
//
// Usage: node ops/prove-all.js    (exit 0 = all proofs pass, exit 1 = at least one failed)
const { execFile, spawn } = require('child_process');
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const { pool } = require('../lib/db');

const REPO = path.resolve(__dirname, '..');
const BASE = process.env.BASE || `${REPO}/bm1/devnet`;
const FACILITATOR = process.env.FACILITATOR_URL || 'http://127.0.0.1:4030';
const MERCHANT_URL = process.env.MERCHANT_URL || 'http://127.0.0.1:4031';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};

// Run a command; NEVER throws — expected failures (BM2's under-signed trap, 401s) must be
// observable, not fatal. Trap, don't fake: a command that should fail and didn't is a FAIL.
function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: 120000, ...opts }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, ok: !error, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function btc(wallet, ...args) {
  const pre = ['-regtest', `-datadir=${BASE}/bitcoind`, `-conf=${BASE}/bitcoin.conf`, '-rpcuser=konfirm', '-rpcpassword=konfirm'];
  if (wallet) pre.push(`-rpcwallet=${wallet}`);
  return run('bitcoin-cli', [...pre, ...args]);
}

function lcli(dir, ...args) {
  return run('lightning-cli', [`--lightning-dir=${BASE}/${dir}`, '-N', 'none', ...args]);
}

function request(method, url, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(url, { method, headers }, (res) => {
      let out = '';
      res.on('data', (d) => (out += d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: out }));
    });
    req.on('error', reject);
    if (body !== undefined) req.end(body);
    else req.end();
  });
}
const post = (url, body, headers) => request('POST', url, body, headers);
const get = (url, headers) => request('GET', url, undefined, headers);

async function nodeScript(script, args = [], env = {}, timeout = 120000) {
  return run('node', [path.join(REPO, script), ...args], { env: { ...process.env, ...env }, timeout });
}

// ---- test registry ----
const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`  PASS  ${name}`);
  } catch (e) {
    results.push({ name, ok: false, error: String(e.message || e) });
    console.log(`  FAIL  ${name} — ${e.message || e}`);
  }
}
const done = (msg) => console.log(`        ${msg}`);

(async () => {
  console.log('konfirm-on-bitcoin regression harness — ' + new Date().toISOString());
  console.log(`  stack: ${BASE}\n`);

  // ---- prerequisites: wallets loaded (bitcoind does not auto-load them after a restart) ----
  for (const w of ['miner', 'merchant-payments', 'treasury', 'signer1', 'signer2', 'signer3']) {
    const r = await btc(null, 'loadwallet', w);
    if (!r.ok && !/already loaded/i.test(r.stderr)) throw new Error(`cannot load wallet ${w}: ${r.stderr}`);
  }

  // ---- prerequisites: wait for the stack to be fully synced before paying anything ----
  // CLN defers HTLC commits until its bitcoind backend is synced ("Deferring incoming commit
  // until we sync" in the node logs) — payments silently hang before that. This bit the first
  // harness run (2026-11-11): a payment issued during post-restart stabilization sat 'pending'
  // until the nodes finished syncing, long after the harness had timed out. Gate on it.
  async function stackReady() {
    const chain = await btc(null, 'getblockchaininfo');
    if (!chain.ok) return false;
    const blocks = JSON.parse(chain.stdout).blocks;
    for (const dir of ['node-a', 'node-relay', 'node-b']) {
      const info = await lcli(dir, 'getinfo');
      if (!info.ok) return false;
      const d = JSON.parse(info.stdout);
      if (d.blockheight !== blocks || d.warning_bitcoind_sync || d.warning_lightningd_sync) return false;
      const ch = await lcli(dir, 'listpeerchannels');
      if (!ch.ok) return false;
      const channels = JSON.parse(ch.stdout).channels;
      if (!channels.every((c) => ['CHANNELD_NORMAL', 'ONCHAIN'].includes(c.state))) return false;
    }
    return true;
  }
  process.stdout.write('  waiting for stack readiness (nodes synced, channels normal) ... ');
  let ready = false;
  for (let i = 0; i < 90; i++) {
    if (await stackReady()) { ready = true; break; }
    await sleep(2000);
  }
  if (!ready) throw new Error('stack not ready after 180s — check ops/.logs/launchd-*.err.log');
  console.log('ready\n');

  // ---- section 1: facilitator hardening ----
  console.log('[facilitator]');
  const prov = await nodeScript('bm1/facilitator/provision-merchant.js', [`prove-all ${new Date().toISOString()}`]);
  assert(prov.ok, `provision-merchant.js failed: ${prov.stderr}`);
  const merchant = JSON.parse(prov.stdout.slice(0, prov.stdout.indexOf('\n}') + 2));
  const authHeaders = { Authorization: `Bearer ${merchant.api_key}`, 'Content-Type': 'application/json' };

  await test('401 without an API key', async () => {
    const r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1, resource_id: 'x' }));
    assert(r.status === 401, `expected 401, got ${r.status}: ${r.body}`);
  });
  await test('401 with a garbage API key', async () => {
    const r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1, resource_id: 'x' }),
      { Authorization: 'Bearer konfirm_live_deadbeef', 'Content-Type': 'application/json' });
    assert(r.status === 401, `expected 401, got ${r.status}: ${r.body}`);
  });
  await test('400 on malformed JSON body (regression: used to crash the process)', async () => {
    const r = await post(`${FACILITATOR}/v1/charges`, '{not json', authHeaders);
    assert(r.status === 400, `expected 400, got ${r.status}: ${r.body}`);
    // and the process must still be alive to prove it didn't crash:
    const alive = await get(`${FACILITATOR}/v1/charges/00000000-0000-0000-0000-000000000000`);
    assert(alive.status === 401, `facilitator unresponsive after malformed body: ${alive.status}`);
  });
  await test('400 on missing fields and on non-integer amounts', async () => {
    let r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1 }), authHeaders);
    assert(r.status === 400, `missing resource_id: expected 400, got ${r.status}`);
    r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1.5, resource_id: 'x' }), authHeaders);
    assert(r.status === 400, `fractional sats: expected 400, got ${r.status}`);
    r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: -1, resource_id: 'x' }), authHeaders);
    assert(r.status === 400, `negative sats: expected 400, got ${r.status}`);
  });

  await test('400 on non-string resource_id; 500s hide internals (regression)', async () => {
    let r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1, resource_id: { a: 1 } }), authHeaders);
    assert(r.status === 400, `object resource_id: expected 400, got ${r.status}`);
    // More sats than exist: the hub node refuses the invoice → a genuine 500 path.
    r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 2 ** 60, resource_id: 'x' }), authHeaders);
    assert(r.status === 500 && !/lightning-cli|\/Users\//.test(r.body), `500 leaked internals: ${r.status} ${r.body}`);
  });

  const charge = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1, resource_id: 'prove-all' }), authHeaders);
  assert(charge.status === 200, `charge creation failed: ${charge.status} ${charge.body}`);
  const { charge_id, macaroon, invoice, payment_hash } = JSON.parse(charge.body);

  await test('charge created with real BOLT11 invoice + macaroon', async () => {
    assert(charge_id && macaroon && invoice.startsWith('lnbcrt') && payment_hash, 'shape mismatch');
    done(`charge ${charge_id}, invoice ${invoice.slice(0, 24)}...`);
  });
  await test('401 on missing / forged macaroon, 200 on the real one', async () => {
    let r = await get(`${FACILITATOR}/v1/charges/${charge_id}`);
    assert(r.status === 401, `no macaroon: expected 401, got ${r.status}`);
    r = await get(`${FACILITATOR}/v1/charges/${charge_id}?macaroon=${charge_id}.deadbeef`);
    assert(r.status === 401, `forged macaroon: expected 401, got ${r.status}`);
    r = await get(`${FACILITATOR}/v1/charges/${charge_id}?macaroon=${encodeURIComponent(macaroon)}`);
    assert(r.status === 200 && JSON.parse(r.body).status === 'pending', `real macaroon: expected 200/pending, got ${r.status} ${r.body}`);
  });

  // ---- section 2: BM1 end to end, the official path (agent-client) ----
  console.log('[bm1]');
  await test('BM1 e2e: agent pays merchant 1 sat over the agent↔relay↔hub route', async () => {
    const r = await nodeScript('bm1/agent-client/client.js', [], {
      LIGHTNING_DIR: `${BASE}/node-b`,
      RESOURCE_URL: `${MERCHANT_URL}/paid-resource`,
    }, 180000);
    assert(r.ok && r.stdout.includes('BM1 PASSED'), `agent-client failed:\n${r.stdout}\n${r.stderr}`);
    done(r.stdout.trim().split('\n').filter((l) => l.includes('got 200') || l.includes('preimage')).join(' | '));
  });

  await test('one payment = one call: replay → 409, wrong preimage → 401 (regression)', async () => {
    const challenge = await get(`${MERCHANT_URL}/paid-resource`);
    const wa = challenge.headers['www-authenticate'];
    const mac = /macaroon="([^"]+)"/.exec(wa)[1];
    const inv = /invoice="([^"]+)"/.exec(wa)[1];
    const pay = await lcli('node-b', '-k', 'xpay', `invstring=${inv}`);
    assert(pay.ok, `payment failed: ${pay.stderr}`);
    const pre = JSON.parse(pay.stdout).payment_preimage;
    let r = await get(`${MERCHANT_URL}/paid-resource`, { Authorization: `L402 ${mac}:${'0'.repeat(64)}` });
    assert(r.status === 401, `wrong preimage: expected 401, got ${r.status}`);
    r = await get(`${MERCHANT_URL}/paid-resource`, { Authorization: `L402 ${mac}:${pre}` });
    assert(r.status === 200, `first use: expected 200, got ${r.status} ${r.body}`);
    r = await get(`${MERCHANT_URL}/paid-resource`, { Authorization: `L402 ${mac}:${pre}` });
    assert(r.status === 409, `replay: expected 409, got ${r.status} ${r.body}`);
  });

  // ---- section 3: BM1 cross-checked against the nodes themselves, not the client's say-so ----
  let xcharge;
  await test('independent cross-check: hub invoice paid, facilitator agrees', async () => {
    const r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1, resource_id: 'prove-all-xcheck' }), authHeaders);
    assert(r.status === 200, `charge creation failed: ${r.body}`);
    xcharge = JSON.parse(r.body);

    const pay = await lcli('node-b', '-k', 'xpay', `invstring=${xcharge.invoice}`);
    assert(pay.ok, `payment did not complete: ${pay.stdout} ${pay.stderr}`);

    const poll = await get(`${FACILITATOR}/v1/charges/${xcharge.charge_id}?macaroon=${encodeURIComponent(xcharge.macaroon)}`);
    const status = JSON.parse(poll.body);
    assert(status.settled === true && status.status === 'settled', `facilitator says ${status.status}`);

    // The facilitator's claim is cross-checked against the hub node's own ledger:
    const inv = await lcli('node-a', 'listinvoices', `payment_hash=${xcharge.payment_hash}`);
    const i = JSON.parse(inv.stdout).invoices.find((x) => x.payment_hash === xcharge.payment_hash);
    assert(i && i.status === 'paid' && i.amount_received_msat === 1000,
      `hub node disagrees: ${JSON.stringify(i)}`);
    done(`payment_hash ${xcharge.payment_hash.slice(0, 16)}... paid, 1000 msat received`);
  });

  // ---- section 4: facilitator restart durability (launchd KeepAlive) ----
  console.log('[durability]');
  await test('kill -9 the facilitator mid-flow; macaroon + charge state survive', async () => {
    // Create + pay a charge, then murder the process before it ever reports settlement.
    const r = await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 1, resource_id: 'prove-all-restart' }), authHeaders);
    const c = JSON.parse(r.body);
    const pay = await lcli('node-b', '-k', 'xpay', `invstring=${c.invoice}`);
    assert(pay.ok, `payment failed: ${pay.stdout} ${pay.stderr}`);

    const pgrep = await run('pgrep', ['-f', 'bm1/facilitator/server.js']);
    const oldPids = pgrep.stdout.split('\n').filter(Boolean);
    assert(oldPids.length > 0, 'no facilitator process found to kill');
    for (const pid of oldPids) process.kill(Number(pid), 'SIGKILL');
    done(`killed pid(s) ${oldPids.join(', ')}`);

    // launchd KeepAlive should respawn it; poll until it answers again.
    let up = false;
    for (let i = 0; i < 30; i++) {
      await sleep(2000);
      try {
        const probe = await get(`${FACILITATOR}/v1/charges/00000000-0000-0000-0000-000000000000`);
        if (probe.status === 401) { up = true; break; }
      } catch { /* still down */ }
    }
    assert(up, 'facilitator did not come back within 60s — is launchd supervision installed? (ops/install-services.sh)');

    // The macaroon issued by the DEAD process must still verify (secret reloaded from Postgres),
    // and settlement must be reported from the hub node's own invoice state, not a cached flag.
    const poll = await get(`${FACILITATOR}/v1/charges/${c.charge_id}?macaroon=${encodeURIComponent(c.macaroon)}`);
    assert(poll.status === 200, `old macaroon rejected after restart: ${poll.status}`);
    const status = JSON.parse(poll.body);
    assert(status.settled === true, `charge not settled after restart: ${JSON.stringify(status)}`);
    done('restarted, old macaroon verified, charge settled from node state');
  });

  // ---- section 5: BM2 treasury ----
  console.log('[bm2]');
  const bcliRaw = (wallet, ...args) => btc(wallet, ...args).then((r) => {
    if (!r.ok) throw new Error(`bitcoin-cli ${args.join(' ')}: ${r.stderr}`);
    return r.stdout.trim();
  });
  await test('fail-safe: under-signed PSBT is refused, nothing broadcast', async () => {
    const addr = await bcliRaw('merchant-payments', 'getnewaddress', 'prove-all-bm2', 'bech32');
    const propose = await run('bash', [path.join(REPO, 'bm2/treasury/propose-settlement.sh'), addr, '0.001']);
    assert(propose.ok, `propose failed: ${propose.stderr}`);
    const psbt = propose.stdout.trim();

    const s1 = await run('bash', [path.join(REPO, 'bm2/treasury/approve-settlement.sh'), 'signer1', psbt]);
    assert(s1.ok, `approve failed: ${s1.stderr}`);

    // Same single signature passed twice = 1-of-2, must trap:
    const exec = await run('bash', [path.join(REPO, 'bm2/treasury/execute-settlement.sh'), s1.stdout.trim(), s1.stdout.trim()]);
    assert(exec.code !== 0, 'execute-settlement exited 0 on an under-signed PSBT — the trap failed open!');
    assert(/NOT ENOUGH SIGNATURES/.test(exec.stdout + exec.stderr), `wrong refusal message: ${exec.stdout}${exec.stderr}`);
  });
  await test('happy-path shape: 2 signatures finalize complete (deliberately NOT broadcast)', async () => {
    const addr = await bcliRaw('merchant-payments', 'getnewaddress', 'prove-all-bm2', 'bech32');
    const propose = await run('bash', [path.join(REPO, 'bm2/treasury/propose-settlement.sh'), addr, '0.001']);
    assert(propose.ok, `propose failed: ${propose.stderr}`);
    const psbt = propose.stdout.trim();

    const s1 = await run('bash', [path.join(REPO, 'bm2/treasury/approve-settlement.sh'), 'signer1', psbt]);
    const s2 = await run('bash', [path.join(REPO, 'bm2/treasury/approve-settlement.sh'), 'signer2', psbt]);
    assert(s1.ok && s2.ok, `signing failed: ${s1.stderr}${s2.stderr}`);

    // combinepsbt returns the raw base64 PSBT string (not JSON) — finalizepsbt returns JSON.
    const combined = await bcliRaw('treasury', 'combinepsbt', JSON.stringify([s1.stdout.trim(), s2.stdout.trim()]));
    const finalized = JSON.parse(await bcliRaw('treasury', 'finalizepsbt', combined));
    assert(finalized.complete === true, `expected complete=true, got ${JSON.stringify(finalized)}`);
    done('finalizepsbt complete=true — the real broadcast path is proven without moving funds');
  });

  // ---- section 6: BM3 payment links ----
  console.log('[bm3]');
  const minerAddr = await bcliRaw('miner', 'getnewaddress', 'prove-all-miner', 'bech32');
  async function mine(n) {
    const r = await btc('miner', 'generatetoaddress', String(n), minerAddr);
    assert(r.ok, `generatetoaddress failed: ${r.stderr}`);
  }
  async function createLink(amount, label) {
    const r = await nodeScript('bm3/payment-links/create-link.js', [amount, label]);
    assert(r.ok, `create-link failed: ${r.stderr}`);
    return JSON.parse(r.stdout.trim());
  }
  async function payTo(address, amount) {
    const r = await btc('miner', 'sendtoaddress', address, amount);
    assert(r.ok, `sendtoaddress failed: ${r.stderr}`);
    return r.stdout.trim();
  }
  async function reconcile() {
    const r = await nodeScript('bm3/reconciler/reconcile.js', ['1']);
    assert(r.ok, `reconcile failed: ${r.stderr}`);
    return r.stdout;
  }
  async function linkStatus(id) {
    const { rows } = await pool.query('SELECT status FROM payment_links WHERE id = $1', [id]);
    return rows[0].status;
  }

  await test('paid in full → attested with the real txid', async () => {
    const link = await createLink('0.01', 'prove-all-exact');
    const txid = await payTo(link.address, '0.01');
    await mine(1);
    const out = await reconcile();
    assert(/reconciled: [1-9]\d* new attestation/.test(out), `expected a new attestation: ${out.split('\n')[0]}`);
    assert((await linkStatus(link.id)) === 'attested', `status: ${await linkStatus(link.id)}`);
    const { rows } = await pool.query('SELECT matches_expected, received_btc FROM payment_attestations WHERE txid = $1', [txid]);
    assert(rows.length === 1 && rows[0].matches_expected === true, `attestation wrong: ${JSON.stringify(rows)}`);
    done(`txid ${txid.slice(0, 16)}... attested`);
  });
  await test('dedup: rerun finds nothing new (DB constraint, not memory)', async () => {
    const out = await reconcile();
    assert(/reconciled: 0 new attestation/.test(out), `expected 0 new: ${out.split('\n')[0]}`);
  });
  await test('underpaid → flagged, not silently settled', async () => {
    const link = await createLink('0.02', 'prove-all-under');
    await payTo(link.address, '0.01');
    await mine(1);
    await reconcile();
    assert((await linkStatus(link.id)) === 'underpaid', `status: ${await linkStatus(link.id)}`);

    // top-up: the aggregate of both confirmed txs must attest the link (regression for the
    // 2026-11-11 fix — this used to read as two per-tx mismatches forever)
    await payTo(link.address, '0.01');
    await mine(1);
    await reconcile();
    assert((await linkStatus(link.id)) === 'attested', `after top-up: ${await linkStatus(link.id)}`);
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM payment_attestations WHERE link_id = $1', [link.id]);
    assert(rows[0].n === 2, `expected 2 attestation rows, got ${rows[0].n}`);
    done('0.01 + 0.01 top-up against a 0.02 link → attested, two evidence rows');
  });
  await test('overpaid → flagged as overpaid (regression: was mislabeled underpaid)', async () => {
    const link = await createLink('0.005', 'prove-all-over');
    await payTo(link.address, '0.02');
    await mine(1);
    await reconcile();
    assert((await linkStatus(link.id)) === 'overpaid', `status: ${await linkStatus(link.id)}`);
  });
  await test('late money is still seen: confirm after expiry → attested; 2nd payment → overpaid (regression)', async () => {
    const link = await createLink('0.01', 'prove-all-late');
    await payTo(link.address, '0.01'); // in the mempool, not yet confirmed
    await pool.query("UPDATE payment_links SET expires_at = now() - interval '1 minute' WHERE id = $1", [link.id]);
    await reconcile(); // unconfirmed only: must NOT expire a link that has money on the way
    assert((await linkStatus(link.id)) === 'pending', `before confirm: ${await linkStatus(link.id)}`);
    await mine(1);
    await reconcile();
    assert((await linkStatus(link.id)) === 'attested', `confirmed after expiry: ${await linkStatus(link.id)}`);
    await payTo(link.address, '0.01'); // customer pays twice
    await mine(1);
    await reconcile();
    assert((await linkStatus(link.id)) === 'overpaid', `second payment to attested link: ${await linkStatus(link.id)}`);
    done('expired-window confirm attested; duplicate payment flagged overpaid');
  });

  await test('expired: past-window links stop being treated as open', async () => {
    const link = await createLink('0.01', 'prove-all-expiry');
    await pool.query("UPDATE payment_links SET expires_at = now() - interval '1 hour' WHERE id = $1", [link.id]);
    await reconcile();
    assert((await linkStatus(link.id)) === 'expired', `status: ${await linkStatus(link.id)}`);
  });

  // ---- section 7: merchant payouts (money leaves the hub) ----
  // The relay node stands in for the merchant's own wallet provider: it issues the invoices, and
  // its ledger — not the facilitator's answer — is what proves the merchant actually got paid.
  console.log('[payouts]');
  const pprov = await nodeScript('bm1/facilitator/provision-merchant.js', [`prove-all payouts ${new Date().toISOString()}`]);
  assert(pprov.ok, `provision-merchant.js failed: ${pprov.stderr}`);
  const pm = JSON.parse(pprov.stdout.slice(0, pprov.stdout.indexOf('\n}') + 2));
  // The operator registers the merchant's wallet node (the relay) out-of-band; the agent node is
  // deliberately NOT registered, standing in for a thief's wallet.
  const relayId = JSON.parse((await lcli('node-relay', 'getinfo')).stdout).id;
  const allow = await nodeScript('bm1/facilitator/allow-payout-destination.js', [pm.merchant_id, relayId]);
  assert(allow.ok, `allow-payout-destination failed: ${allow.stderr}`);
  const pmHeaders = (key) => ({ Authorization: `Bearer ${pm.api_key}`, 'Content-Type': 'application/json', ...(key ? { 'Idempotency-Key': key } : {}) });
  const balance = async () => JSON.parse((await get(`${FACILITATOR}/v1/balance`, pmHeaders())).body);
  const payout = (bolt11, key) => post(`${FACILITATOR}/v1/payouts`, JSON.stringify({ bolt11 }), pmHeaders(key));
  async function merchantInvoice(amount) { // amount: msat number, or 'any'
    const label = `prove-all-payout-${crypto.randomUUID()}`;
    const r = await lcli('node-relay', 'invoice', String(amount), label, 'merchant wallet');
    assert(r.ok, `relay invoice failed: ${r.stderr}`);
    return { ...JSON.parse(r.stdout), label };
  }
  async function relayReceived(paymentHash) {
    const r = await lcli('node-relay', 'listinvoices', `payment_hash=${paymentHash}`);
    const i = JSON.parse(r.stdout).invoices[0];
    return i && i.status === 'paid' ? Number(i.amount_received_msat) : 0;
  }

  await test('no balance → payout refused with 409, nothing sent', async () => {
    const inv = await merchantInvoice(1000);
    const r = await payout(inv.bolt11, crypto.randomUUID());
    assert(r.status === 409 && /insufficient/.test(r.body), `expected 409 insufficient, got ${r.status} ${r.body}`);
    assert((await relayReceived(inv.payment_hash)) === 0, 'relay received funds despite refusal');
  });

  await test('earned balance counts paid charges even if nobody polled them', async () => {
    for (let i = 0; i < 3; i++) {
      const c = JSON.parse((await post(`${FACILITATOR}/v1/charges`, JSON.stringify({ amount_sats: 10, resource_id: 'payout-earn' }), pmHeaders())).body);
      const p = await lcli('node-b', '-k', 'xpay', `invstring=${c.invoice}`);
      assert(p.ok, `agent payment failed: ${p.stderr}`);
    }
    const b = await balance();
    assert(b.settled_msat === 30000 && b.available_msat === 30000, `balance ${JSON.stringify(b)}`);
    done('3 × 10 sat charges paid by the agent → 30000 msat available');
  });

  await test('stolen API key cannot pay out to an unregistered wallet: 403, nothing received', async () => {
    const thief = JSON.parse((await lcli('node-b', 'invoice', '5000', `prove-all-thief-${crypto.randomUUID()}`, 'thief')).stdout);
    const r = await payout(thief.bolt11, crypto.randomUUID());
    assert(r.status === 403 && /allowlist/.test(r.body), `expected 403 allowlist, got ${r.status} ${r.body}`);
    const inv = JSON.parse((await lcli('node-b', 'listinvoices', `payment_hash=${thief.payment_hash}`)).stdout).invoices[0];
    assert(inv.status === 'unpaid', `thief wallet invoice is ${inv.status}`);
    const b = await balance();
    assert(b.available_msat === 30000 && b.reserved_msat === 0, `balance touched: ${JSON.stringify(b)}`);
  });

  await test('rejects: missing Idempotency-Key, garbage, amountless, hub-payable invoices', async () => {
    const inv = await merchantInvoice(1000);
    let r = await payout(inv.bolt11, undefined);
    assert(r.status === 400, `no idempotency key: ${r.status}`);
    r = await payout('lnbcrt1garbage', crypto.randomUUID());
    assert(r.status === 400, `garbage invoice: ${r.status}`);
    r = await payout((await merchantInvoice('any')).bolt11, crypto.randomUUID());
    assert(r.status === 400 && /amount/.test(r.body), `amountless: ${r.status} ${r.body}`);
    const hubInv = JSON.parse((await lcli('node-a', 'invoice', '1000', `prove-all-self-${crypto.randomUUID()}`, 'self')).stdout);
    r = await payout(hubInv.bolt11, crypto.randomUUID());
    assert(r.status === 400 && /hub itself/.test(r.body), `self-payment: ${r.status} ${r.body}`);
  });

  let firstPayout;
  const firstKey = crypto.randomUUID();
  let firstInv;
  await test('payout succeeds; the merchant wallet node confirms receipt', async () => {
    firstInv = await merchantInvoice(10000);
    const r = await payout(firstInv.bolt11, firstKey);
    firstPayout = JSON.parse(r.body);
    assert(r.status === 200 && firstPayout.status === 'succeeded', `payout: ${r.status} ${r.body}`);
    assert((await relayReceived(firstInv.payment_hash)) === 10000, 'relay node did not receive 10000 msat');
    const hubPays = JSON.parse((await lcli('node-a', 'listpays', firstInv.bolt11)).stdout).pays;
    assert(hubPays.length === 1 && hubPays[0].status === 'complete', `hub ledger: ${JSON.stringify(hubPays)}`);
    const b = await balance();
    assert(b.available_msat === 30000 - 10000 - firstPayout.fee_msat && b.reserved_msat === 0, `balance ${JSON.stringify(b)}`);
    done(`10 sat out, fee ${firstPayout.fee_msat} msat, relay ledger: paid 10000 msat`);
  });

  await test('idempotent replay returns the same payout; recipient paid exactly once', async () => {
    const r = await payout(firstInv.bolt11, firstKey);
    const again = JSON.parse(r.body);
    assert(r.status === 200 && again.payout_id === firstPayout.payout_id && again.status === 'succeeded', `replay: ${r.body}`);
    assert((await relayReceived(firstInv.payment_hash)) === 10000, 'replay changed what the relay received');
    const { rows } = await pool.query('SELECT count(*)::int AS n FROM payouts WHERE payment_hash = $1', [firstInv.payment_hash]);
    assert(rows[0].n === 1, `${rows[0].n} payout rows for one invoice`);
  });

  await test('double-pay blocked: same invoice under a new key → 409; reused key, new invoice → 409', async () => {
    let r = await payout(firstInv.bolt11, crypto.randomUUID());
    assert(r.status === 409 && /already been submitted/.test(r.body), `same invoice new key: ${r.status} ${r.body}`);
    r = await payout((await merchantInvoice(1000)).bolt11, firstKey);
    assert(r.status === 409 && /different invoice/.test(r.body), `same key new invoice: ${r.status} ${r.body}`);
  });

  await test('another merchant cannot read this payout', async () => {
    const r = await get(`${FACILITATOR}/v1/payouts/${firstPayout.payout_id}`, authHeaders);
    assert(r.status === 404, `cross-merchant read: ${r.status} ${r.body}`);
  });

  await test('routing failure → payout failed, reservation released, nothing received', async () => {
    const before = await balance();
    const inv = await merchantInvoice(2000);
    // The merchant's wallet forgets the invoice: the payment fails at the destination for real.
    const del = await lcli('node-relay', 'delinvoice', inv.label, 'unpaid');
    assert(del.ok, `delinvoice failed: ${del.stderr}`);
    const r = await payout(inv.bolt11, crypto.randomUUID());
    const p = JSON.parse(r.body);
    assert(p.status === 'failed', `expected failed, got ${r.body}`);
    const after = await balance();
    assert(after.available_msat === before.available_msat && after.reserved_msat === 0, `balance not restored: ${JSON.stringify(after)}`);
    // Regression: a payout our row still calls 'pending' (ledger already failed) used to keep its
    // reservation forever unless someone fetched that exact payout. A balance call must release it.
    await pool.query("UPDATE payouts SET status = 'pending', failure_reason = NULL, completed_at = NULL WHERE id = $1", [p.payout_id]);
    const healed = await balance();
    assert(healed.reserved_msat === 0, `stale reservation not released by balance: ${JSON.stringify(healed)}`);
    done(`failed (${String(p.failure_reason).slice(0, 60)}...), balance back to ${after.available_msat} msat`);
  });

  // 8 simultaneous requests, room for exactly one. Two requests were not enough: with the row
  // lock deliberately removed, a 2-request version still passed (they never overlapped), so it
  // proved nothing. This version was confirmed to FAIL against the lock-less code.
  await test('concurrent payouts cannot overdraw: 8 race, exactly one wins', async () => {
    const b = await balance(); // 20000 msat; each request needs 8000 + 5000 reserved
    const invs = [];
    for (let i = 0; i < 8; i++) invs.push(await merchantInvoice(8000));
    const rs = await Promise.all(invs.map((inv) => payout(inv.bolt11, crypto.randomUUID())));
    const statuses = rs.map((r) => (r.status === 200 ? JSON.parse(r.body).status : r.status));
    let received = 0;
    for (const inv of invs) received += await relayReceived(inv.payment_hash);
    assert(received === 8000, `relay received ${received} msat across 8 invoices (statuses ${statuses})`);
    assert(statuses.filter((s) => s === 'succeeded').length === 1 && statuses.filter((s) => s === 409).length === 7, `statuses ${statuses}`);
    const after = await balance();
    assert(after.available_msat >= 0, `overdrawn: ${JSON.stringify(after)}`);
    done(`started at ${b.available_msat} msat → 1 paid, 7 × 409, available ${after.available_msat} msat`);
  });

  // ---- section 8: ops safety net ----
  console.log('[ops]');
  await test('healthcheck all green and creates no charges (regression: 53k junk invoices)', async () => {
    const count = async () => (await pool.query('SELECT count(*)::int AS n FROM charges')).rows[0].n;
    const before = await count();
    const r = await nodeScript('ops/healthcheck.js');
    assert((await count()) === before, 'healthcheck created a charge');
    assert(r.code === 0, `healthcheck degraded (exit ${r.code}):\n${r.stdout}`);
    const report = JSON.parse(r.stdout);
    assert(report.status === 'ok', `status ${report.status}, failing: ${report.failing}`);
    done(`bitcoind @ ${report.results.bitcoind.blocks} blocks, all channels normal, HTTP checks assert 401/402`);
  });

  // ---- summary ----
  await pool.end();
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${failed.length ? 'PROOFS FAILED' : 'ALL PROOFS PASSED'}: ${results.length - failed.length}/${results.length}`);
  for (const f of failed) console.log(`  ✗ ${f.name}: ${f.error}`);
  process.exit(failed.length ? 1 : 0);
})().catch(async (e) => {
  console.error('harness itself failed before tests could complete:', e);
  try { await pool.end(); } catch {}
  process.exit(1);
});
