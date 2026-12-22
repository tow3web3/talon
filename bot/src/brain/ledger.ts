import type { Regime } from "../core/brain";
import type { Tunables } from "../core/params";
import type { Fill } from "../core/types";

const MINUTE = 60_000;

/** What the market and the bot did in the window after a decision. */
export interface Outcome {
  minutes: number;
  /** Price change over the window. */
  ret: number;
  /** Best and worst price reached in the window, against the price at the decision. */
  maxUp: number;
  maxDown: number;
  buys: number;
  buySol: number;
  /** Price at the end of the window over the average price paid in it, minus one. Null without buys. */
  buysVsEnd: number | null;
  sells: number;
  sellSol: number;
  /** Profit locked in by the window's sells. */
  realizedSol: number;
}

/** One strategist decision and, once enough time has passed, what followed it. */
export interface Decision {
  t: number;
  source: "claude" | "rules";
  regime: Regime;
  /** The dials put in force, after the risk limits. */
  dials: Tunables;
  confidence: number | null;
  /** Dials the risk limits held back or overrode. */
  limited: string[];
  note: string;
  price: number;
  drawdown: number;
  outcome: Outcome | null;
}

/** The form a decision takes when it is handed back to the strategist or published. */
export interface DecisionView extends Decision {
  minutesAgo: number;
  /** Price change since the decision, for decisions still being measured. */
  retSoFar: number | null;
}

interface Tracking {
  high: number;
  low: number;
  buys: number;
  buySol: number;
  buyTokens: number;
  sells: number;
  sellSol: number;
  realizedAtStart: number;
}

interface Entry extends Decision {
  tracking?: Tracking;
}

export interface LedgerOptions {
  /** How long after a decision its outcome is measured. */
  horizonMin?: number;
  /** An unchanged decision is recorded again after this long, so quiet stretches are graded too. */
  heartbeatMin?: number;
  keep?: number;
}

/**
 * The strategist's memory. Each call to the model is stateless, so without this it would
 * meet every market as a stranger. The ledger writes down each change of mind and, an hour
 * later, what price and the bot's own trades did next. The latest entries go back into the
 * next request, so the model reads its own record before it decides again.
 */
export class Ledger {
  private entries: Entry[] = [];
  private readonly horizonMs: number;
  private readonly heartbeatMs: number;
  private readonly keep: number;

  constructor(options: LedgerOptions = {}) {
    this.horizonMs = (options.horizonMin ?? 60) * MINUTE;
    this.heartbeatMs = (options.heartbeatMin ?? 30) * MINUTE;
    this.keep = options.keep ?? 24;
  }

  /**
   * Writes a decision down if it changed the regime or a dial, or if the last entry is old.
   * `realizedSol` is the treasury's lifetime realised profit at this moment.
   */
  record(decision: Omit<Decision, "outcome">, realizedSol: number): boolean {
    const last = this.entries[this.entries.length - 1];
    if (last && decision.t - last.t < this.heartbeatMs && sameCall(last, decision)) return false;
    this.entries.push({
      ...decision,
      dials: { ...decision.dials },
      limited: [...decision.limited],
      outcome: null,
      tracking: {
        high: decision.price,
        low: decision.price,
        buys: 0,
        buySol: 0,
        buyTokens: 0,
        sells: 0,
        sellSol: 0,
        realizedAtStart: realizedSol,
      },
    });
    if (this.entries.length > this.keep) this.entries.shift();
    return true;
  }

  /** Follows price for every decision still being measured, and grades those whose window has closed. */
  onTick(t: number, price: number, realizedSol: number): void {
    for (const entry of this.entries) {
      const tracking = entry.tracking;
      if (!tracking) continue;
      if (price > tracking.high) tracking.high = price;
      if (price < tracking.low) tracking.low = price;
      if (t - entry.t < this.horizonMs) continue;
      entry.outcome = {
        minutes: Math.round((t - entry.t) / MINUTE),
        ret: entry.price > 0 ? price / entry.price - 1 : 0,
        maxUp: entry.price > 0 ? tracking.high / entry.price - 1 : 0,
        maxDown: entry.price > 0 ? tracking.low / entry.price - 1 : 0,
        buys: tracking.buys,
        buySol: tracking.buySol,
        buysVsEnd: tracking.buyTokens > 0 ? price / (tracking.buySol / tracking.buyTokens) - 1 : null,
        sells: tracking.sells,
        sellSol: tracking.sellSol,
        realizedSol: realizedSol - tracking.realizedAtStart,
      };
      delete entry.tracking;
    }
  }

  /** Counts a trade toward every decision whose window is still open. */
  onFill(fill: Fill): void {
    for (const entry of this.entries) {
      const tracking = entry.tracking;
      if (!tracking || fill.t < entry.t) continue;
      if (fill.side === "buy") {
        tracking.buys++;
        tracking.buySol += fill.sol;
        tracking.buyTokens += fill.tokens;
      } else {
        tracking.sells++;
        tracking.sellSol += fill.sol;
      }
    }
  }

  /** The latest decisions, oldest first. */
  recent(now: number, price: number, count = 10): DecisionView[] {
    return this.entries.slice(-count).map(({ tracking, ...decision }) => ({
      ...decision,
      minutesAgo: Math.round((now - decision.t) / MINUTE),
      retSoFar: tracking && decision.price > 0 && price > 0 ? price / decision.price - 1 : null,
    }));
  }

  /** Everything, including windows still open, for the state file. */
  export(): unknown[] {
    return this.entries;
  }

  /**
   * Restores a saved ledger. A window that should have closed while the bot was down is
   * dropped ungraded: nobody was watching the price for part of it.
   */
  import(saved: unknown, now: number): void {
    this.entries = [];
    if (!Array.isArray(saved)) return;
    for (const entry of saved as Entry[]) {
      if (!entry || typeof entry.t !== "number" || !entry.dials || entry.t > now) continue;
      if (entry.tracking && now - entry.t >= this.horizonMs) continue;
      this.entries.push(entry);
    }
    this.entries = this.entries.slice(-this.keep);
  }
}

function sameCall(a: Decision, b: Omit<Decision, "outcome">): boolean {
  const close = (x: number, y: number) => Math.abs(x - y) < 0.005;
  return (
    a.regime === b.regime &&
    close(a.dials.depthScale, b.dials.depthScale) &&
    close(a.dials.sizeScale, b.dials.sizeScale) &&
    close(a.dials.minProfit, b.dials.minProfit) &&
    close(a.dials.sellParticipation, b.dials.sellParticipation) &&
    a.dials.pauseBuys === b.dials.pauseBuys &&
    a.dials.pauseSells === b.dials.pauseSells
  );
}
