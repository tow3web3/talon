import { resolve } from "node:path";
import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import type { Brain } from "../core/brain";
import { TalonEngine } from "../core/engine";
import { Runtime, type RuntimeEvent } from "../core/runtime";
import { UntradableError, type Chain, type FeeRoute } from "../live/chain";
import { StateStore } from "../live/store";
import { LiveVenue } from "../live/venue";
import { BookedChain } from "./booked";
import type { WalletBooks } from "./books";
import type { Registry, TokenEntry } from "./registry";

/** A token as read from the chain when it is taken on. */
export interface OpenedToken {
  chain: Chain;
  /** The addresses only this token's transactions touch. */
  accounts: string[];
  route: FeeRoute;
  /** The wallet's share of the token's creator fees, in basis points. */
  shareBps: number;
  /** Whether the fee split can still be changed. Null when the token has no split. */
  locked: boolean | null;
}

export interface ServiceOptions {
  wallet: string;
  /** True: real transactions. False: a rehearsal with pretend money, token by token. */
  send: boolean;
  /** Reads a token from the chain. Throws `UntradableError`, worded for its creator, when it cannot be traded; anything else thrown is a breakdown. */
  open: (mint: string) => Promise<OpenedToken>;
  /** Who owns which SOL in the wallet. Required to send, unused in a rehearsal. */
  books: WalletBooks | null;
  registry: Registry;
  stateDir: string;
  /** The operator's own token: always first in line, and the one shown when no token is named. */
  home: string | null;
  /**
   * How many tokens the service says it takes, the operator's own not counted. A few more
   * that qualify are still taken on (`room`), so that creators who routed their fees at the
   * same moment for the last place are not left out.
   */
  maxTokens: number;
  /** Names and tickers only the operator's own token may show. */
  reservedNames?: string[];
  /** The wallet's share of a token's creator fees must be at least this, in basis points. */
  minShareBps: number;
  /**
   * The operator's cut of the creator fees of tokens taken on from now, in basis points.
   * A token keeps the rate it was taken on at, and the operator's own token pays none.
   */
  cutBps?: number;
  /** A rehearsal may also follow tokens whose fees go elsewhere. Never when sending. */
  allowUnrouted?: boolean;
  /** How often the home token is read. */
  pollMs: number;
  /** The other tokens take turns, one reading every this long. */
  gapMs: number;
  maxOrderSol: number;
  maxDailyBuySol: number;
  minClaimSol: number;
  /** Pretend SOL each token starts a rehearsal with. */
  rehearsalSeedSol?: number;
  /** The strategist for a token, and how often it reviews. */
  brain: (mint: string, home: boolean) => { brain?: Brain; intervalSec: number };
  volume?: (mint: string) => () => Promise<number>;
  /** The operator's stop switch, for everything or for one token. */
  halted?: (mint: string) => boolean;
  /** A token's name and ticker, from wherever they can be had. Never trusted for anything but display. */
  describe?: (mint: string) => Promise<{ name?: string; ticker?: string } | null>;
  log: (line: string) => void;
  now?: () => number;
}

export type AddResult = { ok: true; mint: string; already: boolean } | { ok: false; error: string; status: number };

/** What the site lists for each connected token. */
export interface TokenSummary {
  mint: string;
  name: string | null;
  ticker: string | null;
  home: boolean;
  addedAt: number;
  /** `live` when real orders are sent, `paper` in a rehearsal. */
  mode: string;
  /** Null while the token cannot be read; `problem` then says why. */
  status: string | null;
  problem: string | null;
  price: number;
  drawdown: number;
  ret24h: number;
  treasurySol: number;
  positionSol: number;
  feesClaimedSol: number;
  realizedPnlSol: number;
  unrealizedPnlSol: number;
  buys: number;
  sells: number;
  /** The operator's cut of this token's creator fees, in percent, and what it has come to so far. */
  cutPct: number;
  cutSol: number;
  lastTradeAt: number | null;
  updatedAt: number;
}

interface Run {
  entry: TokenEntry;
  home: boolean;
  runtime: Runtime;
  engine: TalonEngine;
  store: StateStore;
  dirty: boolean;
  savedAt: number;
  nextAt: number;
  lastTradeAt: number | null;
}

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SAVE_EVERY_MS = 60_000;
const RETRY_EVERY_MS = 5 * 60_000;
const NAME_EVERY_MS = 3_600_000;
/** A token with nothing to trade is read this often at most, and takes one turn for every few a trading token takes. */
const IDLE_EVERY_MS = 60_000;
const IDLE_TURNS = 4;
/** How many tokens are really taken on for a stated limit: a quarter more, at least two. */
export const room = (maxTokens: number) => maxTokens + Math.max(2, Math.ceil(maxTokens / 4));
const UNREADABLE = "The bot could not read that token right now. Try again in a moment.";
/** A name or ticker as it is compared: case, surrounding spaces and a leading "$" make no difference. */
const plain = (text: string) => text.trim().toLowerCase().replace(/^\$/, "");
const same = (a: string | undefined, b: string | undefined) => Boolean(a && b && plain(a) && plain(a) === plain(b));
const short = (mint: string) => `${mint.slice(0, 4)}…${mint.slice(-4)}`;

/**
 * The hosted service: one wallet trading many tokens, each with its own engine, its own
 * strategist reviews, its own saved state and its own SOL. Tokens take turns: the loop
 * reads and trades one at a time, so two orders never leave the wallet at once.
 */
export class Service {
  private readonly runs = new Map<string, Run>();
  /** Listed tokens that could not be read from the chain yet: tried again every few minutes. */
  private readonly waiting = new Map<string, { entry: TokenEntry; retryAt: number; problem: string }>();
  private readonly now: () => number;
  /** When each token's name was last asked for. */
  private readonly askedName = new Map<string, number>();
  private queue: Promise<unknown> = Promise.resolve();
  private stopped = false;

  constructor(private readonly options: ServiceOptions) {
    this.now = options.now ?? Date.now;
    if (options.send && !options.books) throw new Error("Sending for several tokens from one wallet needs the books that tell their SOL apart.");
    if (options.books) {
      options.books.onMovement = (movement) => {
        const sol = (movement.lamports / LAMPORTS_PER_SOL).toFixed(4);
        if (movement.mint) {
          // A payout the bot did not ask for: the creator's doing, pump.fun's, anyone's. The bot's own orders report themselves.
          if (!movement.own && movement.lamports > 0) {
            const run = this.runs.get(movement.mint);
            run?.runtime.creditFees(movement.lamports / LAMPORTS_PER_SOL);
            // It may have something to trade now: it is read at the next turn, not at its idle pace.
            if (run) run.nextAt = Math.min(run.nextAt, this.now());
          }
        } else if (movement.cutFrom) {
          if (movement.lamports >= 0.0001 * LAMPORTS_PER_SOL) options.log(`${short(movement.cutFrom)}: ${sol} SOL of its creator fees kept as the service's cut`);
        } else if (movement.unexplained) {
          options.log(`wallet: ${sol} SOL arrived in a transaction where pump.fun reported paying out more than that (${movement.signature}). No token is credited on a guess: booked to the house. Look at it.`);
        } else if (movement.heldFor) {
          options.log(`wallet: ${sol} SOL of creator fees arrived for ${short(movement.heldFor)}, which is not connected (${movement.signature}). Kept aside for it.`);
        } else if (Math.abs(movement.lamports) >= 0.001 * LAMPORTS_PER_SOL) {
          options.log(`wallet: ${sol} SOL ${movement.lamports > 0 ? "arrived" : "left"} outside any token's trading (${movement.signature}). Booked to the house.`);
        }
      };
    }
  }

  /** Takes up every listed token. One that cannot be read now is tried again later; the others start. */
  async start(): Promise<void> {
    const { registry, books, home } = this.options;
    // The books must know every token's accounts before the first transaction is read.
    const early = new Map<string, number>();
    for (const entry of registry.list()) early.set(entry.mint, books?.track(entry.mint, entry.accounts, this.cutOf(entry)) ?? 0);
    if (home && !registry.get(home)) {
      const added = await this.add(home);
      if (!added.ok) this.options.log(`home token ${short(home)}: ${added.error}`);
    }
    for (const entry of registry.list()) {
      if (this.runs.has(entry.mint)) continue;
      try {
        // Listed is not enough: a token is traded only while it still meets the rule it was taken on under.
        this.attach(entry, await this.qualify(entry.mint), early.get(entry.mint) ?? 0);
      } catch (error) {
        this.park(entry, error);
      }
    }
  }

  /** Why a token cannot be taken on, in words for its creator. Null when it can. */
  private refusal(opened: OpenedToken): string | null {
    const { options } = this;
    if (options.allowUnrouted && !options.send) return null;
    if (opened.route === "creator") return "That token was created by the bot's own wallet. The service only takes tokens whose fees are routed to it through pump.fun's fee sharing.";
    if (opened.route !== "shared") return "That token's creator fees are not routed to the bot's wallet. Route them first, then connect it.";
    if (opened.shareBps < options.minShareBps) return `Only ${opened.shareBps / 100}% of that token's creator fees are routed to the bot's wallet. The service takes tokens that route ${options.minShareBps / 100}%.`;
    // A split that can still be changed could be pointed elsewhere after the token is taken on.
    if (opened.locked !== true) return "That token's fee split can still be changed. The service takes tokens whose split is locked: route the fees from the add-your-token page, which locks it.";
    return null;
  }

  /** Reads a token from the chain and holds it to the rule. Throws `UntradableError` with the reason when it falls short. */
  private async qualify(mint: string): Promise<OpenedToken> {
    const opened = await this.options.open(mint);
    const reason = this.refusal(opened);
    if (reason) throw new UntradableError(reason);
    return opened;
  }

  /** Takes on a new token, if it can be traded and its creator fees really reach the wallet. */
  add(mint: string): Promise<AddResult> {
    return this.exclusive(async (): Promise<AddResult> => {
      const { options } = this;
      const { registry, books } = options;
      if (this.stopped) return { ok: false, status: 503, error: "The bot is restarting. Try again in a moment." };
      if (typeof mint !== "string" || !ADDRESS.test(mint)) return { ok: false, status: 400, error: "That is not a token address." };
      if (this.runs.has(mint) || this.waiting.has(mint)) return { ok: true, mint, already: true };
      // The operator's own token always has its place. Nobody is ever put out to make room:
      // a token's fees are locked on this wallet, so its place is kept.
      const full = mint !== options.home && registry.list().filter((entry) => entry.mint !== options.home).length >= room(options.maxTokens);
      if (full) return { ok: false, status: 409, error: `The service is full: it trades ${options.maxTokens} tokens at most for now.` };

      let opened: OpenedToken;
      try {
        opened = await this.qualify(mint);
      } catch (error) {
        if (error instanceof UntradableError) return { ok: false, status: 422, error: error.message };
        // What broke is the operator's business, not the caller's.
        options.log(`${short(mint)}: could not be read to connect it: ${error instanceof Error ? error.message : String(error)}`);
        return { ok: false, status: 503, error: UNREADABLE };
      }
      // The rate in force now is the one its creator was shown: it is written down with the token.
      const cutBps = mint === options.home ? 0 : Math.max(0, Math.floor(options.cutBps ?? 0));
      const entry: TokenEntry = { mint, addedAt: this.now(), accounts: opened.accounts, ...(cutBps ? { cutBps } : {}) };
      registry.add(entry);
      // SOL already paid out to the wallet for this token, before it was known here, becomes the token's.
      const early = books?.track(mint, opened.accounts, cutBps) ?? 0;
      this.attach(entry, opened, early);
      options.log(`${short(mint)}: connected${early > 0 ? `, with ${(early / LAMPORTS_PER_SOL).toFixed(4)} SOL of fees already paid out to the wallet` : ""}`);
      return { ok: true, mint, already: false };
    });
  }

  /**
   * The runtime for a token. With no token named: the operator's own, and none while it
   * does not exist. Another creator's token never stands in for it, not even a lone one:
   * the site would show it as the operator's.
   */
  runtime(mint?: string | null): Runtime | undefined {
    if (mint) return this.runs.get(mint)?.runtime;
    return this.options.home ? this.runs.get(this.options.home)?.runtime : undefined;
  }

  /** The operator's cut of a listed token's creator fees, in basis points. The operator's own token pays none. */
  private cutOf(entry: TokenEntry): number {
    return entry.mint === this.options.home ? 0 : (entry.cutBps ?? 0);
  }

  summary(): { wallet: string; mode: string; max: number; cut: number; tokens: TokenSummary[] } {
    const { options } = this;
    const mode = options.send ? "live" : "paper";
    const tokens: TokenSummary[] = [];
    const own = options.home ? options.registry.get(options.home) : undefined;
    const reserved = [...(options.reservedNames ?? []), own?.name, own?.ticker];
    for (const entry of options.registry.list()) {
      const run = this.runs.get(entry.mint);
      const home = entry.mint === options.home;
      // A connected token may not pass for the operator's own: a name or ticker it shares with it is not shown.
      const borrowed = !home && reserved.some((name) => same(name, entry.name) || same(name, entry.ticker));
      const cut = { cutPct: this.cutOf(entry) / 100, cutSol: (options.books?.cutTaken(entry.mint) ?? 0) / LAMPORTS_PER_SOL };
      const base = { mint: entry.mint, name: borrowed ? null : (entry.name ?? null), ticker: borrowed ? null : (entry.ticker ?? null), home, addedAt: entry.addedAt, mode, ...cut };
      if (!run) {
        tokens.push({ ...base, status: null, problem: this.waiting.get(entry.mint)?.problem ?? "starting", price: 0, drawdown: 0, ret24h: 0, treasurySol: 0, positionSol: 0, feesClaimedSol: 0, realizedPnlSol: 0, unrealizedPnlSol: 0, buys: 0, sells: 0, lastTradeAt: null, updatedAt: 0 });
        continue;
      }
      const snapshot = run.runtime.snapshot();
      tokens.push({
        ...base,
        status: snapshot.t ? snapshot.status : null,
        problem: snapshot.t ? null : "no market reading yet",
        price: snapshot.price,
        drawdown: snapshot.drawdown,
        ret24h: snapshot.market.ret24h,
        treasurySol: snapshot.treasury.sol,
        positionSol: snapshot.treasury.tokenValueSol,
        feesClaimedSol: snapshot.treasury.feesClaimedSol,
        realizedPnlSol: snapshot.treasury.realizedPnlSol,
        unrealizedPnlSol: snapshot.treasury.unrealizedPnlSol,
        buys: snapshot.treasury.buys,
        sells: snapshot.treasury.sells,
        lastTradeAt: run.lastTradeAt,
        updatedAt: snapshot.t,
      });
    }
    // `cut` is the rate a token connected now would be taken on at, in percent.
    return { wallet: options.wallet, mode, max: options.maxTokens, cut: Math.max(0, Math.floor(options.cutBps ?? 0)) / 100, tokens };
  }

  /** One turn: the token whose time has come is read and traded. Returns how long until the next one is due. */
  async turn(): Promise<number> {
    await this.exclusive(async () => {
      if (this.stopped) return;
      const now = this.now();
      await this.retryOne(now);
      const due = [...this.runs.values()].filter((run) => run.nextAt <= now).sort((a, b) => Number(b.home) - Number(a.home) || a.nextAt - b.nextAt)[0];
      if (!due) return;
      due.nextAt = now + this.interval(due);
      this.askName(due.entry);
      try {
        await due.runtime.step();
      } catch (error) {
        this.options.log(`${short(due.entry.mint)}: chain unavailable: ${error instanceof Error ? error.message : String(error)}`);
      }
      // Fees collected in this turn can have given it something to trade: its pace is set again.
      due.nextAt = Math.min(due.nextAt, now + this.interval(due));
      if (due.dirty || this.now() - due.savedAt > SAVE_EVERY_MS) this.save(due);
    });
    const next = Math.min(...[...this.runs.values()].map((run) => run.nextAt), this.now() + 1000);
    return Math.max(0, next - this.now());
  }

  /** Runs until `stop()`. */
  async run(): Promise<void> {
    while (!this.stopped) {
      const wait = await this.turn();
      if (wait > 0) await new Promise((done) => setTimeout(done, wait));
    }
  }

  /**
   * Stops taking turns and saves every token's state. An order in flight is waited for
   * first: its outcome has to be in what is saved. Call before the process exits.
   */
  async stop(): Promise<void> {
    this.stopped = true;
    await this.exclusive(async () => {
      for (const run of this.runs.values()) this.save(run);
    });
  }

  /**
   * Asks for a token's name while it has none, an hour apart at most. The name is for
   * display only, so it is fetched on the side and never waited for.
   */
  private askName(entry: TokenEntry): void {
    const { options } = this;
    if (!options.describe || (entry.name && entry.ticker)) return;
    const now = this.now();
    if (now - (this.askedName.get(entry.mint) ?? Number.NEGATIVE_INFINITY) < NAME_EVERY_MS) return;
    this.askedName.set(entry.mint, now);
    void options.describe(entry.mint).then(
      (found) => {
        if (!found) return;
        const clean = (text: string | undefined) => (typeof text === "string" && text.trim() ? text.trim().slice(0, 40) : undefined);
        options.registry.update(entry.mint, { name: clean(found.name) ?? entry.name, ticker: clean(found.ticker) ?? entry.ticker });
      },
      () => {},
    );
  }

  /**
   * How often a token is read: the home token at the poll rate, the others in turn. The
   * turns go to the tokens that can trade. One with no SOL to spend and nothing to sell
   * can do nothing until fees reach it, so those share one turn in a few among them.
   */
  private interval(run: Run): number {
    const { pollMs, gapMs } = this.options;
    if (run.home) return pollMs;
    const others = [...this.runs.values()].filter((other) => !other.home);
    const trading = others.filter((other) => this.trading(other)).length;
    if (this.trading(run)) return Math.max(pollMs, trading * gapMs);
    return Math.max(IDLE_EVERY_MS, (others.length - trading) * gapMs * IDLE_TURNS);
  }

  /** True when the token holds a position, or enough SOL of its own for the smallest order. */
  private trading(run: Run): boolean {
    const { treasury, params } = run.engine;
    return treasury.tokens > 0 || treasury.sol >= params.reserveSol + params.minOrderSol;
  }

  private attach(entry: TokenEntry, opened: OpenedToken, earlyLamports: number): Run {
    const { options } = this;
    const mint = entry.mint;
    const home = mint === options.home;
    const tag = short(mint);
    const log = (line: string) => options.log(`${tag}: ${line}`);
    const kind = options.send ? "live" : "rehearsal";

    const chain = options.books ? new BookedChain(opened.chain, mint, options.books, this.now) : opened.chain;
    const store = new StateStore(resolve(options.stateDir, `${mint}.${kind}.json`), { kind, mint, wallet: options.wallet });
    const saved = store.load();
    // Sending: a token starts with nothing and is handed its own SOL from the books at its first reading.
    const seedSol = saved || options.send ? 0 : (options.rehearsalSeedSol ?? 0);
    const engine = new TalonEngine({ seedSol, params: { maxOrderSol: options.maxOrderSol, maxDeploySolPerDay: options.maxDailyBuySol } });
    const venue = new LiveVenue({
      chain,
      send: options.send,
      maxOrderSol: options.maxOrderSol,
      minClaimSol: options.minClaimSol,
      // Once a stop is asked for, an order already on its way is seen through and no other is sent.
      halted: () => this.stopped || Boolean(options.halted?.(mint)),
      volume: options.volume?.(mint),
      log,
    });
    const { brain, intervalSec } = options.brain(mint, home);
    const runtime = new Runtime({
      mode: options.send ? "live" : "paper",
      venue,
      engine,
      brain,
      brainIntervalSec: intervalSec,
      onError: (where, error) => log(`${where} failed: ${error instanceof Error ? error.message : String(error)}`),
    });
    if (saved) runtime.importState(saved, this.now());

    const run: Run = { entry, home, runtime, engine, store, dirty: false, savedAt: this.now(), nextAt: 0, lastTradeAt: saved?.trades.at(-1)?.t ?? null };
    runtime.on((event: RuntimeEvent) => {
      if (event.type !== "tick") run.dirty = true;
      if (event.type === "trade") {
        run.lastTradeAt = event.fill.t;
        const { side, sol, tokens, tier, reason, signature } = event.fill;
        log(`${side.toUpperCase().padEnd(4)} ${sol.toFixed(3)} SOL for ${Math.round(tokens).toLocaleString("en-US")} tokens${tier ? ` (rung ${tier})` : ""}: ${reason}${signature ? ` [${signature}]` : ""}`);
      } else if (event.type === "fees") {
        log(`${event.sol.toFixed(4)} SOL of creator fees`);
      } else if (event.type === "journal") {
        log(`[${event.entry.source}] ${event.entry.note}`);
      }
    });
    if (earlyLamports > 0) runtime.creditFees(earlyLamports / LAMPORTS_PER_SOL);

    this.runs.set(mint, run);
    this.waiting.delete(mint);
    this.askName(entry);
    return run;
  }

  private park(entry: TokenEntry, error: unknown): void {
    const detail = error instanceof Error ? error.message : String(error);
    // The public list says why only when the reason is about the token. A breakdown stays in the log.
    const problem = error instanceof UntradableError ? detail : "cannot be read right now";
    this.waiting.set(entry.mint, { entry, retryAt: this.now() + RETRY_EVERY_MS, problem });
    this.options.log(`${short(entry.mint)}: not traded for now (${detail}). Trying again in a few minutes.`);
  }

  private async retryOne(now: number): Promise<void> {
    for (const [mint, parked] of this.waiting) {
      if (parked.retryAt > now) continue;
      try {
        this.attach(parked.entry, await this.qualify(mint), 0);
        this.options.log(`${short(mint)}: readable again, trading resumes`);
      } catch (error) {
        parked.retryAt = now + RETRY_EVERY_MS;
        parked.problem = error instanceof UntradableError ? error.message : "cannot be read right now";
      }
      return;
    }
  }

  private save(run: Run): void {
    try {
      run.store.save(run.runtime.exportState());
      run.dirty = false;
      run.savedAt = this.now();
    } catch (error) {
      this.options.log(`${short(run.entry.mint)}: could not save state: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Runs jobs one after the other, so a token being connected never cuts into a token being traded. */
  private exclusive<T>(job: () => Promise<T>): Promise<T> {
    const result = this.queue.then(job, job);
    this.queue = result.catch(() => {});
    return result;
  }
}
