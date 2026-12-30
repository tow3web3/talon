import { DEFAULT_PARAMS, DEFAULT_TUNABLES, applyTunables, type Params, type Tunables } from "./params";
import { RollingHigh } from "./rolling";
import type { FalconStatus, Fill, Order, Tick } from "./types";

export interface Treasury {
  sol: number;
  tokens: number;
  /** Total SOL paid for the tokens currently held. */
  costBasisSol: number;
  feesClaimedSol: number;
  realizedPnlSol: number;
  boughtSol: number;
  soldSol: number;
  boughtTokens: number;
  soldTokens: number;
  buys: number;
  sells: number;
}

export type TierState = "idle" | "armed" | "fired";

export interface TierView {
  depth: number;
  size: number;
  state: TierState;
}

export interface EngineView {
  status: FalconStatus;
  ready: boolean;
  price: number;
  /** The recent high that dips are measured from. */
  refHigh: number;
  drawdown: number;
  inDip: boolean;
  tiers: TierView[];
  volPerMin: number;
  volScale: number;
  /** Fast average over slow average, minus one. Positive means rising. */
  trend: number;
  pendingBuySol: number;
  warChestSol: number;
  avgCost: number;
  /** Price over average cost, minus one. Zero when nothing is held. */
  premium: number;
  /** Tokens that could be sold right now at or above their own cost plus the profit margin. */
  sellableTokens: number;
  tunables: Tunables;
}

/** Tokens bought at one price. Sells always take the cheapest lot first. */
export interface Lot {
  /** SOL per token, fees included. */
  cost: number;
  tokens: number;
}

/**
 * What the engine must remember across a restart. Price indicators are not in here:
 * they are rebuilt by replaying the saved price history.
 */
export interface EngineState {
  treasury: Treasury;
  tunables: Tunables;
  lots: Lot[];
  fired: boolean[];
  /** When each rung last bought, or null if it never has. */
  lastFiredAt: (number | null)[];
  pendingBuySol: number;
  pendingTier: number;
  lastBuyAt: number | null;
  lastSellAt: number | null;
  buyLog: { t: number; sol: number }[];
  sellLog: { t: number; tokens: number }[];
}

/** A dip budget left over from before a restart is dropped if the bot was away longer than this. */
const PENDING_KEPT_MS = 10 * 60_000;

const finite = (value: unknown, fallback = 0): number => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
const stamp = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : -Infinity);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/**
 * The trading rules. Deterministic and synchronous: a tick goes in, orders come out.
 *
 * Buying ("the stoop"): a dip is measured from the recent high. Each rung of the ladder
 * buys once when price falls to it, deeper rungs spend a larger share of the chest, and a
 * rung waits for a free fall to slow before it buys. A rung is ready again only after
 * price has recovered at least halfway back from it.
 *
 * Selling ("the soar"): cheapest tokens first, never below what those tokens cost plus a
 * margin, only while price is rising, and only as a fraction of what other traders are
 * net buying, so a sell never outweighs the demand it is sold into.
 *
 * SOL only ever leaves the treasury through a buy.
 */
export class TalonEngine {
  readonly params: Params;
  readonly treasury: Treasury;
  private dials: Tunables;

  private firstT: number | null = null;
  private last: Tick | null = null;
  private readonly dipHigh: RollingHigh;
  private readonly glideHigh: RollingHigh;
  private recent: { t: number; price: number }[] = [];
  private recentHead = 0;
  private minuteMarks: { t: number; log: number }[] = [];
  private emaFast = 0;
  private emaSlow = 0;
  private volPerMin = 0;
  private volScaleNow = 1;

  private readonly fired: boolean[];
  private readonly armedAt: (number | null)[];
  private readonly lastFiredAt: number[];
  private pendingBuySol = 0;
  private pendingTier = 0;
  private sellCredit = 0;
  private lastBuyAt = -Infinity;
  private lastSellAt = -Infinity;
  private buyLog: { t: number; sol: number }[] = [];
  private sellLog: { t: number; tokens: number }[] = [];
  private lots: Lot[] = [];

  constructor(options: { params?: Partial<Params>; tunables?: Partial<Tunables>; seedSol?: number } = {}) {
    this.params = { ...DEFAULT_PARAMS, ...options.params };
    this.dials = applyTunables(DEFAULT_TUNABLES, options.tunables ?? {});
    this.treasury = {
      sol: options.seedSol ?? 0,
      tokens: 0,
      costBasisSol: 0,
      feesClaimedSol: 0,
      realizedPnlSol: 0,
      boughtSol: 0,
      soldSol: 0,
      boughtTokens: 0,
      soldTokens: 0,
      buys: 0,
      sells: 0,
    };
    this.dipHigh = new RollingHigh(this.params.lookbackMin * MINUTE);
    this.glideHigh = new RollingHigh(this.params.glideLookbackMin * MINUTE);
    this.fired = this.params.tiers.map(() => false);
    this.armedAt = this.params.tiers.map(() => null);
    this.lastFiredAt = this.params.tiers.map(() => -Infinity);
  }

  get tunables(): Tunables {
    return { ...this.dials };
  }

  /** Applies a strategist proposal. Out-of-range values are clamped, malformed ones ignored. */
  setTunables(proposed: Partial<Record<keyof Tunables, unknown>>): Tunables {
    this.dials = applyTunables(this.dials, proposed);
    return this.tunables;
  }

  resetTunables(): void {
    this.dials = { ...DEFAULT_TUNABLES };
  }

  onFees(sol: number): void {
    if (!(sol > 0)) return;
    this.treasury.sol += sol;
    this.treasury.feesClaimedSol += sol;
  }

  /** `hold`: take the tick in, but place no order and leave the ladder as it is. */
  onTick(tick: Tick, hold = false): Order[] {
    this.ingest(tick);
    if (hold || !this.ready(tick.t)) return [];
    this.updateLadder(tick);
    const orders: Order[] = [];
    const buy = this.nextBuySlice(tick);
    if (buy) orders.push(buy);
    const sell = this.nextSellSlice(tick);
    if (sell) orders.push(sell);
    return orders;
  }

  onFill(fill: Fill): void {
    const tr = this.treasury;
    if (fill.side === "buy") {
      tr.sol -= fill.sol;
      tr.tokens += fill.tokens;
      tr.costBasisSol += fill.sol;
      tr.boughtSol += fill.sol;
      tr.boughtTokens += fill.tokens;
      tr.buys += 1;
      this.buyLog.push({ t: fill.t, sol: fill.sol });
      this.addLot(fill.sol / fill.tokens, fill.tokens);
    } else {
      const sold = Math.min(fill.tokens, tr.tokens);
      const cost = this.takeCheapest(sold);
      tr.realizedPnlSol += fill.sol - cost;
      tr.costBasisSol -= cost;
      tr.tokens -= sold;
      tr.sol += fill.sol;
      tr.soldSol += fill.sol;
      tr.soldTokens += sold;
      tr.sells += 1;
      this.sellLog.push({ t: fill.t, tokens: sold });
      if (this.lots.length === 0) {
        tr.tokens = 0;
        tr.costBasisSol = 0;
      }
    }
  }

  /** The venue could not execute. A failed buy keeps its budget so the next slice retries. */
  onReject(order: Order): void {
    if (order.side === "buy") this.pendingBuySol += order.amount;
  }

  /**
   * Live trading: the wallet's SOL balance is the truth, whatever the books say.
   * Returns the correction applied (network fees, rent, deposits made by hand).
   */
  syncSol(sol: number): number {
    if (!(sol >= 0)) return 0;
    const drift = sol - this.treasury.sol;
    this.treasury.sol = sol;
    return drift;
  }

  /**
   * The books can never hold more tokens than the wallet does. Shrinks every lot by the
   * same share when tokens have left the wallet, and returns how many were written off.
   */
  capTokens(available: number): number {
    const tr = this.treasury;
    if (!(available >= 0) || available >= tr.tokens) return 0;
    const lost = tr.tokens - available;
    const keep = tr.tokens > 0 ? available / tr.tokens : 0;
    for (const lot of this.lots) lot.tokens *= keep;
    this.lots = this.lots.filter((lot) => lot.tokens > 1e-9);
    tr.costBasisSol *= keep;
    tr.tokens = available;
    if (this.lots.length === 0) {
      tr.tokens = 0;
      tr.costBasisSol = 0;
    }
    return lost;
  }

  exportState(): EngineState {
    const orNull = (t: number) => (Number.isFinite(t) ? t : null);
    return {
      treasury: { ...this.treasury },
      tunables: this.tunables,
      lots: this.lots.map((lot) => ({ ...lot })),
      fired: [...this.fired],
      lastFiredAt: this.lastFiredAt.map(orNull),
      pendingBuySol: this.pendingBuySol,
      pendingTier: this.pendingTier,
      lastBuyAt: orNull(this.lastBuyAt),
      lastSellAt: orNull(this.lastSellAt),
      buyLog: this.buyLog.map((entry) => ({ ...entry })),
      sellLog: this.sellLog.map((entry) => ({ ...entry })),
    };
  }

  /**
   * Picks up where a previous run stopped. `history` is the saved price series, oldest first:
   * replaying it rebuilds the recent high, the averages and the volatility reading, so the
   * engine does not need a fresh warm-up. Rungs that were waiting to buy start waiting again
   * from the first new price.
   */
  restore(state: EngineState, history: readonly (readonly [number, number])[], now: number): void {
    const tr = this.treasury;
    for (const key of Object.keys(tr) as (keyof Treasury)[]) tr[key] = finite(state.treasury?.[key]);
    this.dials = applyTunables(DEFAULT_TUNABLES, state.tunables ?? {});

    this.lots = (state.lots ?? [])
      .filter((lot) => finite(lot?.cost) > 0 && finite(lot?.tokens) > 0)
      .map((lot) => ({ cost: lot.cost, tokens: lot.tokens }))
      .sort((a, b) => a.cost - b.cost);
    // The lots are the books: totals follow them, not the other way round.
    tr.tokens = this.lots.reduce((sum, lot) => sum + lot.tokens, 0);
    tr.costBasisSol = this.lots.reduce((sum, lot) => sum + lot.tokens * lot.cost, 0);

    const rungs = this.params.tiers.length;
    const sameLadder = state.fired?.length === rungs && state.lastFiredAt?.length === rungs;
    for (let i = 0; i < rungs; i++) {
      this.fired[i] = sameLadder ? state.fired[i] === true : false;
      this.lastFiredAt[i] = sameLadder ? stamp(state.lastFiredAt[i]) : -Infinity;
      this.armedAt[i] = null;
    }

    this.lastBuyAt = stamp(state.lastBuyAt);
    this.lastSellAt = stamp(state.lastSellAt);
    this.buyLog = (state.buyLog ?? []).filter((entry) => finite(entry?.sol) > 0).map((entry) => ({ t: entry.t, sol: entry.sol }));
    this.sellLog = (state.sellLog ?? []).filter((entry) => finite(entry?.tokens) > 0).map((entry) => ({ t: entry.t, tokens: entry.tokens }));

    const lastSeen = history.length > 0 ? history[history.length - 1]![0] : -Infinity;
    const fresh = now - lastSeen <= PENDING_KEPT_MS;
    this.pendingBuySol = fresh ? Math.max(0, finite(state.pendingBuySol)) : 0;
    this.pendingTier = fresh ? finite(state.pendingTier) : 0;
    this.sellCredit = 0;

    for (const [t, price] of history) {
      if (price > 0) this.ingest({ t, price, solReserve: 0, tokenReserve: 0, netFlowSol: 0, volumeSol: 0 });
    }
  }

  view(): EngineView {
    const price = this.last?.price ?? 0;
    const refHigh = this.dipHigh.value;
    const tr = this.treasury;
    const avgCost = tr.tokens > 0 ? tr.costBasisSol / tr.tokens : 0;
    const depths = this.effectiveDepths();
    return {
      status: this.status(),
      ready: this.last !== null && this.ready(this.last.t),
      price,
      refHigh,
      drawdown: refHigh > 0 ? Math.max(0, 1 - price / refHigh) : 0,
      inDip: this.inDip(),
      tiers: this.params.tiers.map((tier, i) => ({
        depth: depths[i]!,
        size: Math.min(1, tier.size * this.dials.sizeScale),
        state: this.fired[i] ? "fired" : this.armedAt[i] != null ? "armed" : "idle",
      })),
      volPerMin: this.volPerMin,
      volScale: this.volScaleNow,
      trend: this.emaSlow > 0 ? this.emaFast / this.emaSlow - 1 : 0,
      pendingBuySol: this.pendingBuySol,
      warChestSol: this.warChest(),
      avgCost,
      premium: avgCost > 0 ? price / avgCost - 1 : 0,
      sellableTokens: this.sellable(price).tokens,
      tunables: this.tunables,
    };
  }

  private inDip(): boolean {
    return this.fired.some(Boolean) || this.armedAt.some((at) => at != null);
  }

  private status(): FalconStatus {
    const t = this.last?.t ?? 0;
    if (this.pendingBuySol > 0 || t - this.lastBuyAt < MINUTE) return "STOOPING";
    if (this.armedAt.some((at) => at != null)) return "CIRCLING";
    if (this.sellCredit > 0 || t - this.lastSellAt < 2 * MINUTE) return "SOARING";
    return "PERCHED";
  }

  private ready(t: number): boolean {
    return this.firstT !== null && t - this.firstT >= this.params.warmupMin * MINUTE;
  }

  private ingest(tick: Tick): void {
    const { t, price } = tick;
    const p = this.params;

    if (this.firstT === null || this.last === null) {
      this.firstT = t;
      this.emaFast = price;
      this.emaSlow = price;
    } else {
      const dtMin = Math.max(0, (t - this.last.t) / MINUTE);
      this.emaFast += (1 - Math.exp(-dtMin / p.emaFastMin)) * (price - this.emaFast);
      this.emaSlow += (1 - Math.exp(-dtMin / p.emaSlowMin)) * (price - this.emaSlow);
    }

    this.dipHigh.push(t, price);
    this.glideHigh.push(t, price);

    // Keep one sample at or before the window start so the full window is always measurable.
    this.recent.push({ t, price });
    const recentCutoff = t - p.knifeWindowSec * 1000;
    while (this.recentHead + 1 < this.recent.length && this.recent[this.recentHead + 1]!.t <= recentCutoff) this.recentHead++;
    if (this.recentHead > 512) {
      this.recent = this.recent.slice(this.recentHead);
      this.recentHead = 0;
    }

    const lastMark = this.minuteMarks[this.minuteMarks.length - 1];
    if (!lastMark || t - lastMark.t >= MINUTE) {
      this.minuteMarks.push({ t, log: Math.log(price) });
      if (this.minuteMarks.length > p.volWindowMin + 1) this.minuteMarks.shift();
      this.updateVolatility();
    }

    this.last = tick;
  }

  private updateVolatility(): void {
    const marks = this.minuteMarks;
    const p = this.params;
    if (marks.length < 11) {
      this.volPerMin = 0;
      this.volScaleNow = 1;
      return;
    }
    let sumSquares = 0;
    for (let i = 1; i < marks.length; i++) sumSquares += (marks[i]!.log - marks[i - 1]!.log) ** 2;
    const minutes = (marks[marks.length - 1]!.t - marks[0]!.t) / MINUTE;
    this.volPerMin = Math.sqrt(sumSquares / minutes);
    this.volScaleNow = p.autoVolScale
      ? Math.min(p.volScaleMax, Math.max(p.volScaleMin, this.volPerMin / p.volRefPerMin))
      : 1;
  }

  /** Price change over the knife-guard window. */
  private shortReturn(price: number): number {
    const then = this.recent[this.recentHead];
    return then && then.price > 0 ? price / then.price - 1 : 0;
  }

  private effectiveDepths(): number[] {
    const scale = this.dials.depthScale * this.volScaleNow;
    return this.params.tiers.map((tier) => Math.min(0.9, tier.depth * scale));
  }

  /** SOL free to commit: the balance minus the fee reserve and budget already promised to a dip. */
  private warChest(): number {
    return Math.max(0, this.treasury.sol - this.params.reserveSol - this.pendingBuySol);
  }

  private updateLadder(tick: Tick): void {
    const { t, price } = tick;
    const p = this.params;

    if (this.dials.pauseBuys) {
      this.armedAt.fill(null);
      this.pendingBuySol = 0;
      return;
    }

    const drawdown = 1 - price / this.dipHigh.value;
    const depths = this.effectiveDepths();
    const usualMove = this.volPerMin * Math.sqrt(p.knifeWindowSec / 60);
    const falling = this.shortReturn(price) <= -Math.max(p.knifeMinDrop, p.knifeSigmas * usualMove);

    for (let i = 0; i < depths.length; i++) {
      const depth = depths[i]!;
      if (this.fired[i]) {
        if (drawdown < depth * p.rearmFrac) this.fired[i] = false;
        continue;
      }
      if (this.armedAt[i] == null) {
        if (drawdown < depth || t - this.lastFiredAt[i]! < p.rungCooldownMin * MINUTE) continue;
        this.armedAt[i] = t;
      } else if (drawdown < depth * 0.6) {
        // Price bounced most of the way back before we bought: this rung's dip is gone.
        this.armedAt[i] = null;
        continue;
      }
      if (!falling || t - this.armedAt[i]! >= p.knifeMaxWaitSec * 1000) this.fireTier(i, t);
    }

    // The dip closed before the whole budget was spent: keep the rest for the next one.
    if (drawdown < depths[0]! * p.rearmFrac) this.pendingBuySol = 0;
  }

  private fireTier(index: number, t: number): void {
    const p = this.params;
    const tr = this.treasury;
    const chest = this.warChest();
    // Nothing to spend yet: the rung stays armed, so fees that arrive while the dip lasts still buy it.
    if (chest < p.minOrderSol) return;

    this.fired[index] = true;
    this.armedAt[index] = null;
    this.lastFiredAt[index] = t;

    // A young treasury: when a rung's share is smaller than the smallest order worth sending,
    // it spends that smallest order, so the ladder acts from the first fees on.
    let budget = Math.max(chest * Math.min(1, p.tiers[index]!.size * this.dials.sizeScale), Math.min(p.minOrderSol, chest));
    const boughtToday = this.sumSince(this.buyLog, t - DAY, (e) => e.sol);
    const dailyRoom = p.maxDeployFracPerDay * (tr.sol + boughtToday) - boughtToday - this.pendingBuySol;
    budget = Math.min(budget, dailyRoom, p.maxDeploySolPerDay - boughtToday - this.pendingBuySol);
    if (budget < p.minOrderSol) return;

    this.pendingBuySol += budget;
    this.pendingTier = index + 1;
  }

  private nextBuySlice(tick: Tick): Order | null {
    const p = this.params;
    if (this.pendingBuySol < p.minOrderSol) {
      this.pendingBuySol = 0;
      return null;
    }
    if (tick.t - this.lastBuyAt < p.buySliceIntervalSec * 1000) return null;

    const impactCap = tick.solReserve * (Math.sqrt(1 + p.maxBuyImpact) - 1);
    const slice = Math.min(this.pendingBuySol, impactCap, this.treasury.sol - p.reserveSol, p.maxOrderSol);
    if (slice < p.minOrderSol) return null;

    this.pendingBuySol -= slice;
    this.lastBuyAt = tick.t;
    const drawdown = 1 - tick.price / this.dipHigh.value;
    return {
      side: "buy",
      amount: slice,
      tier: this.pendingTier,
      reason: `Dip of ${(drawdown * 100).toFixed(1)}% from the high`,
    };
  }

  private nextSellSlice(tick: Tick): Order | null {
    const p = this.params;
    const { t, price } = tick;

    const rising = this.emaFast >= this.emaSlow && price >= this.glideHigh.value * (1 - p.glideBand);
    const sellable = rising && !this.dials.pauseSells && this.pendingBuySol === 0 ? this.sellable(price) : null;
    if (!sellable || sellable.tokens * price < p.minOrderSol) {
      this.sellCredit = 0;
      return null;
    }

    // Credit grows with other traders' net buying and shrinks when they sell,
    // so over time the bot sells no more than its share of real demand.
    const gain = price / sellable.cheapest - 1;
    const boost = Math.min(p.maxSellBoost, Math.max(1, gain / this.dials.minProfit));
    const impactCap = tick.solReserve * (1 - Math.sqrt(1 - p.maxSellImpact));
    this.sellCredit = Math.max(0, this.sellCredit + this.dials.sellParticipation * boost * tick.netFlowSol);
    this.sellCredit = Math.min(this.sellCredit, impactCap * 3);
    if (t - this.lastSellAt < p.sellSliceIntervalSec * 1000) return null;

    const tr = this.treasury;
    const soldThisHour = this.sumSince(this.sellLog, t - HOUR, (e) => e.tokens);
    // A share of the holdings per hour. Small holdings would never reach the smallest order
    // that way, so an hour with no sale yet always has room for one smallest order.
    const share = p.maxSellFracPerHour * (tr.tokens + soldThisHour) - soldThisHour;
    const smallest = (p.minOrderSol / price) * (1 + 1e-9);
    const hourlyRoom = soldThisHour === 0 ? Math.max(share, smallest) : share;
    const tokens = Math.min(Math.min(this.sellCredit, impactCap) / price, hourlyRoom, sellable.tokens);
    // Wait until the slice is worth a transaction, unless waiting cannot make it any bigger:
    // it is everything left to sell, or everything this hour allows.
    const worthIt = Math.max(p.minOrderSol, tick.solReserve * p.minSellPoolFrac);
    const full = tokens >= sellable.tokens || tokens >= hourlyRoom;
    if (tokens * price < p.minOrderSol || (tokens * price < worthIt && !full)) return null;

    this.sellCredit -= tokens * price;
    this.lastSellAt = t;
    return {
      side: "sell",
      amount: tokens,
      reason: `Into strength, ${(gain * 100).toFixed(0)}% over cost`,
    };
  }

  /** Tokens whose own cost plus the profit margin is at or below this price. */
  private sellable(price: number): { tokens: number; cheapest: number } {
    const ceiling = price / (1 + this.dials.minProfit);
    let tokens = 0;
    for (const lot of this.lots) {
      if (lot.cost > ceiling) break;
      tokens += lot.tokens;
    }
    return { tokens, cheapest: this.lots[0]?.cost ?? 0 };
  }

  /** Lots stay sorted by cost. A new lot within half a percent of a neighbour is merged into it. */
  private addLot(cost: number, tokens: number): void {
    const lots = this.lots;
    let i = 0;
    while (i < lots.length && lots[i]!.cost < cost) i++;
    for (const j of [i - 1, i]) {
      const near = lots[j];
      if (near && Math.abs(near.cost / cost - 1) < 0.005) {
        near.cost = (near.cost * near.tokens + cost * tokens) / (near.tokens + tokens);
        near.tokens += tokens;
        return;
      }
    }
    lots.splice(i, 0, { cost, tokens });
  }

  /** Removes tokens from the cheapest lots and returns what they cost. */
  private takeCheapest(tokens: number): number {
    let remaining = tokens;
    let cost = 0;
    while (remaining > 0 && this.lots.length > 0) {
      const lot = this.lots[0]!;
      const take = Math.min(lot.tokens, remaining);
      cost += take * lot.cost;
      lot.tokens -= take;
      remaining -= take;
      if (lot.tokens <= 1e-9) this.lots.shift();
    }
    return cost;
  }

  /** Sums a time-ordered log over a trailing window, dropping entries that fell out of it. */
  private sumSince<T extends { t: number }>(log: T[], since: number, value: (entry: T) => number): number {
    while (log.length > 0 && log[0]!.t < since) log.shift();
    let total = 0;
    for (const entry of log) total += value(entry);
    return total;
  }
}
