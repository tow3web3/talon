/** Amounts are in SOL and whole tokens. Timestamps are epoch milliseconds. */

/** One market observation handed to the engine. */
export interface Tick {
  t: number;
  /** SOL per token. */
  price: number;
  solReserve: number;
  tokenReserve: number;
  /** Net SOL that other traders put into the pool since the previous tick (buys minus sells). Excludes our own trades. */
  netFlowSol: number;
  /** Gross SOL volume from other traders since the previous tick. */
  volumeSol: number;
}

export type Side = "buy" | "sell";

/** What the engine wants done. Buy: `amount` is SOL to spend. Sell: `amount` is tokens to sell. */
export interface Order {
  side: Side;
  amount: number;
  reason: string;
  /** 1-based dip tier that funded a buy. */
  tier?: number;
}

/** What a venue reports back after executing an order. */
export interface Execution {
  /** SOL spent (buy) or received after fees (sell). */
  sol: number;
  /** Tokens received (buy) or sold (sell). */
  tokens: number;
  /** Transaction signature, when the order was really sent on-chain. */
  signature?: string;
}

export interface Fill extends Execution {
  t: number;
  side: Side;
  /** Effective SOL per token, fees included. */
  price: number;
  reason: string;
  tier?: number;
}

/**
 * Where the bot observes the market and trades. One implementation per mode:
 * simulated market, paper trading on live data, live on-chain execution.
 */
export interface Venue {
  /** Next market observation, or null if none is available yet. */
  nextTick(): Promise<Tick | null>;
  buy(sol: number): Promise<Execution | null>;
  sell(tokens: number): Promise<Execution | null>;
  /** Claims accrued creator fees and returns the SOL received. */
  claimFees(): Promise<number>;
  /**
   * Live trading only: what the wallet really holds, as of the last tick. The books are
   * corrected to it. Venues that trade pretend money leave this out.
   */
  balances?(): { sol: number; tokens: number } | null;
}

export type FalconStatus = "PERCHED" | "CIRCLING" | "STOOPING" | "SOARING";

export type Mode = "sim" | "paper" | "live";
