# Konfirm on Bitcoin

Lets an AI agent pay for an API call with Bitcoin over Lightning. The merchant only makes HTTP
calls and never runs a Lightning node.

> **Experimental. Do not use with real money.** Everything here has only been tested on regtest
> (a private test network). It has not had an outside security review.

## What's inside

| Folder | What it does |
|---|---|
| `bm1/facilitator` | Creates charges, checks payments, pays merchants out. Owns the Lightning node |
| `bm1/merchant-backend` | Example merchant API that charges 1 sat per call |
| `bm1/agent-client` | Example agent that pays and gets the result |
| `bm2/treasury` | Shared wallet where 2 of 3 people must sign |
| `bm3` | On-chain payment links, and a checker that confirms what was really paid |
| `ops` | Health check, key backup and the full test suite |

## How a payment works

1. The agent calls the merchant's API and gets back `402 Payment Required` with a Lightning invoice.
2. The agent pays the invoice and receives a secret (the preimage) that proves it paid.
3. The agent calls again with that proof. The facilitator checks it and lets it be used once.

## Running it

You need Node.js, Postgres, Bitcoin Core and Core Lightning (tested with v26.06.9).

```
npm install
createdb konfirm_btc_dev
node db/migrate.js
```

The test network itself is not in this repo. You need to set up a regtest `bitcoind`, three
Lightning nodes (agent, relay and hub) and the wallets. [docs/VERIFY.md](docs/VERIFY.md) describes
the setup and the results. Some scripts default to the original author's folder, so set `BASE` to
the full path of your own test network folder.

Once that is running and the services are installed (`ops/install-services.sh`, macOS only):

```
node ops/prove-all.js
```

## Known limits

- Regtest only, with a fixed test password for the local node.
- No watchtower, and keys are kept in ordinary wallet files.
- Lightning liquidity is managed by hand.

## License

[MIT](LICENSE)
