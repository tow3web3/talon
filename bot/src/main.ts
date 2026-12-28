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
import { describe, openChain, readLiveSettings } from "./live/setup";
import { StateStore } from "./live/store";
import { LiveVenue } from "./live/venue";
import { startServer } from "./server";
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
if (mode !== "sim" && mode !== "paper" && mode !== "live") {
  console.error(`Unknown MODE "${mode}". Use sim, paper or live.`);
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
