import type { MarketFeatures } from "../brain/features";
import type { DecisionView } from "../brain/ledger";
import type { TierView } from "./engine";
import type { Tunables } from "./params";
import type { Fill, Mode } from "./types";

/** Five-minute candle: [start, open, high, low, close, volume in SOL, net flow in SOL]. */
export type Candle = [t: number, open: number, high: number, low: number, close: number, volumeSol: number, netFlowSol: number];

/**
 * Everything the strategist sees. No text from the outside world reaches the model: only
 * numbers measured by the bot, and the notes the strategist itself wrote earlier.
 */
export interface BrainContext {
  t: number;
  mode: Mode;
  market: {
    price: number;
    ret5m: number;
    ret1h: number;
    ret4h: number;
    ret24h: number;
    drawdownFrom24hHigh: number;
    volPerMin: number;
    volScale: number;
    trend: number;
    netFlow1hSol: number;
    volume1hSol: number;
    volume24hSol: number;
    solReserve: number;
  };
  candles: Candle[];
  /** Readings computed from the history: flow, volatility, chart structure, how past dips behaved. */
  features: MarketFeatures;
  treasury: {
    sol: number;
    warChestSol: number;
    feesClaimedSol: number;
    realizedPnlSol: number;
  };
  position: {
    tokens: number;
    valueSol: number;
    avgCost: number;
    premium: number;
  };
  dip: {
    inDip: boolean;
    drawdown: number;
    tiers: TierView[];
  };
  recentTrades: Fill[];
  tunables: Tunables;
  /** The strategist's own recent decisions, oldest first, each with what followed it. */
  history: DecisionView[];
}

export type Regime = "accumulation" | "uptrend" | "distribution" | "capitulation" | "illiquid" | "ranging";

export interface BrainDecision {
  regime: Regime;
  depthScale: number;
  sizeScale: number;
  minProfit: number;
  sellParticipation: number;
  pauseBuys: boolean;
  pauseSells: boolean;
  /** How strongly the data supports the reading, 0 to 1. Left out means fully confident. */
  confidence?: number;
  /** One or two plain sentences for the public log. Empty to stay silent. */
  note: string;
  source: "claude" | "rules";
}

export interface Brain {
  /** True when a review is instant and the loop should wait for it (keeps simulations reproducible). */
  readonly blocking: boolean;
  /** Returns null when no decision could be made; the engine then keeps its current dials. */
  review(context: BrainContext): Promise<BrainDecision | null>;
}
