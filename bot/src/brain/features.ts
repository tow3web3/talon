import type { Candle } from "../core/brain";
import { RollingHigh } from "../core/rolling";

const MINUTE = 60_000;

/** A turning point of the chart: [time, price, +1 for a high or -1 for a low]. */
export type Swing = [t: number, price: number, kind: 1 | -1];

/** How this token's own dips have behaved, measured the way the engine measures a dip. */
export interface DipStats {
  /** Finished dips in the history: falls at least as deep as the first rung that later recovered. */
  count: number;
  medianDepth: number;
  deepest: number;
  /** Minutes from the start of a dip to its lowest point, median. */
  medianMinutesToLow: number;
  /** Rebound from the lowest point within the following hour, median. */
  medianBounce1h: number;
  /** How many of those dips reached each rung at its current depth, shallowest rung first. */
  reachedRung: number[];
  /** The dip in progress, if there is one. */
  open: { depth: number; minutes: number; minutesSinceLow: number; bounce: number } | null;
}

/**
 * Readings worked out from the raw history before the strategist sees it. A language model
 * is unreliable at arithmetic over hundreds of raw numbers, so everything that can be
 * computed is computed here, by plain code, and handed over as a finished figure.
 */
export interface MarketFeatures {
  historyHours: number;
  /** Where price sits between the 24-hour low (0) and the 24-hour high (1). */
  rangePosition24h: number;
  /** Volatility of the last hour over that of the last 24. Above 1 the market is getting wilder. */
  volRatio: number;
  /** Volume of the last hour over an average hour of the last 24. */
  relVolume1h: number;
  /** Other traders' net buying over their total volume: -1 all selling, +1 all buying. */
  flow: { imbalance15m: number; imbalance1h: number; imbalance4h: number; shift1h: number };
  /** The last turning points of the chart, oldest first. */
  swings: Swing[];
  /** The latest low over the low before it, minus one. Positive means higher lows. */
  lastLowVsPrevious: number | null;
  /** The latest high over the high before it, minus one. Negative means lower highs. */
  lastHighVsPrevious: number | null;
  dips: DipStats;
}

export interface FeatureInput {
  now: number;
  /** One point a minute, oldest first: [time, price]. */
  series: readonly (readonly [number, number])[];
  /** Five-minute candles, oldest first, including the one in progress. */
  candles: readonly Candle[];
  volPerMin: number;
  /** The ladder's rung depths as they stand now, shallowest first. */
  rungDepths: readonly number[];
  /** Window of the high a dip is measured from, in minutes. */
  lookbackMin: number;
}

const MAX_SWINGS = 8;
const FALLBACK_FIRST_RUNG = 0.06;

export function extractFeatures(input: FeatureInput): MarketFeatures {
  const { now, series, candles } = input;
  const price = series[series.length - 1]?.[1] ?? 0;
  const first = series[0]?.[0] ?? now;

  const day = tail(series, 24 * 60);
  let low = Infinity;
  let high = 0;
  for (const [, p] of day) {
    if (p < low) low = p;
    if (p > high) high = p;
  }

  const hourVol = realisedVol(tail(series, 61));
  const dayVol = realisedVol(day);

  const swings = findSwings(series, clamp(2 * input.volPerMin * Math.sqrt(60), 0.03, 0.25));
  const lows = swings.filter((swing) => swing[2] === -1);
  const highs = swings.filter((swing) => swing[2] === 1);

  const lastHour = tail(candles, 12);
  const hoursCovered = (candles.length * 5) / 60;
  const averageHour = hoursCovered > 0 ? sum(tail(candles, 288), 5) / Math.min(24, hoursCovered) : 0;

  return {
    historyHours: Math.max(0, (now - first) / (60 * MINUTE)),
    rangePosition24h: high > low ? clamp((price - low) / (high - low), 0, 1) : 0.5,
    volRatio: series.length >= 120 && dayVol > 0 ? hourVol / dayVol : 1,
    relVolume1h: hoursCovered >= 2 && averageHour > 0 ? sum(lastHour, 5) / averageHour : 1,
    flow: {
      imbalance15m: imbalance(tail(candles, 3)),
      imbalance1h: imbalance(lastHour),
      imbalance4h: imbalance(tail(candles, 48)),
      shift1h: candles.length >= 24 ? imbalance(lastHour) - imbalance(candles.slice(-24, -12)) : 0,
    },
    swings: swings.slice(-MAX_SWINGS),
    lastLowVsPrevious: ratio(lows),
    lastHighVsPrevious: ratio(highs),
    dips: dipStats(input),
  };
}

function tail<T>(list: readonly T[], count: number): readonly T[] {
  return list.length > count ? list.slice(-count) : list;
}

function clamp(value: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, value));
}

function sum(candles: readonly Candle[], column: 5 | 6): number {
  let total = 0;
  for (const candle of candles) total += candle[column];
  return total;
}

function imbalance(candles: readonly Candle[]): number {
  const volume = sum(candles, 5);
  return volume > 0 ? clamp(sum(candles, 6) / volume, -1, 1) : 0;
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/** Standard deviation of the minute-to-minute log returns. */
function realisedVol(points: readonly (readonly [number, number])[]): number {
  let n = 0;
  let total = 0;
  let squares = 0;
  for (let i = 1; i < points.length; i++) {
    const before = points[i - 1]![1];
    const after = points[i]![1];
    if (!(before > 0) || !(after > 0)) continue;
    const r = Math.log(after / before);
    n++;
    total += r;
    squares += r * r;
  }
  if (n < 2) return 0;
  const mean = total / n;
  return Math.sqrt(Math.max(0, squares / n - mean * mean));
}

/** The latest swing of one kind over the one before it, minus one. */
function ratio(swings: Swing[]): number | null {
  const last = swings[swings.length - 1];
  const previous = swings[swings.length - 2];
  return last && previous && previous[1] > 0 ? last[1] / previous[1] - 1 : null;
}

/**
 * Turning points: a high counts once price has fallen `reversal` below it, a low once
 * price has risen `reversal` above it. The move still in progress is not reported.
 */
export function findSwings(series: readonly (readonly [number, number])[], reversal: number): Swing[] {
  const swings: Swing[] = [];
  const start = series[0];
  if (!start) return swings;
  let direction: 1 | -1 | 0 = 0;
  let top = start;
  let bottom = start;
  for (const point of series) {
    const p = point[1];
    if (direction >= 0 && p > top[1]) top = point;
    if (direction <= 0 && p < bottom[1]) bottom = point;
    if (direction >= 0 && p < top[1] * (1 - reversal)) {
      swings.push([top[0], top[1], 1]);
      direction = -1;
      bottom = point;
    } else if (direction <= 0 && p > bottom[1] * (1 + reversal)) {
      swings.push([bottom[0], bottom[1], -1]);
      direction = 1;
      top = point;
    }
  }
  return swings;
}

interface Episode {
  startIndex: number;
  lowIndex: number;
  depth: number;
}

/** Replays the history through the engine's own definition of a dip and measures each one. */
function dipStats({ series, rungDepths, lookbackMin }: FeatureInput): DipStats {
  const enter = rungDepths[0] && rungDepths[0] > 0 ? rungDepths[0] : FALLBACK_FIRST_RUNG;
  const exit = enter * 0.5;
  const high = new RollingHigh(lookbackMin * MINUTE);
  const finished: Episode[] = [];
  let open: Episode | null = null;

  for (let i = 0; i < series.length; i++) {
    const [t, price] = series[i]!;
    if (!(price > 0)) continue;
    high.push(t, price);
    const drawdown = 1 - price / high.value;
    if (!open) {
      if (drawdown >= enter) open = { startIndex: i, lowIndex: i, depth: drawdown };
    } else if (drawdown < exit) {
      finished.push(open);
      open = null;
    } else if (drawdown > open.depth) {
      open.depth = drawdown;
      open.lowIndex = i;
    }
  }

  const minutesBetween = (a: number, b: number) => (series[b]![0] - series[a]![0]) / MINUTE;
  /** Best price in the hour after the low (or up to `until`), over the low, minus one. */
  const bounce = (episode: Episode, until: number) => {
    const [lowT, lowPrice] = series[episode.lowIndex]!;
    let best = lowPrice;
    for (let i = episode.lowIndex + 1; i <= until && series[i]![0] - lowT <= 60 * MINUTE; i++) {
      if (series[i]![1] > best) best = series[i]![1];
    }
    return lowPrice > 0 ? best / lowPrice - 1 : 0;
  };

  const last = series.length - 1;
  return {
    count: finished.length,
    medianDepth: median(finished.map((episode) => episode.depth)),
    deepest: finished.reduce((deepest, episode) => Math.max(deepest, episode.depth), 0),
    medianMinutesToLow: median(finished.map((episode) => minutesBetween(episode.startIndex, episode.lowIndex))),
    medianBounce1h: median(finished.map((episode) => bounce(episode, last))),
    reachedRung: rungDepths.map((depth) => finished.filter((episode) => episode.depth >= depth).length),
    open: open
      ? {
          depth: open.depth,
          minutes: minutesBetween(open.startIndex, last),
          minutesSinceLow: minutesBetween(open.lowIndex, last),
          bounce: bounce(open, last),
        }
      : null,
  };
}
