# PNL Predict

Prediction markets on traders, on Solana Devnet with test funds.

PNL shows the trader: who is live, what they trade right now, their record. Predict lets people pick what a trader does
next: beat another trader, beat BTC, end up in profit, lead a board, get liquidated. Every market is a YES/NO market on
PREDICT (pm-AMM, SDK `@pm-amm/sdk`), a prediction-market program on Solana, and every market, trade and payout uses the
PREDICT team's Devnet test dollar. There is no path to real money in this code: it refuses anything that is not Devnet
(see [The Devnet wall](#the-devnet-wall)).

Built for the Solana Foundation's "Perps and Prediction Markets" hackathon. The app that serves it is PNL, at
https://pnl.meme/predict.

## What you can predict

Six market formats, each a template in the typed contract (`src/lib/predict/contract.ts`). Every trader is a
Hyperliquid perps account, and every figure that decides a market is Hyperliquid's own public answer.

| Format | The question | What decides it |
| --- | --- | --- |
| **Trader vs trader** (`head_to_head`) | Will @A make more than @B over the next 24 hours? | The change in each trader's all-time Hyperliquid perps PnL, both read in the same minute. |
| **Trader vs BTC or SOL** (`versus_asset`) | Will @A's account beat BTC over the next 24 hours? | The trader's whole-account return against the coin's Hyperliquid oracle price return, read in the same minute. |
| **Trader in profit** (`threshold`) | Will @A end the next 24 hours up? | The change in the trader's all-time perps PnL against a threshold ("0" for "ends up"). |
| **Who leads a board** (`field`) | Who of these two to five traders makes the most? | One YES/NO market per option, all sharing one group, one set of times and ONE shared reading: at most one option wins, and a tie at the top pays NO on every option. A field can name its board and ask whether its #1 stays #1. |
| **Will a trader be liquidated** (`liquidation`) | Will @A's BTC short be liquidated in the next 4 hours? | YES if Hyperliquid liquidates any part of that position in the window: the start reading is the position's size, the end reading every fill of the window. |
| **Will BTC touch a price** (`price_touch`) | Will BTC trade at or above a level this week? | YES if Hyperliquid's BTC (or SOL) perp reaches the level in any five-minute candle of the window, up (at or above) or down (at or below). |

The first three measure 24 hours. The last three measure 1 hour, 4 hours, 24 hours or a week. The contract also declares
15-minute rounds of the trader formats; the worker does not open them yet. A market's rules are frozen when it opens,
including the one sentence the ticket shows, word for word.

## Picking: the demo wallet or your own

Trading needs no sign-in. A visitor picks a side on a market's card, and the ticket opens with buy and sell.

- **The demo wallet** is a key made in the visitor's browser and kept there, so anyone can pick with no wallet of their
  own. It holds test funds only.
- **The visitor's own wallet**: a signed-in visitor whose session wallet is a Solana address signs with that wallet (an
  X sign-in's is its Privy wallet), so the pick shows in their own wallet.
- Either way, **PNL's server builds** one unsigned transaction, the wallet signs it, and the server sends only bytes it
  built and tagged (an HMAC tag over the message, `relay.ts`). The server never signs for the visitor.
- **PNL pays the network fee.** The fee payer of every pick is PNL's fund wallet, for a wallet that passed the human
  check in the last week. The first time a wallet picks in a market, PNL also pays the rent of its two outcome-token
  accounts unless the wallet holds the SOL itself. A claim's fee is paid for a wallet that picked in that market
  through PNL.
- **Test dollars**: the fund call asks for a human check (Cloudflare Turnstile), then the PREDICT team's Devnet faucet;
  only when the faucet refuses does PNL's fund wallet send a top-up. Every hand-out and every paid fee is rationed,
  counted from stored rows so the rations survive a restart.
- A pick is one test dollar at least and a quarter of the market's seed at most.
- A trade sent outside PNL's routes (a wallet that broadcasts its own, anyone trading the engine directly) is found by
  the worker from the market's finalized signatures and booked like any other (`discover.ts`).

## How a market lives

1. **Draft.** The operator drafts a market from a template: the subjects, the frozen rules, and four times (picks open,
   picks close, the measured window's start, its end). The engine's market id is drawn by PNL, so the market's
   address is known before anything is sent.
2. **Open.** The authority wallet creates the market on PREDICT and seeds it with test dollars at 50%. The signed
   create is stored before it is sent; the market is listed once a finalized read shows it on chain.
3. **Picks.** While picks are open, anyone can buy or sell YES or NO. A trade is booked once, from the finalized
   transaction's own token balances.
4. **Picks close.** No trading after this; the engine refuses a buy after the close.
5. **The measured window** starts at the close. PNL reads each subject at the start and at the end, every subject in
   the same minute. While it runs, interim readings are shown as "so far, not final"; they never decide anything.
6. **Evidence.** Each reading is stored once, with Hyperliquid's own value as text, its time, when PNL read it, and the
   raw answer with its sha256, so anyone can check a result.
   - Trader vs trader, trader in profit and who leads a board: the change in the trader's all-time Hyperliquid perps
     PnL (`portfolio`, window `perpAllTime`, the last point of `pnlHistory`), open positions at their current price.
     Hyperliquid's own `perpDay` window is never used: its start is fixed per trader and its length differs.
   - Trader vs BTC or SOL: the trader's whole-account return (`allTime` window; the PnL change over the account value
     at the start plus half the money moved in or out, so a deposit is never counted as profit) against the coin's
     oracle price return (`metaAndAssetCtxs`).
   - Liquidation: the position's signed size from `clearinghouseState` at the start, and the liquidation orders among
     the window's `userFillsByTime` fills at the end.
   - Price touch: the oracle price at the start, and the highest high (up) or lowest low (down) of the window's
     five-minute `candleSnapshot` bars at the end.
7. **Settle.** The decision is computed from stored evidence only, never from a fresh read, in exact decimals, so the
   same evidence always gives the same side. **A tie pays NO.** The resolve transaction is signed and stored with the
   decision, then sent; a market is never resolved twice. A market settles on the operator's go.
8. **A late reading.** A missing reading is retried for 120 minutes. After that the market is **void**: it stays
   unresolved and nothing is paid out. The ticket says so before anyone trades.
9. **Claim.** Winners claim from the market's collateral, one test dollar per winning share. The claim closes the
   wallet's token accounts, so their rent goes back to the wallet.
10. **Reclaim.** After picks close, the authority takes the seed back step by step (withdraw, residuals, matched
    YES+NO pairs, the winning side), each step built from what the chain shows.

The operator's actions (draft, open, settle, void, reclaim, and a daily report of test activity) are in
`src/lib/predict/operator.ts` and `report.ts`. The app calls them from guarded operator routes, which are not in this
repository; every chain action there is a preview first and a confirmation second, audited in `PredictOperatorAction`.

## The Devnet wall

PREDICT's program id is the same on Devnet and on mainnet, so a wrong node URL is all it would take to open a real
market. `src/lib/predict/wall.ts` is the only way the library gets a node, and it hands one out only when:

- the process carries `PNL_PREDICT_ENABLED=1` and `PNL_PREDICT_CHAIN` is exactly `solana:devnet`. There is no
  default: unset or anything else, and every money path refuses;
- the node answers `getGenesisHash` with Devnet's genesis hash, a constant in code. A mainnet answer is logged and that
  URL is never asked again by the process.

Every market's collateral must be the Devnet test-dollar mint (`TEST_USDC_MINT` in `contract.ts`), never USDC.
`scripts/life.cjs` keeps the same wall and refuses to run if its constants differ from the library's.

## Fees

PREDICT takes 2% of the dollar leg of every trade: 1% to its DAO and 1% to the market creator's account. PNL books its
half from that creator receipt `c`, read from the finalized transaction, in whole micro-units:

- trader pool = floor(c / 2), split equally across the market's traders, held for each trader until they claim their
  PNL profile;
- referral = 40% of PNL's half, when the wallet came through a referral link;
- PNL keeps the rest, including the rounding dust.

The parts always add up to `c`. Example: 1,000 test dollars in gives 10 to the protocol, 2.5 + 2.5 to the two traders,
2 to the referrer and 3 to PNL. Winners are paid from the market's collateral, never from fees. All of it is test money.

## Keys, switches and configuration

Three wallets, three jobs, all Devnet-only:

| Wallet | Job |
| --- | --- |
| authority | creates, seeds and resolves markets; never signs for an anonymous request |
| fund | pays every pick's network fee and the occasional test-dollar top-up; the only key an anonymous request can cause to sign, and then only bytes this server built and tagged |
| payout | pays held earnings |

The library's environment (`src/lib/predict/port/env.ts`): `PNL_PREDICT_ENABLED`, `PNL_PREDICT_CHAIN`,
`PNL_PREDICT_RPC_URLS`, `PNL_PREDICT_OPERATOR_RPC_URL`, `PNL_PREDICT_AUTHORITY_KEYPAIR_FILE`,
`PNL_PREDICT_FUND_KEYPAIR_FILE`, `PNL_PREDICT_PAYOUT_KEYPAIR_FILE`, `PNL_PREDICT_RELAY_SECRET`. The shims read
`DATABASE_URL`, `TURNSTILE_SECRET_KEY`, `NEXT_PUBLIC_SITE_ORIGIN` and `APP_SESSION_SECRET`. Key files are paths to
Solana's 64-byte JSON key files, outside the checkout; no value is ever logged.

Each part has its own switch: the `Config` row `predict.on` holds the words that are on (`read`, `worker`, `create`,
`fund`, `trade`, `resolve`, `pay`, `rounds`). No row means everything off, and code never writes it.

The worker (`worker.ts`) is one leased loop with a tick a minute: it moves closed markets on, stores prices, discovers
and books trades, takes the readings, and sends again a stored create or resolve whose blockhash still lives.

## Run it

Requirements: Node 22 (22.19 or later). No database and no network are needed for the tests.

```sh
npm ci                     # the exact dependency tree in package-lock.json
npm run generate           # the Prisma client, into src/generated/prisma
npm run typecheck          # tsc over src/
npm test                   # vitest: unit tests, plus *.pg.test.ts on PGlite (in-memory Postgres)
npm run life:check         # the life script's dry path: configuration, keys and constants; no network call
npm run life               # one whole market on Devnet
```

### `npm run life`

One whole market on Devnet, outside the app: create and seed, a refused early resolve, a buy built by one party and
signed by the player, the same signed bytes sent again (no second trade), a refused buy after the close, the seed taken
back, resolve YES, a refused second resolve, the player's claim, the rest of the seed reclaimed, and the player's
emptied token accounts closed. Every step is written to `out/life-<time>.json` with its signature.

What it needs:

- **A Devnet node:** `PREDICT_LIFE_RPC_URL`, default `https://api.devnet.solana.com`. The node must answer Devnet's
  genesis hash, or the script stops before anything is signed. Only its host is printed.
- **Two keys:** `PREDICT_LIFE_AUTHORITY_KEYPAIR` and `PREDICT_LIFE_PLAYER_KEYPAIR` (paths to Solana key files). Without
  them, fresh Devnet keys are made on the first run in `./keys` (git-ignored) and reused. Key files are never printed.
- **Test dollars** from the PREDICT Devnet faucet, which the script asks for each wallet that does not hold enough.
- **Devnet SOL:** the faucet gives no SOL, and Solana's public Devnet airdrop was closed when this was built. The
  authority wallet needs about 0.05 Devnet SOL; the script tries one airdrop and otherwise stops before creating
  anything, naming the address to fund. The player's small SOL need is sent from the authority.
- **Time:** the market's length, `PREDICT_LIFE_DURATION_SECONDS`, 360 or more (default 360; the engine refused a
  300-second market, because its SDK starts the clock on the local machine), plus its setup and settle.
- Optional: `PREDICT_LIFE_SEED_USD` (default 50) and `PREDICT_LIFE_BUY_USD` (default 10); one buy is at most a quarter
  of the seed.

The script's predecessor ran this life on Devnet in stage 0, on 3 Dec 2026: market
[`9V6kXGxR2zVQJ9NBVrFMSktJGogHCWWa2iVPfCxC7SRh`](https://explorer.solana.com/address/9V6kXGxR2zVQJ9NBVrFMSktJGogHCWWa2iVPfCxC7SRh?cluster=devnet).
What it showed: the address was known before the send; the creator fee on a 10-dollar buy was exactly 1%; a resolve
before the end was refused (`MarketNotExpired`), a buy after the close was refused (`MarketExpired`), a second resolve
was refused (`MarketAlreadyResolved`), and the same signed bytes sent again made no second trade; the claim paid 1:1;
the seed could be taken back after the close, before the result.

## What is in this repository

| Path | What it is |
| --- | --- |
| `src/lib/predict/` | The Predict library: the typed market contract, the engine adapter, the Devnet wall, quotes and trades, the relay, sending, discovery and booking, the readings and the result, the operator's actions and report, the background worker, fees, rations, test funds, the coins and the traders' form for the screens, and their tests. Copied from the app unchanged in code. |
| `src/lib/*.ts`, `src/lib/{fomo,network,observability}/`, `src/content/` | Small stand-ins (shims) for the app modules the library imports: the database accessor, the logger, the held read, the lease, two error helpers, the bounded response reader, the environment readings, the constant-time compare and the site origin. Each file says what it stands in for; `src/lib/shims.pg.test.ts` runs them on PGlite. |
| `src/lib/perps/`, `src/components/zterm/money.ts` | Shims for the perps board's row reader (`block.ts`), the perps chart's candle type (`market-candles.ts`, always "unavailable" here) and the app's money formatting, with the public Hyperliquid answers the tests read. |
| `src/components/zterm/predict/` | The screens' wording and sample helpers the library imports (`predict-format.ts`, `predict-sample.ts`, copied from the app and compiled here) and the chart's type. |
| `prisma/schema.prisma` | The tables the library uses: the ten `Predict*` models, `Config`, the two tables the referral door reads, and the columns of the perps board's `TrackedTrader` table that the traders' form reads. |
| `prisma/sql/` | Predict's two additive, re-runnable SQL files, as the app applies them. |
| `scripts/life.cjs` | `npm run life`: one whole market on Devnet, from a clean clone. |
| `reference/` | The app's Predict routes and screens, as reference code. Not compiled or tested here (see `reference/README.md`). |

## Reference code and the app modules it leans on

`reference/` holds the app's public Predict routes (`POST /api/v2/predict/{fund,quote,build,send,status,positions}`,
`GET /api/v2/predict/{markets,markets/<slug>,index}`) and its screens: the hub, the market card and the field card, the
market page with the players and the chart, the ticket, the visitor's own picks, the Home row and the board key. They
run inside the PNL app and lean on modules that are not in this repository:

| App module | What the reference code uses it for |
| --- | --- |
| `@/app/api/_lib/with-api-errors` | the route wrapper every API route runs inside |
| `@/app/api/network/_lib/http` | reading the request body, and the method-not-allowed answer |
| `@/app/api/v2/_lib/guard` | the app's v2 door and a per-caller ration per minute |
| `@/lib/errors` | the app's error envelope (`apiError`, `json`) |
| `@/lib/keys` | the caller's address and its network, hashed, for the rations (never the address itself) |
| `@/lib/user/session` | the same-origin check, and the signed-in wallet when there is one (a session is never needed to trade; the report counts a wallet as an account only with one) |
| `@/lib/fomo/held-read` | the held public reads (a shim of it is in `src/lib/fomo/`) |
| `@/lib/turnstile` | the browser side of the human check before test funds are handed out |
| `@/lib/observability/posthog/track` | the ticket's and the market page's product events |
| `@/lib/v2/z-path` | the app's own links |
| `@/lib/perps/market-candles` | the perps chart's candles for a coin (a type shim of it is in `src/lib/perps/`) |
| `@/components/network/WalletSessionContext` | the signed-in visitor's session wallet in the browser |
| `@/components/wallet/signer` | the connected wallet's signer, and the app's sign timeout |
| `@/content/origin` | the site origin for share links (a shim of it is in `src/content/`) |
| `../face`, `../win-frame`, `../on-demand`, `../money`, `../core`, `../pack`, `../hero-strip`, `../me-tabs`, `../../z/engine-map` | the app's shared screen parts: faces, the trade window, on-demand loading, money formatting, the shell, the viewer's wallet, the figures bar, the visitor's page tabs |

The operator's guarded routes are not included (see [How a market lives](#how-a-market-lives)).

## Limits, said plainly

- Devnet test funds only. Test activity is never volume or revenue.
- PREDICT's own limits: one party resolves a market, one key can upgrade the program, and it has had no outside audit.
  That is why this runs on test money.
- A market's result depends on Hyperliquid's public answers being reachable at the reading times; a reading later
  than 120 minutes makes the market void.

## License

MIT, copyright PNL. See [LICENSE](LICENSE).
