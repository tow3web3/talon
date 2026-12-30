/** One rung of the dip ladder. */
export interface Tier {
  /**
   * Drawdown from the recent high that triggers this rung, as a fraction (0.09 = 9%), on a
   * token of reference volatility. Wilder tokens stretch every rung, calmer ones tighten them.
   */
  depth: number;
  /** Share of the war chest this rung spends, as a fraction. */
  size: number;
}

/** Fixed rules. Only the operator changes these, never the strategist. */
export interface Params {
  tiers: Tier[];
  /** Window for the "recent high" a dip is measured from. */
  lookbackMin: number;
  /** Minutes of price history required before the engine acts at all. */
  warmupMin: number;
  /** A rung is ready to buy again once drawdown is back under this fraction of its depth. */
  rearmFrac: number;
  /** Shortest wait before the same rung may buy twice. */
  rungCooldownMin: number;

  /** Scale rung depths with realised volatility, so a normal wiggle on a wild day is not a "dip". */
  autoVolScale: boolean;
  /**
   * Volatility (per square-root minute) at which rungs sit at their nominal depth.
   * The default is a token that typically moves about 10% in 12 hours.
   */
  volRefPerMin: number;
  volWindowMin: number;
  volScaleMin: number;
  volScaleMax: number;

  /**
   * Falling-knife guard: armed rungs wait while price is dropping, over the window, by more
   * than `knifeSigmas` times its usual move for that span (and at least `knifeMinDrop`).
   */
  knifeWindowSec: number;
  knifeSigmas: number;
  knifeMinDrop: number;
  /** Longest a rung waits for the fall to slow before buying anyway. */
  knifeMaxWaitSec: number;

  /** Largest price move a single buy slice may cause. */
  maxBuyImpact: number;
  buySliceIntervalSec: number;
  /** At most this share of the chest may be deployed in any rolling 24 hours. */
  maxDeployFracPerDay: number;
  /** Hard ceiling on one buy order, in SOL. Infinity leaves it to the impact limit. */
  maxOrderSol: number;
  /** Hard ceiling on SOL spent on buys in any rolling 24 hours. */
  maxDeploySolPerDay: number;
  /** SOL never spent on buys, kept for transaction fees. */
  reserveSol: number;
  minOrderSol: number;

  /** Sells get faster as profit grows, up to this multiple of the base participation. */
  maxSellBoost: number;
  /** Largest price move a single sell slice may cause. */
  maxSellImpact: number;
  sellSliceIntervalSec: number;
  /** At most this share of the bag may be sold in any rolling hour, or one smallest order if that share is less. */
  maxSellFracPerHour: number;
  /** A sell slice waits until it is worth at least this share of the pool's SOL, unless the hour allows no more. */
  minSellPoolFrac: number;
  /** Sells only happen while price is within `glideBand` of its high over this window. */
  glideLookbackMin: number;
  glideBand: number;

  emaFastMin: number;
  emaSlowMin: number;
}

/** The dials the strategist may turn, each clamped to `TUNABLE_BOUNDS`. */
export interface Tunables {
  /** Multiplies every rung depth. Above 1 waits for deeper dips. */
  depthScale: number;
  /** Multiplies every rung size. */
  sizeScale: number;
  /** Minimum gain over average cost before any sell. */
  minProfit: number;
  /** Share of other traders' net buying the bot sells into. */
  sellParticipation: number;
  pauseBuys: boolean;
  pauseSells: boolean;
}

export const DEFAULT_PARAMS: Params = {
  // Seven rungs. The shallow ones are small and come round often, so the bot is seen at
  // work within the hour. The deep ones are rare and carry most of the money.
  tiers: [
    { depth: 0.02, size: 0.01 },
    { depth: 0.04, size: 0.02 },
    { depth: 0.065, size: 0.05 },
    { depth: 0.1, size: 0.1 },
    { depth: 0.14, size: 0.2 },
    { depth: 0.19, size: 0.32 },
    { depth: 0.25, size: 0.45 },
  ],
  // Four hours: after a fall the reference high comes down with the price, so the ladder
  // goes back to work on the new range instead of staying silent for half a day.
  lookbackMin: 240,
  warmupMin: 15,
  // A rung is ready again once the price has come back a quarter of the way, five minutes
  // later at the soonest: a token that swings is bought on each swing, not once a day.
  rearmFrac: 0.75,
  rungCooldownMin: 5,

  autoVolScale: true,
  volRefPerMin: 0.00373,
  volWindowMin: 120,
  volScaleMin: 0.6,
  volScaleMax: 2,

  knifeWindowSec: 90,
  knifeSigmas: 3,
  knifeMinDrop: 0.015,
  knifeMaxWaitSec: 300,

  maxBuyImpact: 0.015,
  buySliceIntervalSec: 15,
  maxDeployFracPerDay: 0.9,
  maxOrderSol: Infinity,
  maxDeploySolPerDay: Infinity,
  reserveSol: 0.03,
  minOrderSol: 0.01,

  maxSellBoost: 3,
  maxSellImpact: 0.004,
  sellSliceIntervalSec: 30,
  maxSellFracPerHour: 0.2,
  minSellPoolFrac: 0.0003,
  glideLookbackMin: 60,
  glideBand: 0.03,

  emaFastMin: 3,
  emaSlowMin: 15,
};

export const DEFAULT_TUNABLES: Tunables = {
  depthScale: 1,
  sizeScale: 1,
  minProfit: 0.08,
  sellParticipation: 0.15,
  pauseBuys: false,
  pauseSells: false,
};

/** Hard limits on what the strategist can set. Anything outside is clamped, never trusted. */
export const TUNABLE_BOUNDS = {
  depthScale: [0.6, 2.5],
  sizeScale: [0.25, 1.5],
  minProfit: [0.05, 0.75],
  sellParticipation: [0.02, 0.3],
} as const;

type NumericTunable = keyof typeof TUNABLE_BOUNDS;

function clampNumber(value: unknown, [lo, hi]: readonly [number, number], fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.min(hi, Math.max(lo, value)) : fallback;
}

/** Merges a proposed change into the current dials, ignoring anything malformed and clamping the rest. */
export function applyTunables(current: Tunables, proposed: Partial<Record<keyof Tunables, unknown>>): Tunables {
  const next = { ...current };
  for (const key of Object.keys(TUNABLE_BOUNDS) as NumericTunable[]) {
    next[key] = clampNumber(proposed[key], TUNABLE_BOUNDS[key], current[key]);
  }
  if (typeof proposed.pauseBuys === "boolean") next.pauseBuys = proposed.pauseBuys;
  if (typeof proposed.pauseSells === "boolean") next.pauseSells = proposed.pauseSells;
  return next;
}
