// BM3 reconciler — the Bitcoin-native analog of konfirm-backend's Horizon reconciler. A
// confirmed Bitcoin tx already *is* the attestation (no payment contract needed, per the brief);
// this just independently verifies each pending link against bitcoind directly — never trusts
// what a payer claims — and records one attestation per txid, deduped, once MIN_CONF is met.
// Usage: node reconcile.js [min_confirmations]
const { execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const BASE = process.env.BASE || '/Users/mac/konfirm_on_bitcoin/bm1/devnet';
const MIN_CONF = Number(process.argv[2] || 1);
const LINKS_FILE = path.join(__dirname, '..', '.state', 'links.json');
const ATTESTATIONS_FILE = path.join(__dirname, '..', '.state', 'attestations.json');

function bcli(...args) {
  const out = execFileSync('bitcoin-cli', [
    '-regtest', `-datadir=${BASE}/bitcoind`, `-conf=${BASE}/bitcoin.conf`,
    '-rpcuser=konfirm', '-rpcpassword=konfirm', '-rpcwallet=merchant-payments', ...args,
  ]);
  return JSON.parse(out.toString());
}

function loadJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function saveJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

const linksState = loadJson(LINKS_FILE, { links: [] });
const attestationsState = loadJson(ATTESTATIONS_FILE, { attestations: [] });
const seenTxids = new Set(attestationsState.attestations.map((a) => a.txid));

let newAttestations = 0;

for (const link of linksState.links) {
  if (link.status === 'attested') continue;

  // Independent verification: ask bitcoind what was actually received at this address,
  // including unconfirmed, so we can see partial/underpaid state too — but only attest once
  // confirmed to MIN_CONF and the amount actually matches what was requested.
  const received = bcli('listreceivedbyaddress', '0', 'false', 'true', link.address);
  const entry = received.find((r) => r.address === link.address);
  if (!entry || entry.txids.length === 0) continue;

  for (const txid of entry.txids) {
    if (seenTxids.has(txid)) continue; // dedup by tx hash, same as the Stellar `payment` contract

    const tx = bcli('gettransaction', txid);
    const confirmations = tx.confirmations || 0;
    if (confirmations < MIN_CONF) continue;

    // Find this address's specific output amount within the tx (a tx can pay multiple outputs).
    const detail = tx.details.find((d) => d.address === link.address && d.category === 'receive');
    if (!detail) continue;

    const receivedBtc = detail.amount;
    const matches = Math.abs(receivedBtc - link.amount_btc) < 1e-8;

    const attestation = {
      txid,
      link_id: link.id,
      address: link.address,
      expected_btc: link.amount_btc,
      received_btc: receivedBtc,
      matches_expected: matches,
      confirmations,
      block_height: tx.blockheight || null,
      attested_at: new Date().toISOString(),
    };
    attestationsState.attestations.push(attestation);
    seenTxids.add(txid);
    newAttestations += 1;

    if (matches) link.status = 'attested';
    else link.status = 'underpaid'; // real amount received, but short — don't silently accept
  }
}

saveJson(LINKS_FILE, linksState);
saveJson(ATTESTATIONS_FILE, attestationsState);

console.log(`reconciled: ${newAttestations} new attestation(s)`);
const newOnes = newAttestations > 0 ? attestationsState.attestations.slice(-newAttestations) : [];
console.log(JSON.stringify(newOnes, null, 2));
