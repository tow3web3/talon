import { extractFeatures } from "../brain/features";
import { govern } from "../brain/governor";
import { Ledger, type DecisionView } from "../brain/ledger";
import type { Brain, BrainContext, BrainDecision, Candle, Regime } from "./brain";
import type { EngineState, EngineView, TalonEngine, TierView, Treasury } from "./engine";
import type { Tunables } from "./params";
import type { Execution, FalconStatus, Fill, Mode, Tick, Venue } from "./types";

export interface JournalEntry {
  t: number;
  /** Who wrote it. The site shows this, so a rulebook note is never passed off as Claude's. */
  source: "claude" | "rules" | "system";
  regime: Regime | null;
  note: string;
}

/** The public state, served to the website as JSON. */
export interface Snapshot {
  mode: Mode;
  t: number;
  startedAt: number;
  status: FalconStatus;
  ready: boolean;
  price: number;
  refHigh: number;
  drawdown: number;
  inDip: boolean;
  tiers: TierView[];
  /** One point per minute: [time, price]. */
  series: [number, number][];
  market: { solReserve: number; volume24hSol: number; ret24h: number; volPerMin: number };
  treasury: Treasury & { tokenValueSol: number; unrealizedPnlSol: number; avgCost: number; warChestSol: number };
  regime: Regime | null;
  tunables: Tunables;
  trades: Fill[];
  journal: JournalEntry[];
  /** The strategist's latest decisions, oldest first, each with what happened in the hour after it. */
  decisions: DecisionView[];
}

export type RuntimeEvent =
  | { type: "tick"; t: number; price: number; status: FalconStatus }
  | { type: "trade"; fill: Fill }
  | { type: "fees"; t: number; sol: number }
  | { type: "journal"; entry: JournalEntry };

/** Everything needed to carry on after a restart: the engine's books plus the public history. */
export interface SavedRun {
  engine: EngineState;
  startedAt: number;
  lastTickAt: number;
  series: [number, number][];
  candles: Candle[];
  trades: Fill[];
  journal: JournalEntry[];
  regime: Regime | null;
  lastClaimAt: number | null;
  /** When the strategist last answered, or null if its dials are not in force. */
  lastGoodReviewAt: number | null;
  /** The strategist's decision ledger. Missing in files saved before it existed. */
  decisions?: unknown[];
}

export interface RuntimeOptions {
  mode: Mode;
  venue: Venue;
  engine: TalonEngine;
  brain?: Brain;
  /** Seconds of market time between strategist reviews. */
  brainIntervalSec?: number;
  /** If the strategist has been unreachable this long, its dials are reset to the defaults. */
  brainStaleSec?: number;
  claimIntervalSec?: number;
  onError?: (where: string, error: unknown) => void;
}

const MINUTE = 60_000;
const CANDLE_MS = 5 * MINUTE;
const MAX_SERIES = 2880;
const MAX_CANDLES = 288;
const MAX_TRADES = 80;
const MAX_JOURNAL = 40;
const NOTE_LIMIT = 280;
/** A token shortfall must be seen this many ticks in a row before the books are cut to match. */
const SHORTFALL_TICKS = 3;
/** SOL corrections smaller than this are network fees and rounding, not worth a log line. */
const DRIFT_NOTED_SOL = 0.01;
/** The log says at most this often that the risk limits overrode the strategist. */
const OVERRIDE_NOTE_EVERY_MS = 30 * MINUTE;

/** Runs the loop: observe, claim fees, let the engine decide, execute, let the strategist review. */
export class Runtime {
  private readonly mode: Mode;
  private readonly venue: Venue;
  private readonly engine: TalonEngine;
  private readonly brain?: Brain;
  private readonly brainIntervalMs: number;
  private readonly brainStaleMs: number;
  private readonly claimIntervalMs: number;
  private readonly onError: (where: string, error: unknown) => void;

  private listeners = new Set<(event: RuntimeEvent) => void>();
  private series: [number, number][] = [];
  private candles: Candle[] = [];
  private openCandle: Candle | null = null;
  private trades: Fill[] = [];
  private journal: JournalEntry[] = [];
  private regime: Regime | null = null;
  private lastTick: Tick | null = null;
  private startedAt = 0;
  private lastClaimAt = -Infinity;
  private lastReviewAt = -Infinity;
  private lastGoodReviewAt = -Infinity;
  private reviewing = false;
  /** The strategist has had its first say, or has failed to. Until then the engine places no order. */
  private strategistHeard = false;
  private deepestTierSeen = 0;
  private shortfallTicks = 0;
  private readonly ledger = new Ledger();
  private lastOverrideNoteAt = -Infinity;

  constructor(options: RuntimeOptions) {
    this.mode = options.mode;
    this.venue = options.venue;
    this.engine = options.engine;
    this.brain = options.brain;
    this.brainIntervalMs = (options.brainIntervalSec ?? 300) * 1000;
    this.brainStaleMs = (options.brainStaleSec ?? 1800) * 1000;
    this.claimIntervalMs = (options.claimIntervalSec ?? 600) * 1000;
    this.onError = options.onError ?? (() => {});
  }

  on(listener: (event: RuntimeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** One turn of the loop. Returns false when the venue had nothing new. */
  async step(): Promise<boolean> {
    const tick = await this.venue.nextTick();
    if (!tick) return false;
    if (this.lastTick === null && this.startedAt === 0) this.startedAt = tick.t;
    this.lastTick = tick;
    this.record(tick);
    this.reconcile(tick.t);
    this.ledger.onTick(tick.t, tick.price, this.engine.treasury.realizedPnlSol);

    if (tick.t - this.lastClaimAt >= this.claimIntervalMs) {
      this.lastClaimAt = tick.t;
      try {
        const sol = await this.venue.claimFees();
        if (sol > 0) {
          this.engine.onFees(sol);
          this.emit({ type: "fees", t: tick.t, sol });
        }
      } catch (error) {
        this.onError("claimFees", error);
      }
    }

    // The strategist goes first. A bot that comes out of its warm-up in the middle of a collapse
    // would otherwise buy on its default settings, seconds before being told to stand aside.
    const hold = this.brain !== undefined && !this.strategistHeard;
    for (const order of this.engine.onTick(tick, hold)) {
      let execution: Execution | null = null;
      try {
        execution = order.side === "buy" ? await this.venue.buy(order.amount) : await this.venue.sell(order.amount);
      } catch (error) {
        this.onError(order.side, error);
      }
      if (!execution || !(execution.tokens > 0) || !(execution.sol > 0)) {
        this.engine.onReject(order);
        continue;
      }
      const fill: Fill = {
        t: tick.t,
        side: order.side,
        sol: execution.sol,
        tokens: execution.tokens,
        price: execution.sol / execution.tokens,
        reason: order.reason,
        tier: order.tier,
        signature: execution.signature,
      };
      this.engine.onFill(fill);
      this.ledger.onFill(fill);
      this.trades.push(fill);
      if (this.trades.length > MAX_TRADES) this.trades.shift();
      this.emit({ type: "trade", fill });
    }

    const view = this.engine.view();
    await this.maybeReview(tick, view);
    this.emit({ type: "tick", t: tick.t, price: tick.price, status: view.status });
    return true;
  }

  /** Creator fees that reached the wallet without the bot asking for them: someone else triggered the payout. */
  creditFees(sol: number): void {
    if (!(sol > 0)) return;
    this.engine.onFees(sol);
    this.emit({ type: "fees", t: this.lastTick?.t ?? Date.now(), sol });
  }

  snapshot(): Snapshot {
    const view = this.engine.view();
    const tr = this.engine.treasury;
    const tokenValueSol = tr.tokens * view.price;
    return {
      mode: this.mode,
      t: this.lastTick?.t ?? 0,
      startedAt: this.startedAt,
      status: view.status,
      ready: view.ready,
      price: view.price,
      refHigh: view.refHigh,
      drawdown: view.drawdown,
      inDip: view.inDip,
      tiers: view.tiers,
      series: this.series,
      market: {
        solReserve: this.lastTick?.solReserve ?? 0,
        volume24hSol: this.sumCandles(24 * 60 * MINUTE, 5),
        ret24h: this.returnOver(24 * 60 * MINUTE),
        volPerMin: view.volPerMin,
      },
      treasury: {
        ...tr,
        tokenValueSol,
        unrealizedPnlSol: tokenValueSol - tr.costBasisSol,
        avgCost: view.avgCost,
        warChestSol: view.warChestSol,
      },
      regime: this.regime,
      tunables: view.tunables,
      trades: this.trades,
      journal: this.journal,
      decisions: this.ledger.recent(this.lastTick?.t ?? this.series[this.series.length - 1]?.[0] ?? 0, view.price, 8),
    };
  }

  exportState(): SavedRun {
    const orNull = (t: number) => (Number.isFinite(t) ? t : null);
    return {
      engine: this.engine.exportState(),
      startedAt: this.startedAt,
      lastTickAt: this.lastTick?.t ?? 0,
      series: this.series,
      candles: this.openCandle ? [...this.candles, this.openCandle] : this.candles,
      trades: this.trades,
      journal: this.journal,
      regime: this.regime,
      lastClaimAt: orNull(this.lastClaimAt),
      lastGoodReviewAt: orNull(this.lastGoodReviewAt),
      decisions: this.ledger.export(),
    };
  }

  /** Resumes a saved run. Call before the first step. */
  importState(saved: SavedRun, now: number): void {
    this.series = saved.series.filter((point) => point[0] <= now && point[1] > 0).slice(-MAX_SERIES);
    this.candles = saved.candles.slice(-MAX_CANDLES);
    this.openCandle = null;
    this.trades = saved.trades.slice(-MAX_TRADES);
    this.journal = saved.journal.slice(-MAX_JOURNAL);
    this.startedAt = saved.startedAt;
    this.lastClaimAt = saved.lastClaimAt ?? -Infinity;
    this.engine.restore(saved.engine, this.series, now);
    this.ledger.import(saved.decisions, now);

    // The strategist's dials only stay in force if it answered recently. Otherwise start from the defaults.
    const answeredAt = saved.lastGoodReviewAt ?? -Infinity;
    if (now - answeredAt > this.brainStaleMs) {
      this.engine.resetTunables();
      this.regime = null;
      this.lastGoodReviewAt = -Infinity;
    } else {
      this.regime = saved.regime;
      this.lastGoodReviewAt = answeredAt;
    }
  }

  /** Live trading: bring the books in line with what the wallet really holds. */
  private reconcile(t: number): void {
    const held = this.venue.balances?.();
    if (!held) return;

    const tr = this.engine.treasury;
    const drift = this.engine.syncSol(held.sol);
    if (Math.abs(drift) >= DRIFT_NOTED_SOL) {
      this.log({
        t,
        source: "system",
        regime: null,
        note: `Wallet balance differs from the books by ${drift > 0 ? "+" : ""}${drift.toFixed(3)} SOL. Books corrected to the wallet.`,
      });
    }

    // A single low reading can be a lagging node, so only a shortfall that lasts is acted on.
    const missing = tr.tokens - held.tokens;
    this.shortfallTicks = missing > tr.tokens * 1e-6 ? this.shortfallTicks + 1 : 0;
    if (this.shortfallTicks >= SHORTFALL_TICKS) {
      this.shortfallTicks = 0;
      const lost = this.engine.capTokens(held.tokens);
      this.log({
        t,
        source: "system",
        regime: null,
        note: `The wallet holds ${Math.round(lost).toLocaleString("en-US")} fewer tokens than the books. Books corrected to the wallet.`,
      });
    }
  }

  private emit(event: RuntimeEvent): void {
    for (const listener of this.listeners) listener(event);
  }

  private record(tick: Tick): void {
    const lastPoint = this.series[this.series.length - 1];
    if (!lastPoint || tick.t - lastPoint[0] >= MINUTE) {
      this.series.push([tick.t, tick.price]);
      if (this.series.length > MAX_SERIES) this.series.shift();
    }

    const bucket = Math.floor(tick.t / CANDLE_MS) * CANDLE_MS;
    // After a restart the candle that was open when the run was saved may still be the current one.
    if (!this.openCandle && this.candles[this.candles.length - 1]?.[0] === bucket) this.openCandle = this.candles.pop()!;
    if (!this.openCandle || this.openCandle[0] !== bucket) {
      if (this.openCandle) {
        this.candles.push(this.openCandle);
        if (this.candles.length > MAX_CANDLES) this.candles.shift();
      }
      this.openCandle = [bucket, tick.price, tick.price, tick.price, tick.price, 0, 0];
    }
    const candle = this.openCandle;
    candle[2] = Math.max(candle[2], tick.price);
    candle[3] = Math.min(candle[3], tick.price);
    candle[4] = tick.price;
    candle[5] += tick.volumeSol;
    candle[6] += tick.netFlowSol;
  }

  /** Price change over a trailing window, from the per-minute series. Zero until enough history exists. */
  private returnOver(windowMs: number): number {
    const now = this.lastTick;
    if (!now) return 0;
    const target = now.t - windowMs;
    const first = this.series[0];
    if (!first || first[0] > target) return 0;
    let lo = 0;
    let hi = this.series.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.series[mid]![0] <= target) lo = mid;
      else hi = mid - 1;
    }
    const then = this.series[lo]![1];
    return then > 0 ? now.price / then - 1 : 0;
  }

  private sumCandles(windowMs: number, column: 5 | 6): number {
    const now = this.lastTick?.t ?? 0;
    let total = this.openCandle ? this.openCandle[column] : 0;
    for (let i = this.candles.length - 1; i >= 0; i--) {
      const candle = this.candles[i]!;
      if (candle[0] < now - windowMs) break;
      total += candle[column];
    }
    return total;
  }

  private context(tick: Tick, view: EngineView): BrainContext {
    const tr = this.engine.treasury;
    const dayAgo = tick.t - 24 * 60 * MINUTE;
    let high24h = tick.price;
    for (let i = this.series.length - 1; i >= 0 && this.series[i]![0] >= dayAgo; i--) {
      high24h = Math.max(high24h, this.series[i]![1]);
    }
    return {
      t: tick.t,
      mode: this.mode,
      market: {
        price: tick.price,
        ret5m: this.returnOver(5 * MINUTE),
        ret1h: this.returnOver(60 * MINUTE),
        ret4h: this.returnOver(240 * MINUTE),
        ret24h: this.returnOver(24 * 60 * MINUTE),
        drawdownFrom24hHigh: 1 - tick.price / high24h,
        volPerMin: view.volPerMin,
        volScale: view.volScale,
        trend: view.trend,
        netFlow1hSol: this.sumCandles(60 * MINUTE, 6),
        volume1hSol: this.sumCandles(60 * MINUTE, 5),
        volume24hSol: this.sumCandles(24 * 60 * MINUTE, 5),
        solReserve: tick.solReserve,
      },
      candles: this.candles.slice(-48),
      features: extractFeatures({
        now: tick.t,
        series: this.series,
        candles: this.openCandle ? [...this.candles, this.openCandle] : this.candles,
        volPerMin: view.volPerMin,
        rungDepths: view.tiers.map((tier) => tier.depth),
        lookbackMin: this.engine.params.lookbackMin,
      }),
      treasury: {
        sol: tr.sol,
        warChestSol: view.warChestSol,
        feesClaimedSol: tr.feesClaimedSol,
        realizedPnlSol: tr.realizedPnlSol,
      },
      position: {
        tokens: tr.tokens,
        valueSol: tr.tokens * tick.price,
        avgCost: view.avgCost,
        premium: view.premium,
      },
      dip: { inDip: view.inDip, drawdown: view.drawdown, tiers: view.tiers },
      recentTrades: this.trades.slice(-12),
      tunables: view.tunables,
      history: this.ledger.recent(tick.t, tick.price),
    };
  }

  private async maybeReview(tick: Tick, view: EngineView): Promise<void> {
    if (!this.brain || !view.ready) return;

    // A dip reaching a deeper rung than any since the last review is worth an early look.
    const deepest = view.inDip ? view.tiers.reduce((n, tier, i) => (tier.state !== "idle" ? i + 1 : n), 0) : 0;
    const urgent = deepest >= 3 && deepest > this.deepestTierSeen && tick.t - this.lastReviewAt >= MINUTE;
    const due = tick.t - this.lastReviewAt >= this.brainIntervalMs;

    if (!this.reviewing && (due || urgent)) {
      this.reviewing = true;
      this.lastReviewAt = tick.t;
      this.deepestTierSeen = deepest;
      const context = this.context(tick, view);
      const review = this.brain
        .review(context)
        .then((decision) => {
          if (decision) this.apply(decision, context);
        })
        .catch((error) => this.onError("brain", error))
        .finally(() => {
          this.reviewing = false;
          this.strategistHeard = true;
        });
      if (this.brain.blocking) await review;
    }
    if (!view.inDip) this.deepestTierSeen = 0;

    if (this.lastGoodReviewAt > -Infinity && tick.t - this.lastGoodReviewAt > this.brainStaleMs) {
      this.lastGoodReviewAt = -Infinity;
      this.engine.resetTunables();
      this.regime = null;
      this.log({ t: tick.t, source: "system", regime: null, note: "Strategist unreachable. Running on default settings until it is back." });
    }
  }

  /** Puts a decision in force: through the risk limits, into the engine, onto the ledger and the log. */
  private apply(decision: BrainDecision, context: BrainContext): void {
    const t = context.t;
    const governed = govern(this.engine.tunables, decision, context.market, decision.confidence);
    const dials = this.engine.setTunables(governed.dials);
    this.regime = decision.regime;
    this.lastGoodReviewAt = t;

    const note = typeof decision.note === "string" ? decision.note.trim().slice(0, NOTE_LIMIT) : "";
    if (note) this.log({ t, source: decision.source, regime: decision.regime, note });
    if (governed.stress && t - this.lastOverrideNoteAt >= OVERRIDE_NOTE_EVERY_MS) {
      this.lastOverrideNoteAt = t;
      this.log({
        t,
        source: "system",
        regime: null,
        note: `Risk limits overrode the strategist during ${governed.stress}: ${
          governed.stress === "a sell-off" ? "buys are no larger and no shallower than the default" : "buys are no larger and sells no faster than the default"
        }.`,
      });
    }

    const confidence = decision.confidence;
    this.ledger.record(
      {
        t,
        source: decision.source,
        regime: decision.regime,
        dials,
        confidence: typeof confidence === "number" && Number.isFinite(confidence) ? Math.min(1, Math.max(0, confidence)) : null,
        limited: [...governed.overridden, ...governed.held],
        note,
        price: context.market.price,
        drawdown: context.dip.drawdown,
      },
      this.engine.treasury.realizedPnlSol,
    );
  }

  private log(entry: JournalEntry): void {
    this.journal.push(entry);
    if (this.journal.length > MAX_JOURNAL) this.journal.shift();
    this.emit({ type: "journal", entry });
  }
}
