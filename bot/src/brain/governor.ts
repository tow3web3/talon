import { applyTunables, DEFAULT_TUNABLES, type Tunables } from "../core/params";

/** When the market counts as under stress. The rulebook strategist reads the same thresholds. */
export const STRESS = {
  /** A fall this large within an hour is a sell-off. */
  ret1h: -0.18,
  /** So is sitting this far under the 24-hour high. */
  drawdown24h: 0.45,
  /** Trading is thin when an hour's volume is under this share of the SOL in the pool. */
  thinVolumeFrac: 0.002,
} as const;

/** How far one review may move a dial toward more risk. Moves toward caution are not limited. */
export const MAX_STEP = {
  depthScale: 0.2,
  sizeScale: 0.2,
  minProfit: 0.03,
  sellParticipation: 0.03,
} as const;

type Dial = keyof typeof MAX_STEP;

/** For each dial, the direction that takes on more risk: -1 when lower is riskier, +1 when higher is. */
const RISKIER: Record<Dial, 1 | -1> = {
  depthScale: -1, // shallower dips get bought
  sizeScale: 1, // bigger buys
  minProfit: -1, // sells start sooner
  sellParticipation: 1, // sells go faster
};

export interface StressReading {
  ret1h: number;
  drawdownFrom24hHigh: number;
  volume1hSol: number;
  solReserve: number;
}

export interface Governed {
  /** The dials to put in force. */
  dials: Tunables;
  /** Dials that moved less than asked, because of the per-review step limit. */
  held: Dial[];
  /** Dials forced back to neutral because the market is under stress. */
  overridden: Dial[];
  /** Which stress condition applied, in words for the public log. */
  stress: "a sell-off" | "thin trading" | null;
}

const EPSILON = 1e-9;

/**
 * Fixed risk limits that sit between the strategist and the engine. Whatever the
 * strategist asks for, by mistake or otherwise:
 *  - every dial stays inside its hard bounds;
 *  - under stress, buys are never shallower or larger than the neutral setting;
 *  - a dial moves toward more risk one limited step per review, half a step when the
 *    strategist's own confidence is low, while a move toward caution applies at once.
 */
export function govern(
  current: Tunables,
  asked: Partial<Record<keyof Tunables, unknown>>,
  market: StressReading,
  confidence: unknown = 1,
): Governed {
  const target = applyTunables(current, asked);
  const overridden: Dial[] = [];
  const held: Dial[] = [];

  const cap = (dial: Dial, limit: number) => {
    const safer = RISKIER[dial] === 1 ? Math.min(target[dial], limit) : Math.max(target[dial], limit);
    if (Math.abs(safer - target[dial]) > EPSILON) {
      target[dial] = safer;
      overridden.push(dial);
    }
  };

  const sellOff = market.ret1h <= STRESS.ret1h || market.drawdownFrom24hHigh >= STRESS.drawdown24h;
  const thin = market.volume1hSol < market.solReserve * STRESS.thinVolumeFrac;
  if (sellOff) {
    cap("depthScale", DEFAULT_TUNABLES.depthScale);
    cap("sizeScale", DEFAULT_TUNABLES.sizeScale);
  }
  if (thin) {
    cap("sizeScale", DEFAULT_TUNABLES.sizeScale);
    cap("sellParticipation", DEFAULT_TUNABLES.sellParticipation);
  }

  const sure = typeof confidence === "number" && Number.isFinite(confidence) ? confidence >= 0.5 : true;
  for (const dial of Object.keys(MAX_STEP) as Dial[]) {
    const step = MAX_STEP[dial] * (sure ? 1 : 0.5);
    const move = (target[dial] - current[dial]) * RISKIER[dial];
    if (move > step + EPSILON) {
      target[dial] = current[dial] + step * RISKIER[dial];
      held.push(dial);
    }
  }

  return { dials: target, held, overridden, stress: overridden.length === 0 ? null : sellOff ? "a sell-off" : "thin trading" };
}
