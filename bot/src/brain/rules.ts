import type { Brain, BrainContext, BrainDecision, Regime } from "../core/brain";
import { DEFAULT_TUNABLES } from "../core/params";
import { STRESS } from "./governor";

const pct = (x: number) => `${Math.abs(x * 100).toFixed(1)}%`;

type Dials = Pick<BrainDecision, "depthScale" | "sizeScale" | "minProfit" | "sellParticipation">;

const SETTINGS: Record<Regime, Dials> = {
  capitulation: { depthScale: 1.5, sizeScale: 0.6, minProfit: 0.08, sellParticipation: 0.15 },
  illiquid: { depthScale: 1.2, sizeScale: 0.5, minProfit: 0.08, sellParticipation: 0.08 },
  uptrend: { depthScale: 0.85, sizeScale: 1, minProfit: 0.08, sellParticipation: 0.21 },
  distribution: { depthScale: 1.25, sizeScale: 0.8, minProfit: 0.07, sellParticipation: 0.18 },
  accumulation: { depthScale: 0.9, sizeScale: 1.15, minProfit: 0.1, sellParticipation: 0.12 },
  ranging: {
    depthScale: DEFAULT_TUNABLES.depthScale,
    sizeScale: DEFAULT_TUNABLES.sizeScale,
    minProfit: DEFAULT_TUNABLES.minProfit,
    sellParticipation: DEFAULT_TUNABLES.sellParticipation,
  },
};

/**
 * A fixed rulebook that stands in for the Claude strategist: in simulations, in the website
 * demo, and whenever no API key is configured. It reads the same context and turns the same
 * dials, with canned sentences built from the numbers it saw.
 */
export class RuleBrain implements Brain {
  readonly blocking = true;
  private regime: Regime | null = null;
  private candidate: Regime | null = null;
  private notedRegime: Regime | null = null;
  private lastNoteAt = -Infinity;

  constructor(private readonly noteEveryMin = 60) {}

  async review(ctx: BrainContext): Promise<BrainDecision> {
    // A new reading has to show up twice in a row before the dials move, so a market sitting
    // on a threshold does not flip them back and forth. A sell-off is the exception: it
    // applies at once.
    const seen = this.classify(ctx);
    if (seen === this.regime) this.candidate = null;
    else if (this.regime === null || seen === "capitulation" || seen === this.candidate) {
      this.regime = seen;
      this.candidate = null;
    } else this.candidate = seen;
    const regime = this.regime ?? seen;

    const speak = regime !== this.notedRegime || ctx.t - this.lastNoteAt >= this.noteEveryMin * 60_000;
    if (speak) {
      this.notedRegime = regime;
      this.lastNoteAt = ctx.t;
    }
    return {
      regime,
      ...SETTINGS[regime],
      pauseBuys: false,
      pauseSells: false,
      note: speak ? this.note(regime, ctx) : "",
      source: "rules",
    };
  }

  private classify({ market: m, position }: BrainContext): Regime {
    if (m.ret1h <= STRESS.ret1h || m.drawdownFrom24hHigh >= STRESS.drawdown24h) return "capitulation";
    if (m.volume1hSol < m.solReserve * STRESS.thinVolumeFrac) return "illiquid";
    if (m.ret4h >= 0.12 && m.trend > 0) return "uptrend";
    if (position.premium >= 0.25 && m.netFlow1hSol < 0 && m.drawdownFrom24hHigh < 0.08) return "distribution";
    if (m.drawdownFrom24hHigh >= 0.12 && m.ret1h > -0.05) return "accumulation";
    return "ranging";
  }

  private note(regime: Regime, { market: m }: BrainContext): string {
    switch (regime) {
      case "capitulation":
        return m.ret1h <= STRESS.ret1h
          ? `Hard sell-off: down ${pct(m.ret1h)} in the last hour. Waiting for deeper dips and buying at 60% size until the fall slows.`
          : `Still ${pct(m.drawdownFrom24hHigh)} under the 24-hour high. Staying careful: deeper dips only, at 60% size.`;
      case "illiquid":
        return "Trading is thin. Smaller buys and slower sells until volume comes back.";
      case "uptrend":
        return `Up ${pct(m.ret4h)} over four hours with buyers in control. Selling a little faster into the climb, and buying shallower dips.`;
      case "distribution":
        return "Price is near its high but sellers have outweighed buyers this hour. Waiting for deeper dips before buying.";
      case "accumulation":
        return `Sitting ${pct(m.drawdownFrom24hHigh)} under the 24-hour high and the selling has cooled. Buying slightly larger and holding out for a bigger climb before selling.`;
      case "ranging":
        return "Quiet range, nothing to chase. Back to default settings.";
    }
  }
}
