// npm run life: one whole PREDICT market on Solana DEVNET, from a clean clone, every step recorded.
//
//   npm run life           the full life (the market's length plus its setup and settle); writes out/life-<stamp>.json
//   npm run life:check     the dry path: configuration, keys and the Devnet constants, then stops before any network call
//
// The life: create a market with a client-chosen id (its address is known before the send) and seed it; a refused
// early resolve; a buy BUILT by one party and SIGNED by the player (the relay pattern the library uses), with the
// creator account's 1% fee read from the chain; the same signed bytes sent again (no second trade); after the close a
// refused buy and the seed taken back; resolve YES, a refused second resolve; the player's claim; the rest of the seed
// reclaimed (withdraw, residuals, matched pairs, the winning side); the player's emptied token accounts closed.
//
// DEVNET ONLY. The node must answer Devnet's genesis hash before anything is signed, and the collateral is the PREDICT
// team's Devnet test dollar, never USDC. The engine's program id is the same on Devnet and mainnet, so the genesis check
// is what stands between a wrong RPC URL and a real market: this script refuses to run without it.
//
// Environment (all optional):
//   PREDICT_LIFE_RPC_URL                 a Devnet node (default https://api.devnet.solana.com). Only its host is printed.
//   PREDICT_LIFE_AUTHORITY_KEYPAIR       path to a Solana key file (64-byte JSON array) that creates, seeds and resolves
//   PREDICT_LIFE_PLAYER_KEYPAIR          path to the player's key file
//   PREDICT_LIFE_DURATION_SECONDS        market length, 360 or more (default 360; the engine refused exactly 300)
//   PREDICT_LIFE_SEED_USD                test dollars seeded (default 50)
//   PREDICT_LIFE_BUY_USD                 test dollars the player picks YES with (default 10)
// Without the two key paths, fresh Devnet keys are made on the first run in ./keys (git-ignored) and reused after.
// Key files are never printed; only public addresses are.
//
// Funding: the PREDICT Devnet faucet gives each wallet test dollars (not SOL). The authority wallet needs about
// 0.05 Devnet SOL for the market's accounts and fees; the script tries one Devnet airdrop and otherwise stops before
// anything is created, naming the address to fund. The player's small SOL need is sent from the authority.
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const DRY = process.argv.includes("--dry");

// The Devnet wall's constants. They must equal the library's (src/lib/predict/contract.ts and fund.ts): checked below.
const DEVNET_GENESIS = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const MAINNET_USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const PROGRAM_ID_TEXT = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
const TEST_USDC_TEXT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
const MIN_MARKET_SECONDS = 360;
const FAUCET = "https://pm-amm-devnet.vercel.app/api/faucet";

const AUTHORITY_SOL_NEED = 0.05;
const PLAYER_SOL_NEED = 0.005;

function fail(message, code = 1) {
  console.error(`life: ${message}`);
  process.exit(code);
}

function numberEnv(name, fallback, min) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < min) fail(`${name} must be a number of at least ${min}`);
  return value;
}

/** The script's constants against the library's, so the two Devnet walls can never drift apart. */
function checkConstantsAgainstLibrary() {
  const contract = fs.readFileSync(path.join(ROOT, "src/lib/predict/contract.ts"), "utf8");
  const fund = fs.readFileSync(path.join(ROOT, "src/lib/predict/fund.ts"), "utf8");
  const read = (source, pattern) => (source.match(pattern) || [])[1];
  const pairs = [
    ["DEVNET_GENESIS_HASH", read(contract, /DEVNET_GENESIS_HASH = "([^"]+)"/), DEVNET_GENESIS],
    ["MAINNET_GENESIS_HASH", read(contract, /MAINNET_GENESIS_HASH = "([^"]+)"/), MAINNET_GENESIS],
    ["MAINNET_USDC_MINT", read(contract, /MAINNET_USDC_MINT = "([^"]+)"/), MAINNET_USDC],
    ["PREDICT_PROGRAM_ID", read(contract, /PREDICT_PROGRAM_ID = "([^"]+)"/), PROGRAM_ID_TEXT],
    ["TEST_USDC_MINT", read(contract, /TEST_USDC_MINT = "([^"]+)"/), TEST_USDC_TEXT],
    ["MIN_MARKET_SECONDS", read(contract, /MIN_MARKET_SECONDS = (\d+)/), String(MIN_MARKET_SECONDS)],
    ["FAUCET_URL", read(fund, /FAUCET_URL = "([^"]+)"/), FAUCET],
  ];
  const drift = pairs.filter(([, library, script]) => library !== script).map(([name]) => name);
  if (drift.length > 0) fail(`these constants differ from the library's: ${drift.join(", ")}. Refusing.`);
  if (TEST_USDC_TEXT === MAINNET_USDC) fail("the collateral is mainnet USDC. Refusing.");
  return pairs.map(([name]) => name);
}

function rpcUrl() {
  const url = (process.env.PREDICT_LIFE_RPC_URL || "https://api.devnet.solana.com").trim();
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    fail("PREDICT_LIFE_RPC_URL is not a URL");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") fail("PREDICT_LIFE_RPC_URL must be http(s)");
  return { url, host: parsed.host };
}

/** Where each role's key comes from: the env path, or ./keys/<role>.json (made on the first full run). */
function keySources() {
  const roles = [
    ["authority", process.env.PREDICT_LIFE_AUTHORITY_KEYPAIR],
    ["player", process.env.PREDICT_LIFE_PLAYER_KEYPAIR],
  ];
  const sources = roles.map(([role, given]) => {
    const file = given && given.trim() ? path.resolve(given.trim()) : path.join(ROOT, "keys", `${role}.json`);
    return { role, file, fromEnv: Boolean(given && given.trim()), exists: fs.existsSync(file) };
  });
  if (sources[0].file === sources[1].file) fail("the authority and the player must be two different key files");
  for (const source of sources) if (source.fromEnv && !source.exists) fail(`the key file named for ${source.role} does not exist`);
  return sources;
}

function plan(config) {
  console.log("life: dry path (no network call, nothing written)");
  console.log(`  node host          ${config.rpc.host}  (must answer Devnet's genesis hash before anything is signed)`);
  console.log(`  program            ${PROGRAM_ID_TEXT}`);
  console.log(`  collateral         ${TEST_USDC_TEXT} (Devnet test dollar)`);
  console.log(`  constants checked  ${config.checked.join(", ")}: equal to the library's`);
  for (const source of config.keys) {
    const where = source.fromEnv ? "from its env path" : `./keys/${source.role}.json`;
    console.log(`  ${source.role.padEnd(18)} ${source.exists ? "key file present" : "key file absent: a fresh Devnet key would be made"} (${where})`);
  }
  console.log(`  market             ${config.duration} s, seed ${config.seedUsd} test dollars at 50%, player buys YES for ${config.buyUsd}`);
  console.log("  steps              network, wallets, faucet, SOL check, create+seed, resolve.early (refused), buy.relay,");
  console.log("                     replay (refused), wait.close, buy.afterClose (refused), seed.withdraw, resolve YES,");
  console.log("                     resolve.second (refused), claim.player, seed reclaim, close.playerAccounts, balances.end");
  console.log("life: dry path OK; stopped before the first network call");
}

const config = {
  rpc: rpcUrl(),
  checked: checkConstantsAgainstLibrary(),
  keys: keySources(),
  duration: numberEnv("PREDICT_LIFE_DURATION_SECONDS", MIN_MARKET_SECONDS, MIN_MARKET_SECONDS),
  seedUsd: numberEnv("PREDICT_LIFE_SEED_USD", 50, 1),
  buyUsd: numberEnv("PREDICT_LIFE_BUY_USD", 10, 1),
};
if (config.buyUsd * 4 > config.seedUsd) fail("one pick is at most a quarter of the seed (the library's rule): raise the seed or lower the buy");

if (DRY) {
  plan(config);
  process.exit(0);
}

// ----------------------------------------------------------------------------------------------------------------
// The full life. Everything below talks to Devnet.
// ----------------------------------------------------------------------------------------------------------------

const {
  Connection, Keypair, PublicKey, Transaction, SystemProgram, ComputeBudgetProgram, LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const {
  getAssociatedTokenAddressSync, createAssociatedTokenAccountIdempotentInstruction, createCloseAccountInstruction, TOKEN_PROGRAM_ID,
} = require("@solana/spl-token");
const { PmAmmClient, mapAnchorError, PROTOCOL_DAO } = require("@pm-amm/sdk");
const { i80f48ToNumber, priceFromReserves, estimateSwapOutput } = require("@pm-amm/sdk/math");

const PROGRAM_ID = new PublicKey(PROGRAM_ID_TEXT);
const USDC = new PublicKey(TEST_USDC_TEXT);
const SEED_USDC = config.seedUsd;
const BUY_MICRO = Math.round(config.buyUsd * 1_000_000);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stamp = new Date().toISOString().replace(/[:.]/g, "-");
const outDir = path.join(ROOT, "out");
fs.mkdirSync(outDir, { recursive: true });
const receiptFile = path.join(outDir, `life-${stamp}.json`);
const receipt = { started: new Date().toISOString(), node: config.rpc.host, network: "solana:devnet", steps: [] };
const save = () => fs.writeFileSync(receiptFile, JSON.stringify(receipt, null, 2));
function step(name, data) {
  const row = { at: new Date().toISOString(), step: name, ...data };
  receipt.steps.push(row);
  save();
  console.log(`[${row.at.slice(11, 19)}] ${name} ${JSON.stringify(data)}`);
}
function errOf(error) {
  const mapped = mapAnchorError(error);
  const msg = (error && error.message ? error.message : String(error)).split("\n")[0].slice(0, 300);
  return mapped ? { code: mapped.code, name: mapped.name, msg } : { msg, logs: error && error.logs ? error.logs.slice(-4) : undefined };
}

function loadOrMakeKey(source) {
  if (source.exists) {
    const bytes = JSON.parse(fs.readFileSync(source.file, "utf8"));
    if (!Array.isArray(bytes) || bytes.length !== 64) fail(`the ${source.role} key file is not a 64-byte Solana key file`);
    return Keypair.fromSecretKey(Uint8Array.from(bytes));
  }
  fs.mkdirSync(path.dirname(source.file), { recursive: true });
  const keypair = Keypair.generate();
  fs.writeFileSync(source.file, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600 });
  return keypair;
}

async function usdcMicro(connection, owner) {
  try {
    return Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC, owner, true))).value.amount);
  } catch {
    return 0;
  }
}
async function tokenMicro(connection, mint, owner) {
  try {
    return Number((await connection.getTokenAccountBalance(getAssociatedTokenAddressSync(mint, owner))).value.amount);
  } catch {
    return 0;
  }
}

async function faucet(connection, keypair, role) {
  const body = { wallet: keypair.publicKey.toBase58() };
  if (role) body.role = role;
  const started = Date.now();
  const response = await fetch(FAUCET, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
  const answer = await response.json().catch(() => ({}));
  const out = { role: role || "builder", status: response.status, ms: Date.now() - started, amount: answer.amount, sol: answer.sol, signature: answer.signature, error: answer.error, retryAfter: response.headers.get("retry-after") };
  if (response.ok && answer.signature) await connection.confirmTransaction(answer.signature, "confirmed");
  return out;
}

function marketState(market) {
  const now = Math.floor(Date.now() / 1000);
  const endTs = market.endTs.toNumber();
  const lZero = i80f48ToNumber(market.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const lLast = lZero * Math.sqrt(Math.max(endTs - market.lastAccrualTs.toNumber(), 1));
  const x = i80f48ToNumber(market.reserveYes) * (lEff / lLast);
  const y = i80f48ToNumber(market.reserveNo) * (lEff / lLast);
  return { x, y, lEff, price: priceFromReserves(x, y, lEff) };
}

/** The authority needs SOL for the market's accounts; the player's small need is sent from the authority. */
async function ensureSol(connection, authority, player) {
  const sol = async (key) => (await connection.getBalance(key)) / LAMPORTS_PER_SOL;
  if ((await sol(authority.publicKey)) < AUTHORITY_SOL_NEED) {
    try {
      const signature = await connection.requestAirdrop(authority.publicKey, LAMPORTS_PER_SOL);
      await connection.confirmTransaction(signature, "confirmed");
      step("airdrop", { wallet: authority.publicKey.toBase58(), signature });
    } catch (error) {
      step("airdrop.refused", errOf(error));
    }
  }
  const authoritySol = await sol(authority.publicKey);
  if (authoritySol < AUTHORITY_SOL_NEED) {
    step("stop.noSol", { wallet: authority.publicKey.toBase58(), sol: authoritySol, need: AUTHORITY_SOL_NEED });
    fail(`the authority wallet ${authority.publicKey.toBase58()} holds ${authoritySol} Devnet SOL and needs ${AUTHORITY_SOL_NEED}. Send it Devnet SOL from any Devnet faucet or wallet and run again. Nothing was created.`, 2);
  }
  const playerSol = await sol(player.publicKey);
  if (playerSol < PLAYER_SOL_NEED) {
    const lamports = Math.round(PLAYER_SOL_NEED * LAMPORTS_PER_SOL);
    const transfer = new Transaction().add(SystemProgram.transfer({ fromPubkey: authority.publicKey, toPubkey: player.publicKey, lamports }));
    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    transfer.recentBlockhash = blockhash;
    transfer.feePayer = authority.publicKey;
    transfer.sign(authority);
    const signature = await connection.sendRawTransaction(transfer.serialize());
    await connection.confirmTransaction({ signature, blockhash, lastValidBlockHeight }, "confirmed");
    step("player.sol", { signature, sol: PLAYER_SOL_NEED });
  }
}

async function main() {
  const connection = new Connection(config.rpc.url, "confirmed");
  // THE DEVNET WALL: nothing is signed before the node proves it is Devnet.
  const genesis = await connection.getGenesisHash();
  step("network", { genesis, devnet: genesis === DEVNET_GENESIS, mainnet: genesis === MAINNET_GENESIS });
  if (genesis !== DEVNET_GENESIS) fail("the node is not Solana Devnet. Refusing; nothing was signed.");

  const [authoritySource, playerSource] = config.keys;
  const authority = loadOrMakeKey(authoritySource);
  const player = loadOrMakeKey(playerSource);
  if (authority.publicKey.equals(player.publicKey)) fail("the authority and the player hold the same key");
  step("wallets", { authority: authority.publicKey.toBase58(), player: player.publicKey.toBase58() });

  // Test dollars from the PREDICT faucet: the authority without a role, the player with role "player".
  for (const [keypair, role, need] of [[authority, undefined, SEED_USDC * 1_000_000], [player, "player", BUY_MICRO]]) {
    if ((await usdcMicro(connection, keypair.publicKey)) >= need) {
      step("faucet.skip", { wallet: keypair.publicKey.toBase58(), reason: "already holds enough test dollars" });
      continue;
    }
    step("faucet", await faucet(connection, keypair, role));
  }
  await ensureSol(connection, authority, player);

  const solStart = { authority: await connection.getBalance(authority.publicKey), player: await connection.getBalance(player.publicKey) };
  const usdcStart = { authority: await usdcMicro(connection, authority.publicKey), player: await usdcMicro(connection, player.publicKey) };
  step("balances.start", { authoritySol: solStart.authority / LAMPORTS_PER_SOL, playerSol: solStart.player / LAMPORTS_PER_SOL, authorityUsdc: usdcStart.authority, playerUsdc: usdcStart.player });
  if (usdcStart.authority < SEED_USDC * 1_000_000) fail("the authority holds too few test dollars for the seed (the faucet allows one claim per wallet an hour); run again later");
  if (usdcStart.player < BUY_MICRO) fail("the player holds too few test dollars for the buy (the faucet allows one claim per wallet an hour); run again later");

  const authorityClient = PmAmmClient.fromProvider(new AnchorProvider(connection, new Wallet(authority), { commitment: "confirmed" }), PROGRAM_ID, USDC);
  const readOnly = PmAmmClient.readOnly(connection, PROGRAM_ID, USDC);

  // Create + seed. The SDK draws the id on this side, so the address is known before the send.
  const t0 = Date.now();
  const created = await authorityClient.send.createMarket({ name: `PNL life ${stamp.slice(0, 16)}`, durationSecs: config.duration, initialPriceBps: 5000, depositUsdc: SEED_USDC });
  const market = new PublicKey(created.marketPda);
  const derived = readOnly.marketPda(created.marketId).toBase58();
  let account = await readOnly.fetchMarket(market);
  step("create", {
    signature: created.signature, ms: Date.now() - t0, marketId: created.marketId, marketPda: created.marketPda,
    addressFromId: derived === created.marketPda, endTs: account.endTs.toNumber(), authority: account.authority.toBase58(),
    solSpent: (solStart.authority - (await connection.getBalance(authority.publicKey))) / LAMPORTS_PER_SOL, price: marketState(account).price,
  });
  const lp = await readOnly.fetchLpPosition(market, authority.publicKey);
  step("seed", { lpShares: lp && lp.shares.toString(), deposited: lp && lp.collateralDeposited.toString() });

  // Refusal: resolve before the end.
  try {
    const signature = await authorityClient.send.resolveMarket(market, "yes");
    step("resolve.early", { UNEXPECTED_OK: signature });
  } catch (error) {
    step("resolve.early.refused", errOf(error));
  }

  // The relay pattern: a party WITHOUT the player's key builds; the player signs; the bytes are sent unchanged.
  const creatorFeeBefore = await usdcMicro(connection, authority.publicKey);
  const daoBefore = await usdcMicro(connection, PROTOCOL_DAO);
  const playerUsdcBefore = await usdcMicro(connection, player.publicKey);
  account = await readOnly.fetchMarket(market);
  const state = marketState(account);
  const estimate = estimateSwapOutput(state.x, state.y, state.lEff, BUY_MICRO * 0.98, "yes");
  const minOut = Math.floor(estimate.output * 0.99);
  const yesMint = readOnly.yesMint(market);
  const noMint = readOnly.noMint(market);
  const instructions = [
    ComputeBudgetProgram.setComputeUnitLimit({ units: 1_400_000 }),
    createAssociatedTokenAccountIdempotentInstruction(player.publicKey, getAssociatedTokenAddressSync(yesMint, player.publicKey), player.publicKey, yesMint),
    createAssociatedTokenAccountIdempotentInstruction(player.publicKey, getAssociatedTokenAddressSync(noMint, player.publicKey), player.publicKey, noMint),
    await readOnly.ix.swap({ signer: player.publicKey, market, direction: "usdcToYes", amountIn: BUY_MICRO, minOutput: minOut, creatorAuthority: account.authority }),
  ];
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const built = new Transaction({ feePayer: player.publicKey, blockhash, lastValidBlockHeight }).add(...instructions);
  const unsigned = built.serialize({ requireAllSignatures: false, verifySignatures: false });
  const messageB64 = built.serializeMessage().toString("base64");
  // ... the player's side: decode, sign, hand back.
  const signed = Transaction.from(unsigned);
  signed.partialSign(player);
  const sameMessage = signed.serializeMessage().toString("base64") === messageB64;
  if (!sameMessage) fail("the signed message differs from the built one. Refusing to send.");
  const raw = signed.serialize();
  const buySignature = await connection.sendRawTransaction(raw, { skipPreflight: false });
  await connection.confirmTransaction({ signature: buySignature, blockhash, lastValidBlockHeight }, "finalized");
  const landed = await connection.getTransaction(buySignature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
  const creatorFeeAfter = await usdcMicro(connection, authority.publicKey);
  const daoAfter = await usdcMicro(connection, PROTOCOL_DAO);
  const yesGot = await tokenMicro(connection, yesMint, player.publicKey);
  step("buy.relay", {
    signature: buySignature, sameMessageAfterSign: sameMessage, bytes: raw.length, minOut, yesGot,
    playerUsdcSpent: playerUsdcBefore - (await usdcMicro(connection, player.publicKey)),
    creatorFee: creatorFeeAfter - creatorFeeBefore, daoFee: daoAfter - daoBefore, feeIsOnePercent: creatorFeeAfter - creatorFeeBefore === BUY_MICRO / 100,
    networkFeeLamports: landed && landed.meta && landed.meta.fee, err: landed && landed.meta && landed.meta.err,
    priceAfter: marketState(await readOnly.fetchMarket(market)).price,
  });
  const tokenAccount = await connection.getAccountInfo(getAssociatedTokenAddressSync(yesMint, player.publicKey));
  step("rent.tokenAccount", { lamports: tokenAccount && tokenAccount.lamports, sol: tokenAccount ? tokenAccount.lamports / LAMPORTS_PER_SOL : null });

  // Replay: the same signed bytes sent again must not trade twice.
  try {
    const again = await connection.sendRawTransaction(raw, { skipPreflight: false });
    step("replay", { sentAgainSignature: again, sameSignature: again === buySignature });
  } catch (error) {
    step("replay.refused", errOf(error));
  }
  step("replay.check", { yesAfterReplay: await tokenMicro(connection, yesMint, player.publicKey), yesGot });

  // The close.
  const endTs = account.endTs.toNumber();
  const waitMs = Math.max(0, endTs * 1000 - Date.now()) + 20_000;
  step("wait.close", { seconds: Math.round(waitMs / 1000) });
  await sleep(waitMs);

  // Refusal: a buy after the close.
  const playerClient = PmAmmClient.fromProvider(new AnchorProvider(connection, new Wallet(player), { commitment: "confirmed" }), PROGRAM_ID, USDC);
  try {
    const signature = await playerClient.send.swap(market, "usdcToNo", 1_000_000, 1);
    step("buy.afterClose", { UNEXPECTED_OK: signature });
  } catch (error) {
    step("buy.afterClose.refused", errOf(error));
  }

  // The seed can come back after the close, before the result.
  const lpNow = await readOnly.fetchLpPosition(market, authority.publicKey);
  try {
    const signature = await authorityClient.send.withdrawLiquidity(market, lpNow.shares);
    step("seed.withdraw.beforeResolve", { signature, yes: await tokenMicro(connection, yesMint, authority.publicKey), no: await tokenMicro(connection, noMint, authority.publicKey) });
  } catch (error) {
    step("seed.withdraw.beforeResolve.refused", errOf(error));
  }

  // Resolve YES, then a refused second resolve.
  const resolveSignature = await authorityClient.send.resolveMarket(market, "yes");
  account = await readOnly.fetchMarket(market);
  step("resolve", { signature: resolveSignature, resolved: account.resolved, winningSide: account.winningSide });
  try {
    const signature = await authorityClient.send.resolveMarket(market, "no");
    step("resolve.second", { UNEXPECTED_OK: signature, winningSide: (await readOnly.fetchMarket(market)).winningSide });
  } catch (error) {
    step("resolve.second.refused", errOf(error));
  }

  // The player claims.
  const playerBefore = await usdcMicro(connection, player.publicKey);
  const claimSignature = await playerClient.send.claimWinnings(market);
  step("claim.player", { signature: claimSignature, paid: (await usdcMicro(connection, player.publicKey)) - playerBefore, yesLeft: await tokenMicro(connection, yesMint, player.publicKey) });

  // The authority reclaims the rest of the seed: withdraw (if not done), residuals, matched pairs, the winning side.
  const authorityBefore = await usdcMicro(connection, authority.publicKey);
  const lpLeft = await readOnly.fetchLpPosition(market, authority.publicKey);
  if (lpLeft && !lpLeft.shares.isZero()) {
    try {
      step("seed.withdraw.afterResolve", { signature: await authorityClient.send.withdrawLiquidity(market, lpLeft.shares) });
    } catch (error) {
      step("seed.withdraw.afterResolve.refused", errOf(error));
    }
  }
  try {
    step("seed.residuals", { signature: await authorityClient.send.claimLpResiduals(market) });
  } catch (error) {
    // After a full withdraw the LP account is closed and the engine answers AccountNotInitialized: not a fault.
    step("seed.residuals.refused", errOf(error));
  }
  const yesHeld = await tokenMicro(connection, yesMint, authority.publicKey);
  const noHeld = await tokenMicro(connection, noMint, authority.publicKey);
  const pairs = Math.min(yesHeld, noHeld);
  if (pairs > 0) {
    try {
      step("seed.redeemPair", { signature: await authorityClient.send.redeemPair(market, pairs), pairs });
    } catch (error) {
      step("seed.redeemPair.refused", errOf(error));
    }
  }
  try {
    step("seed.claimWinning", { signature: await authorityClient.send.claimWinnings(market) });
  } catch (error) {
    step("seed.claimWinning.refused", errOf(error));
  }
  step("seed.back", {
    usdcBack: (await usdcMicro(connection, authority.publicKey)) - authorityBefore, seed: SEED_USDC * 1_000_000,
    yesLeft: await tokenMicro(connection, yesMint, authority.publicKey), noLeft: await tokenMicro(connection, noMint, authority.publicKey),
  });

  // The player's emptied token accounts are closed (their rent goes back to the player).
  const closeInstructions = [];
  for (const mint of [yesMint, noMint]) {
    const tokenAddress = getAssociatedTokenAddressSync(mint, player.publicKey);
    const balance = await tokenMicro(connection, mint, player.publicKey);
    const info = await connection.getAccountInfo(tokenAddress);
    if (info && balance === 0) closeInstructions.push(createCloseAccountInstruction(tokenAddress, player.publicKey, player.publicKey, [], TOKEN_PROGRAM_ID));
  }
  if (closeInstructions.length > 0) {
    const before = await connection.getBalance(player.publicKey);
    const signature = await playerClient.sendIxs(closeInstructions);
    step("close.playerAccounts", { signature, closed: closeInstructions.length, solBack: ((await connection.getBalance(player.publicKey)) - before) / LAMPORTS_PER_SOL });
  }

  step("balances.end", {
    authoritySolSpent: (solStart.authority - (await connection.getBalance(authority.publicKey))) / LAMPORTS_PER_SOL,
    playerSolSpent: (solStart.player - (await connection.getBalance(player.publicKey))) / LAMPORTS_PER_SOL,
    authorityUsdc: await usdcMicro(connection, authority.publicKey), playerUsdc: await usdcMicro(connection, player.publicKey),
  });
  receipt.finished = new Date().toISOString();
  receipt.explorer = `https://explorer.solana.com/address/${created.marketPda}?cluster=devnet`;
  save();
  console.log(`life: done. Receipt ${path.relative(ROOT, receiptFile)}; market ${receipt.explorer}`);
}

main().catch((error) => {
  step("FAILED", errOf(error));
  process.exit(1);
});
