import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ClaudeBrain } from "./brain/claude";
import { RuleBrain } from "./brain/rules";
import type { Brain } from "./core/brain";
import { TalonEngine } from "./core/engine";
import { Runtime } from "./core/runtime";
import { PaperVenue } from "./feeds/paper";
import { dexVolumeFeed } from "./feeds/volume";
import { ThriftyBrain } from "./brain/thrifty";
import { caller, connect, hostOf } from "./live/rpc";
import { ceilingText, describe, openChain, readLiveSettings, readServiceSettings } from "./live/setup";
import { StateStore } from "./live/store";
import { LiveVenue } from "./live/venue";
import { startServer } from "./server";
import { WalletBooks } from "./service/books";
import { ChainHistory } from "./service/history";
import { describeToken, pumpOpener } from "./service/open";
import { Registry } from "./service/registry";
import { Service } from "./service/service";
import { SimMarket } from "./sim/market";

try {
  process.loadEnvFile();
} catch {
  // No .env file: configuration comes from the environment alone.
}

const env = process.env;
const number = (name: string, fallback: number) => (env[name] ? Number(env[name]) : fallback);
const log = (message: string) => console.log(`${new Date().toISOString().slice(11, 19)}  ${message}`);

const mode = env.MODE ?? "sim";
if (mode !== "sim" && mode !== "paper" && mode !== "live" && mode !== "service") {
  console.error(`Unknown MODE "${mode}". Use sim, paper, live or service.`);
  process.exit(1);
}

/** The strategist: Claude when credentials are present (or BRAIN=claude), otherwise the built-in rulebook. */
function pickBrain(): Brain | undefined {
  const hasCredentials = Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
  const choice = env.BRAIN ?? (mode !== "sim" && hasCredentials ? "claude" : "rules");
  if (choice === "off") return undefined;
  if (choice === "claude") {
    const model = env.TALON_MODEL ?? "claude-opus-5-6";
    log(`strategist: Claude (${model})`);
    return new ClaudeBrain({ model, onError: (message) => log(`strategist: ${message}`) });
  }
  log(`strategist: built-in rulebook${mode !== "sim" && !hasCredentials ? " (to use Claude: set ANTHROPIC_API_KEY, or BRAIN=claude after `ant auth login`)" : ""}`);
  return new RuleBrain();
}

const port = number("PORT", 8787);
const webDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../web");

if (mode === "sim") {
  // Simulated time runs faster than the clock: SIM_SPEED simulated seconds per real second.
  const speed = number("SIM_SPEED", 120);
  const prewarmHours = number("SIM_PREWARM_HOURS", 36);
  const market = new SimMarket({ seed: number("SIM_SEED", 7), startMs: Date.now() - prewarmHours * 3_600_000 });
  const engine = new TalonEngine({ seedSol: number("SEED_SOL", 0) });
  const runtime = new Runtime({ mode, venue: market, engine, brain: pickBrain(), brainIntervalSec: 600 });
  for (let i = 0; i < (prewarmHours * 3600) / market.config.stepSec; i++) await runtime.step();
  attachLogging(runtime);
  startServer({ runtime, port, webDir });
  log(`simulation running at ${speed}x on http://localhost:${port}`);

  const tickMs = 250;
  let owed = 0;
  let busy = false;
  setInterval(async () => {
    if (busy) return;
    busy = true;
    owed += (speed * tickMs) / 1000 / market.config.stepSec;
    for (; owed >= 1; owed--) await runtime.step();
    busy = false;
  }, tickMs);
} else if (mode === "live") {
  await runLive().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
} else if (mode === "service") {
  await runService().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
} else {
  const mint = env.TOKEN_MINT;
  if (!mint) {
    console.error("MODE=paper needs TOKEN_MINT, the mint address of the token to follow.");
    process.exit(1);
  }
  const engine = new TalonEngine({ seedSol: number("SEED_SOL", 0) });
  const venue = new PaperVenue({
    mint,
    totalFeeBps: number("TOTAL_FEE_BPS", 125),
    creatorFeeBps: number("CREATOR_FEE_BPS", 50),
  });
  const runtime = new Runtime({
    mode,
    venue,
    engine,
    brain: pickBrain(),
    brainIntervalSec: number("BRAIN_INTERVAL_SEC", 300),
    onError: (where, error) => log(`${where} failed: ${error instanceof Error ? error.message : String(error)}`),
  });
  attachLogging(runtime);
  startServer({ runtime, port, webDir });
  log(`paper trading ${mint} on http://localhost:${port} (no real orders are sent)`);

  const pollMs = number("POLL_SEC", 5) * 1000;
  for (;;) {
    const started = Date.now();
    try {
      if (!(await runtime.step())) log("no SOL pool found for this token yet");
    } catch (error) {
      log(`market data unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    await new Promise((done) => setTimeout(done, Math.max(0, pollMs - (Date.now() - started))));
  }
}

/**
 * The real thing, on pump.fun. Without LIVE_SEND=1 it is a rehearsal: real prices, real
 * transactions built and simulated, nothing signed or sent, pretend money. With it, the
 * wallet's SOL is spent for real, inside the limits printed at start-up.
 */
async function runLive(): Promise<void> {
  const settings = readLiveSettings(env);
  const { chain, first } = await openChain(settings, log);
  const mint = settings.mint.toBase58();
  const kind = settings.send ? "live" : "rehearsal";

  log(settings.send ? "LIVE: real transactions will be sent from the wallet below" : "rehearsal: nothing will be signed or sent, the treasury is pretend money");
  for (const line of describe(settings, chain, first)) log(`  ${line}`);
  if (/api\.mainnet-beta\.solana\.com/.test(settings.rpcUrl)) log("  warning: the public RPC endpoint is rate-limited and drops transactions. Use a dedicated one before going live.");

  const store = new StateStore(resolve(settings.stateDir, `${mint}.${kind}.json`), { kind, mint, wallet: chain.wallet });
  const saved = store.load();
  // A fresh live run starts from what the wallet holds. A rehearsal starts from SEED_SOL, or the same.
  const seedSol = saved ? 0 : settings.send ? (first?.walletSol ?? 0) : number("SEED_SOL", first?.walletSol ?? 0);
  const engine = new TalonEngine({ seedSol, params: { maxOrderSol: settings.maxOrderSol, maxDeploySolPerDay: settings.maxDailyBuySol } });
  const venue = new LiveVenue({
    chain,
    send: settings.send,
    maxOrderSol: settings.maxOrderSol,
    minClaimSol: settings.minClaimSol,
    halted: () => existsSync(settings.stopFile),
    volume: dexVolumeFeed(mint),
    log,
  });
  const runtime = new Runtime({
    // A rehearsal is reported as a practice run, never as live trading.
    mode: settings.send ? "live" : "paper",
    venue,
    engine,
    brain: pickBrain(),
    brainIntervalSec: number("BRAIN_INTERVAL_SEC", 300),
    onError: (where, error) => log(`${where} failed: ${error instanceof Error ? error.message : String(error)}`),
  });

  if (saved) {
    runtime.importState(saved, Date.now());
    log(`resumed from ${store.path}: ${engine.treasury.buys} buys and ${engine.treasury.sells} sells so far`);
  } else if (settings.send && first && first.walletTokens > 0) {
    log(`the wallet already holds ${Math.round(first.walletTokens).toLocaleString("en-US")} tokens. The bot did not buy them, so it will leave them alone.`);
  }

  if (settings.send) {
    log(`stop switch: create the file ${settings.stopFile} and no further order is sent`);
    log("starting in 10 seconds. Press Ctrl-C now to abort.");
    await new Promise((done) => setTimeout(done, 10_000));
  }

  // Save after anything worth keeping, and at least once a minute.
  let dirty = false;
  let savedAt = Date.now();
  const save = () => {
    try {
      store.save(runtime.exportState());
      dirty = false;
      savedAt = Date.now();
    } catch (error) {
      log(`could not save state: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  runtime.on((event) => {
    if (event.type !== "tick") dirty = true;
  });
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      save();
      process.exit(0);
    });
  }

  attachLogging(runtime);
  startServer({ runtime, port, webDir });
  log(`${settings.send ? "live trading" : "rehearsing"} ${mint} on http://localhost:${port}`);

  for (;;) {
    const started = Date.now();
    try {
      if (!(await runtime.step())) log("no market for this token right now");
    } catch (error) {
      log(`chain unavailable: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (dirty || Date.now() - savedAt > 60_000) save();
    await new Promise((done) => setTimeout(done, Math.max(0, settings.pollSec * 1000 - (Date.now() - started))));
  }
}

/**
 * One wallet, several tokens: the operator's own, and those whose creators routed their
 * fees to the wallet. Each token trades its own SOL and nothing else. Without LIVE_SEND=1
 * it is a rehearsal, token by token, with pretend money.
 */
async function runService(): Promise<void> {
  const settings = readServiceSettings(env);
  const urls = [settings.rpcUrl, ...settings.rpcBackupUrls];
  const connection = connect(urls, log);
  const wallet = settings.owner.toBase58();
  const home = settings.home?.toBase58() ?? null;
  const stateDir = resolve(settings.stateDir, "service");

  log(settings.send ? "SERVICE, LIVE: real transactions will be sent from the wallet below, for every connected token" : "service rehearsal: nothing will be signed or sent, every token trades pretend money");
  log(`  wallet        ${wallet}`);
  log(`  home token    ${home ?? "none yet (set TOKEN_MINT once it exists)"}`);
  log(`  takes on      up to ${settings.maxTokens} tokens that route ${settings.minShareBps / 100}% of their creator fees to the wallet`);
  log(`  limits        ${ceilingText(settings.maxOrderSol)} per order and ${ceilingText(settings.maxDailyBuySol)} of buys per 24h, for each token`);
  log(`  keeps         ${settings.cutBps ? `${settings.cutBps / 100}% of the creator fees of each token connected from now on (never the home token's)` : "no cut of the connected tokens' fees"}`);
  log(`  reads through ${urls.map(hostOf).join(", then ")}`);

  // A rehearsal keeps its own list: a token followed for practice is never traded for real because of it.
  const registry = new Registry(resolve(stateDir, settings.send ? "tokens.json" : "tokens.rehearsal.json"));
  // Sending needs to know whose SOL is whose. A rehearsal moves nothing, so it keeps no books.
  const books = settings.send
    ? await WalletBooks.open({
        path: resolve(stateDir, "books.json"),
        wallet,
        history: new ChainHistory(caller(urls, { log }), wallet, log),
        // Tokens already trade: their accounts must be found, not started again from nothing.
        mustExist: registry.list().length > 0,
      })
    : null;

  const hasCredentials = Boolean(env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN);
  const choice = env.BRAIN ?? (hasCredentials ? "claude" : "rules");
  const model = env.TALON_MODEL ?? "claude-opus-5-6";
  log(choice === "claude" ? `  strategist    Claude (${model}): the home token every ${number("BRAIN_INTERVAL_SEC", 300)} s, the others every ${settings.reviewSec} s while they hold ${settings.reviewMinSol} SOL or more and are being traded` : `  strategist    ${choice === "off" ? "none" : "built-in rulebook"}`);

  const service = new Service({
    wallet,
    send: settings.send,
    open: pumpOpener(connection, settings),
    books,
    registry,
    stateDir,
    home,
    maxTokens: settings.maxTokens,
    reservedNames: (env.RESERVED_NAMES ?? "").split(",").map((name) => name.trim()).filter(Boolean),
    minShareBps: settings.minShareBps,
    cutBps: settings.cutBps,
    allowUnrouted: env.REHEARSE_UNROUTED === "1",
    pollMs: settings.pollSec * 1000,
    gapMs: settings.turnSec * 1000,
    maxOrderSol: settings.maxOrderSol,
    maxDailyBuySol: settings.maxDailyBuySol,
    minClaimSol: settings.minClaimSol,
    rehearsalSeedSol: number("SEED_SOL", 0),
    brain: (mint, isHome) => {
      const tag = `${mint.slice(0, 4)}…${mint.slice(-4)}`;
      if (choice === "off") return { brain: undefined, intervalSec: settings.reviewSec };
      if (choice !== "claude") return { brain: new RuleBrain(), intervalSec: isHome ? number("BRAIN_INTERVAL_SEC", 300) : 300 };
      const claude = new ClaudeBrain({ model, onError: (message) => log(`${tag}: strategist: ${message}`) });
      return isHome ? { brain: claude, intervalSec: number("BRAIN_INTERVAL_SEC", 300) } : { brain: new ThriftyBrain(claude, new RuleBrain(), settings.reviewMinSol), intervalSec: settings.reviewSec };
    },
    volume: dexVolumeFeed,
    halted: (mint) => existsSync(settings.stopFile) || existsSync(`${settings.stopFile}.${mint}`),
    describe: describeToken,
    log,
  });

  if (settings.send) {
    log(`stop switch: create the file ${settings.stopFile} and no further order is sent (add ".<token address>" to the name to stop one token)`);
    log("starting in 10 seconds. Press Ctrl-C now to abort.");
    await new Promise((done) => setTimeout(done, 10_000));
  }

  await service.start();
  if (books) await levelBooks(books, () => connection.getBalance(settings.owner, "confirmed"), env.SETTLE_BOOKS === "1");
  let stopping = false;
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      // An order already sent is seen through, so what is saved matches what the wallet did.
      log("stopping: waiting for any order in flight, then saving");
      void service.stop().then(
        () => process.exit(0),
        () => process.exit(1),
      );
    });
  }
  startServer({ hub: service, port, webDir });
  const count = service.summary().tokens.length;
  log(`${settings.send ? "serving" : "rehearsing"} ${count} token${count === 1 ? "" : "s"} on http://localhost:${port}`);
  await service.run();
}

/**
 * Reads the wallet's history into the books and says where they stand against what the
 * wallet holds. A wallet that holds less than the books stops every buy until it is
 * explained. With `settle`, a difference that is still there after the history was read
 * to its end twice, some time apart, goes to the house.
 */
async function levelBooks(books: WalletBooks, balance: () => Promise<number>, settle: boolean): Promise<void> {
  const sol = (lamports: number) => (lamports / 1e9).toFixed(6);
  const measure = async () => {
    await books.sync();
    return books.gap(await balance());
  };
  let gap: number;
  try {
    gap = await measure();
  } catch (error) {
    log(`books: the wallet's history could not be read (${error instanceof Error ? error.message : String(error)}). No buy is sent until it is.`);
    return;
  }
  log(`books: ${sol(books.total() - books.house)} SOL belongs to the connected tokens, ${sol(books.house)} SOL to none`);
  if (books.spare < 0) log(`books: the tokens are owed ${sol(-books.spare)} SOL more than the wallet can cover once fees held for others are set aside. No buy is sent until that much SOL is added to the wallet.`);
  if (!gap) return;
  if (!settle) {
    const see = 'If it stays so, see "When the books and the wallet disagree" in docs/service.md.';
    if (gap > 0) log(`books: the wallet holds ${sol(gap)} SOL that its history does not account for yet. It is no token's and is not traded. ${see}`);
    else log(`books: the wallet holds ${sol(-gap)} SOL less than the books account for. No buy is sent until they agree. ${see}`);
    return;
  }
  // A transaction can reach the wallet's balance a moment before its history: measured twice, some time apart.
  await new Promise((done) => setTimeout(done, 20_000));
  await books.sync();
  const held = await balance();
  if (books.gap(held) !== gap || !books.current) throw new Error("the difference between the wallet and the books is still moving. Start again without SETTLE_BOOKS, let it settle, then decide.");
  const booked = books.settle(held);
  log(`books: ${sol(Math.abs(booked))} SOL ${booked > 0 ? "more" : "less"} in the wallet than the books accounted for, now booked to the house. Remove SETTLE_BOOKS from the settings.`);
}

function attachLogging(runtime: Runtime): void {
  runtime.on((event) => {
    if (event.type === "trade") {
      const { side, sol, tokens, tier, reason, signature } = event.fill;
      log(`${side.toUpperCase().padEnd(4)} ${sol.toFixed(3)} SOL for ${Math.round(tokens).toLocaleString("en-US")} tokens${tier ? ` (rung ${tier})` : ""}: ${reason}${signature ? ` [${signature}]` : ""}`);
    } else if (event.type === "fees") {
      log(`claimed ${event.sol.toFixed(4)} SOL in creator fees`);
    } else if (event.type === "journal") {
      log(`[${event.entry.source}] ${event.entry.note}`);
    }
  });
}
