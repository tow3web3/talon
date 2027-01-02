/**
 * Draws the website's comparison figures: the same simulated market run twice, once with a
 * buyback on a timer and once with talon.
 *
 *   npm run figure            picks the market closest to the average result and writes,
 *                             in web/:
 *                             figure-timer-bought.svg, figure-talon-bought.svg: the SOL each
 *                               bot spent on buys over the week, as a running total, on one
 *                               scale
 *                             figure-timer-wallet.svg, figure-talon-wallet.svg: the SOL each
 *                               bot had in hand over the same week
 *                             figure-trades.svg: three days of the price under each bot, with
 *                               every trade of both marked where it happened
 *                             figure-fall.svg: the two price lines over the deepest fall
 *                             figure-timer.svg, figure-talon.svg: those three days for one
 *                               bot at a time, with the hours far under the high shaded (the
 *                               README's pictures)
 *   npm run figure -- 12      draws market number 12 instead
 *
 * Each market runs for a week, and the printed figures cover all of it, the same runs as
 * `npm run compare -- 7 24`. The market is synthetic: this shows what the rules do, not what
 * a real token will do. Every picture draws what a run did: none of them is drawn by hand.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RollingHigh } from "./core/rolling";
import { FallTracker } from "./sim/falls";
import { SimMarket } from "./sim/market";
import { createSim } from "./sim/run";

const HOUR = 3_600_000;
const RUN_HOURS = 7 * 24;
/** The first day is never shown: both strategies start it with no fees in hand. */
const SKIP_HOURS = 24;
const SHOWN_HOURS = 72;
/** The close-up of the fall: this long before its lowest point, and this long after. */
const FALL_BEFORE_HOURS = 3;
const FALL_AFTER_HOURS = 4;
const SEEDS = 24;
/** Slices of one order, seconds apart, are drawn as one mark. */
const MERGE_MS = 5 * 60_000;

/** A fall has begun once the price is this far under its 12-hour high, and is over once it is back within the second figure. */
const FALL_BEGINS = 0.1;
const FALL_ENDS = 0.05;
/** The price is far under its high from here on: the same line `FallTracker` draws for the printed figures. */
const FAR_UNDER = 0.2;
/** One point of a run's path stands for this long. */
const SAMPLE_MS = 5 * 60_000;
/** Where the SOL went: lower edges of the bands, as distance under the 12-hour high. */
const BANDS = [0, 0.05, 0.1, 0.2, 0.3];

interface Buy {
  t: number;
  price: number;
  sol: number;
  /** How far under the 12-hour high the buy happened. */
  depth: number;
}

interface Sale {
  t: number;
  price: number;
  sol: number;
}

interface Run {
  /** One point every five minutes: [time, price]. */
  path: [number, number][];
  /** How far under its 12-hour high the price was at each of those points. */
  under: number[];
  /** SOL in hand and not yet spent, at the same moments: [time, SOL]. */
  hand: [number, number][];
  buys: Buy[];
  sells: Sale[];
  /** Share of the SOL spent within 10% of the 12-hour high. */
  nearHigh: number;
  /** Share of the SOL spent in each band of `BANDS`. */
  bands: number[];
  /** Average distance under the 12-hour high, weighted by SOL spent. */
  meanDepth: number;
  /** Average price paid over the average price of the period, minus one. */
  vsAverage: number;
  /** SOL in hand at the moment a fall began, averaged over the week's falls. */
  handAtFalls: number;
  /** SOL spent on buys, SOL taken in by sales, and the profit on those sales. */
  bought: number;
  sold: number;
  realised: number;
  /** The furthest the price fell under its 12-hour high, and when. */
  deepestFall: number;
  deepestAt: number;
  /** Share of the week the price spent more than 20% under its 12-hour high. */
  farUnder: number;
  /** Price at the end of the week. */
  end: number;
}

/** Watches one run and keeps what the figures need. */
class Recorder {
  readonly path: [number, number][] = [];
  readonly under: number[] = [];
  readonly hand: [number, number][] = [];
  readonly buys: Buy[] = [];
  readonly sells: Sale[] = [];
  private readonly high = new RollingHigh(12 * HOUR);
  private readonly falls = new FallTracker();
  private readonly handAtFalls: number[] = [];
  private first: number | null = null;
  private falling = false;
  private priceSum = 0;
  private ticks = 0;

  /** `inHand`: the SOL the bot could spend at this moment. */
  tick(t: number, price: number, inHand: number): void {
    this.high.push(t, price);
    this.falls.push(t, price);
    this.priceSum += price;
    this.ticks++;
    this.first ??= t;
    if (this.path.length === 0 || t - this.path[this.path.length - 1]![0] >= SAMPLE_MS) {
      this.path.push([t, price]);
      this.under.push(this.high.value > 0 ? Math.max(0, 1 - price / this.high.value) : 0);
      this.hand.push([t, inHand]);
    }
    // The first 12 hours are left out, while the high is still filling.
    if (t - this.first < 12 * HOUR) return;
    const depth = 1 - price / this.high.value;
    if (!this.falling && depth >= FALL_BEGINS) {
      this.falling = true;
      this.handAtFalls.push(inHand);
    } else if (this.falling && depth < FALL_ENDS) this.falling = false;
  }

  buy(t: number, price: number, sol: number): void {
    if (this.high.value > 0) this.buys.push({ t, price, sol, depth: Math.max(0, 1 - price / this.high.value) });
  }

  sell(t: number, price: number, sol: number): void {
    this.sells.push({ t, price, sol });
  }

  finish(end: number, realised: number): Run {
    const { buys, sells } = this;
    const spent = buys.reduce((total, buy) => total + buy.sol, 0);
    const tokens = buys.reduce((total, buy) => total + buy.sol / buy.price, 0);
    const within = (from: number, to: number) => buys.filter((buy) => buy.depth >= from && buy.depth < to).reduce((total, buy) => total + buy.sol, 0);
    return {
      path: this.path,
      under: this.under,
      hand: this.hand,
      buys,
      sells,
      nearHigh: spent > 0 ? within(0, 0.1) / spent : 0,
      bands: BANDS.map((from, i) => (spent > 0 ? within(from, BANDS[i + 1] ?? Infinity) / spent : 0)),
      meanDepth: spent > 0 ? buys.reduce((total, buy) => total + buy.depth * buy.sol, 0) / spent : 0,
      vsAverage: tokens > 0 ? spent / tokens / (this.priceSum / this.ticks) - 1 : 0,
      handAtFalls: this.handAtFalls.length ? mean(this.handAtFalls) : 0,
      bought: spent,
      sold: sells.reduce((total, sale) => total + sale.sol, 0),
      realised,
      deepestFall: this.falls.deepest,
      deepestAt: this.falls.deepestAt,
      farUnder: this.falls.farShare,
      end,
    };
  }
}

async function runTalon(seed: number): Promise<Run> {
  const sim = createSim({ market: { seed } });
  const recorder = new Recorder();
  sim.runtime.on((event) => {
    if (event.type === "tick") recorder.tick(event.t, event.price, sim.engine.treasury.sol + sim.market.claimableSol);
    else if (event.type === "trade" && event.fill.side === "buy") recorder.buy(event.fill.t, event.fill.price, event.fill.sol);
    else if (event.type === "trade") recorder.sell(event.fill.t, event.fill.price, event.fill.sol);
  });
  await sim.advance(RUN_HOURS);
  return recorder.finish(sim.market.price, sim.engine.treasury.realizedPnlSol);
}

/** The usual fee buyback: every ten minutes, spend whatever fees have come in. */
async function runTimer(seed: number): Promise<Run> {
  const market = new SimMarket({ seed });
  const steps = Math.round((RUN_HOURS * 3600) / market.config.stepSec);
  const claimEvery = Math.round(600 / market.config.stepSec);
  const recorder = new Recorder();
  for (let i = 1; i <= steps; i++) {
    market.step();
    recorder.tick(market.t, market.price, market.claimableSol);
    if (i % claimEvery !== 0) continue;
    const claimed = await market.claimFees();
    if (claimed <= 0.01) continue;
    recorder.buy(market.t, claimed / (await market.buy(claimed)).tokens, claimed);
  }
  return recorder.finish(market.price, 0);
}

/** Slices of one order, minutes apart, become one mark. */
function merge<T extends Sale>(trades: T[], gapMs = MERGE_MS): T[] {
  const marks: T[] = [];
  for (const trade of trades) {
    const last = marks[marks.length - 1];
    if (last && trade.t - last.t <= gapMs) {
      last.price = (last.price * last.sol + trade.price * trade.sol) / (last.sol + trade.sol);
      last.sol += trade.sol;
      last.t = trade.t;
    } else marks.push({ ...trade });
  }
  return marks;
}

const WIDTH = 600;
const HEIGHT = 230;
const PAD_X = 4;
const PAD_Y = 16;
/** In the close-up, the tallest bar for a buy. The price lines stay above it. */
const BAR_HEIGHT = 34;
/** The strip under each picture: the SOL the bot had in hand. */
const WALLET_HEIGHT = 64;
const GROUND = "#0c0c0c";
const RULE = "#242424";
const TIMER_INK = "#b4b4b4";
const TALON_INK = "#ee6a3b";
const SELL_INK = "#4a98dc";
/** The band over the hours a price spent far under its high: the same on both pictures. */
const FAR_INK = "#ffffff";
/** A run of sales into one rise is drawn as one mark. */
const SELL_MERGE_MS = 30 * 60_000;

interface Frame {
  from: number;
  hours: number;
  lo: number;
  hi: number;
}

const xOf = (frame: Frame) => (t: number) => PAD_X + ((t - frame.from) / (frame.hours * HOUR)) * (WIDTH - 2 * PAD_X);
/** `floor`: how much room to leave under the lowest price. */
const yOf =
  (frame: Frame, floor = PAD_Y) =>
  (price: number) =>
    HEIGHT - floor - ((price - frame.lo) / (frame.hi - frame.lo)) * (HEIGHT - floor - PAD_Y);
/**
 * Area in proportion to the SOL traded, so a trade four times bigger covers four times the
 * ink, on one scale for both bots. `largest` is the biggest mark the scale has to fit.
 */
const radiusFor = (largest: number) => {
  const unit = Math.min(1.6, 10 / Math.sqrt(largest / 0.058));
  return (sol: number) => Math.max(1.6, unit * Math.sqrt(sol / 0.058));
};

/** The stretches of a frame a run's price spent far under its 12-hour high, as [from, to], and how long they add up to. */
function farUnder(run: Run, frame: Frame): { stretches: [number, number][]; hours: number } {
  const stretches: [number, number][] = [];
  let points = 0;
  run.path.forEach(([t], i) => {
    if (t < frame.from || t > frame.from + frame.hours * HOUR || run.under[i]! <= FAR_UNDER) return;
    points++;
    const last = stretches[stretches.length - 1];
    if (last && t - last[1] <= SAMPLE_MS) last[1] = t;
    else stretches.push([t, t]);
  });
  return { stretches, hours: (points * SAMPLE_MS) / HOUR };
}

/** The part of a run inside a frame. */
function inside(run: Run, frame: Frame): { path: [number, number][]; hand: [number, number][]; buys: Buy[]; sells: Sale[] } {
  const within = (t: number) => t >= frame.from && t <= frame.from + frame.hours * HOUR;
  return {
    path: run.path.filter(([t]) => within(t)),
    hand: run.hand.filter(([t]) => within(t)),
    buys: merge(run.buys).filter((buy) => within(buy.t)),
    sells: merge(run.sells, SELL_MERGE_MS).filter((sale) => within(sale.t)),
  };
}

function frameFor(from: number, hours: number, runs: Run[]): Frame {
  const frame = { from, hours, lo: 0, hi: 1 };
  const prices = runs.flatMap((run) => inside(run, frame).path.map((point) => point[1]));
  return { ...frame, lo: Math.min(...prices), hi: Math.max(...prices) };
}

function svg(parts: string[], height = HEIGHT): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${height}">`,
    // Its own dark ground, so the picture reads the same on the site and on a white page.
    `<rect width="${WIDTH}" height="${height}" fill="${GROUND}"/>`,
    ...parts,
    `</svg>\n`,
  ].join("");
}

const trace = (path: [number, number][], x: (t: number) => number, y: (price: number) => number) =>
  path.map(([t, price], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(price).toFixed(1)}`).join("");

/** Day boundaries, as faint rules, so the picture and the strip under it line up. */
const dayRules = (frame: Frame, height: number) => {
  const x = xOf(frame);
  const days = Array.from({ length: Math.max(0, Math.ceil(frame.hours / 24) - 1) }, (_, i) => i + 1);
  const rules = days.map((day) => `<path d="M${x(frame.from + day * 24 * HOUR).toFixed(1)} 0V${height}"/>`).join("");
  return `<g stroke="${RULE}" stroke-width="1">${rules}</g>`;
};

/**
 * One bot's three days: the price, every buy where it happened, and its sales if it makes
 * any. Behind them, a band over every stretch the price spent far under its 12-hour high.
 * Both bots are drawn on the same axes: `glow` only changes how talon's own line is inked.
 */
function drawTrades(run: Run, frame: Frame, ink: string, radius: (sol: number) => number, glow = false): string {
  const x = xOf(frame);
  const y = yOf(frame);
  const shown = inside(run, frame);
  const dot = (trade: Sale) => `<circle cx="${x(trade.t).toFixed(1)}" cy="${y(trade.price).toFixed(1)}" r="${radius(trade.sol).toFixed(1)}"/>`;
  // A band is at least a hair wide, so a short dip under the line still shows.
  const bands = farUnder(run, frame).stretches.map(([from, to]) => `<rect x="${x(from).toFixed(1)}" y="0" width="${Math.max(1, x(to + SAMPLE_MS) - x(from)).toFixed(1)}" height="${HEIGHT}"/>`);
  const line = trace(shown.path, x, y);
  const first = shown.path[0]![0];
  const last = shown.path[shown.path.length - 1]![0];
  return svg([
    glow ? `<defs><linearGradient id="glow" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${ink}" stop-opacity="0.3"/><stop offset="1" stop-color="${ink}" stop-opacity="0"/></linearGradient></defs>` : "",
    `<g fill="${FAR_INK}" fill-opacity="0.07">${bands.join("")}</g>`,
    dayRules(frame, HEIGHT),
    glow ? `<path d="${line}L${x(last).toFixed(1)} ${HEIGHT}L${x(first).toFixed(1)} ${HEIGHT}Z" fill="url(#glow)"/>` : "",
    `<path d="${line}" fill="none" stroke="${glow ? "#dcdcdc" : "#5c5c5c"}" stroke-width="${glow ? 1.5 : 1.25}" stroke-linejoin="round"/>`,
    `<g fill="${SELL_INK}" stroke="${GROUND}" stroke-width="1">${shown.sells.map(dot).join("")}</g>`,
    `<g fill="${ink}" stroke="${GROUND}" stroke-width="1">${shown.buys.map(dot).join("")}</g>`,
  ]);
}

/** A horizontal rule every this many SOL in the running-total pictures. */
const BOUGHT_RULE_SOL = 50;

/** The SOL a run had spent on buys so far, after each buy: [time, total]. */
function runningBought(run: Run): [number, number][] {
  let total = 0;
  return run.buys.map((buy) => [buy.t, (total += buy.sol)]);
}

/**
 * The SOL one bot spent on buys over the week, as a running total: a step up at every buy.
 * `most` is the top of the scale, the same for both bots, so the two pictures compare by
 * height. `glow` only changes how the area under talon's line is inked. `beside`: another
 * run's total, drawn as a dashed line to compare against.
 */
function drawBought(run: Run, frame: Frame, ink: string, most: number, glow = false, beside?: Run): string {
  const x = xOf(frame);
  const floor = HEIGHT - 1;
  const y = (sol: number) => floor - (sol / most) * (floor - PAD_Y);
  const steps = runningBought(run);
  const end = frame.from + frame.hours * HOUR;
  const total = steps[steps.length - 1]?.[1] ?? 0;
  const stairs = (points: [number, number][]) => `M${x(frame.from).toFixed(1)} ${y(0).toFixed(1)}${points.map(([t, sol]) => `H${x(t).toFixed(1)}V${y(sol).toFixed(1)}`).join("")}H${x(end).toFixed(1)}`;
  const line = stairs(steps);
  const rules: string[] = [];
  for (let sol = BOUGHT_RULE_SOL; sol < most; sol += BOUGHT_RULE_SOL) rules.push(`<path d="M0 ${y(sol).toFixed(1)}H${WIDTH}"/>`);
  return svg([
    glow ? `<defs><linearGradient id="rise" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${ink}" stop-opacity="0.42"/><stop offset="1" stop-color="${ink}" stop-opacity="0.04"/></linearGradient></defs>` : "",
    dayRules(frame, HEIGHT),
    `<g stroke="${RULE}" stroke-width="1">${rules.join("")}</g>`,
    `<path d="${line}V${floor}H${x(frame.from).toFixed(1)}Z" fill="${glow ? "url(#rise)" : ink}"${glow ? "" : ' fill-opacity="0.12"'}/>`,
    beside ? `<path d="${stairs(runningBought(beside))}" fill="none" stroke="${TIMER_INK}" stroke-width="1.25" stroke-dasharray="4 4" stroke-linejoin="round"/>` : "",
    `<path d="${line}" fill="none" stroke="${ink}" stroke-width="${glow ? 2 : 1.5}" stroke-linejoin="round"/>`,
    `<circle cx="${x(end).toFixed(1)}" cy="${y(total).toFixed(1)}" r="3.5" fill="${ink}" stroke="${GROUND}" stroke-width="1"/>`,
  ]);
}

/**
 * Three days of one market under both bots: the two price lines, which run close together,
 * and every trade of both where it happened, on one scale.
 */
function drawBoth(timer: Run, talon: Run, frame: Frame, radius: (sol: number) => number): string {
  const x = xOf(frame);
  const y = yOf(frame);
  const grey = inside(timer, frame);
  const orange = inside(talon, frame);
  const dot = (trade: Sale) => `<circle cx="${x(trade.t).toFixed(1)}" cy="${y(trade.price).toFixed(1)}" r="${radius(trade.sol).toFixed(1)}"/>`;
  return svg([
    dayRules(frame, HEIGHT),
    `<path d="${trace(grey.path, x, y)}" fill="none" stroke="#5c5c5c" stroke-width="1.25" stroke-linejoin="round"/>`,
    `<g fill="${TIMER_INK}" fill-opacity="0.55">${grey.buys.map(dot).join("")}</g>`,
    `<path d="${trace(orange.path, x, y)}" fill="none" stroke="#dcdcdc" stroke-width="1.25" stroke-linejoin="round"/>`,
    `<g fill="${SELL_INK}" stroke="${GROUND}" stroke-width="1">${orange.sells.map(dot).join("")}</g>`,
    `<g fill="${TALON_INK}" stroke="${GROUND}" stroke-width="1">${orange.buys.map(dot).join("")}</g>`,
  ]);
}

/** The SOL a bot had in hand over the days of a frame, on a scale shared by both bots. */
function drawWallet(run: Run, frame: Frame, ink: string, most: number): string {
  const x = xOf(frame);
  const floor = WALLET_HEIGHT - 3;
  const y = (sol: number) => floor - (sol / most) * (floor - 5);
  const shown = inside(run, frame).hand;
  const line = shown.map(([t, sol], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(sol).toFixed(1)}`).join("");
  const first = shown[0]![0];
  const last = shown[shown.length - 1]![0];
  return svg(
    [
      dayRules(frame, WALLET_HEIGHT),
      `<path d="${line}L${x(last).toFixed(1)} ${floor}L${x(first).toFixed(1)} ${floor}Z" fill="${ink}" fill-opacity="0.22"/>`,
      `<path d="${line}" fill="none" stroke="${ink}" stroke-width="1.5" stroke-linejoin="round"/>`,
    ],
    WALLET_HEIGHT,
  );
}

/** One fall, closer up: the price with the timer buyback and the price with talon, on the same axes. */
function drawFall(timer: Run, talon: Run, frame: Frame): string {
  const x = xOf(frame);
  const y = yOf(frame, BAR_HEIGHT + 10);
  const grey = inside(timer, frame);
  const orange = inside(talon, frame);
  // The space between the two prices, filled wherever talon's is the higher one.
  const count = Math.min(grey.path.length, orange.path.length);
  const bands: string[] = [];
  let band: number[] = [];
  const close = () => {
    if (band.length > 1) {
      const top = band.map((i, n) => `${n ? "L" : "M"}${x(orange.path[i]![0]).toFixed(1)} ${y(orange.path[i]![1]).toFixed(1)}`).join("");
      const bottom = [...band].reverse().map((i) => `L${x(grey.path[i]![0]).toFixed(1)} ${y(grey.path[i]![1]).toFixed(1)}`).join("");
      bands.push(`<path d="${top}${bottom}Z"/>`);
    }
    band = [];
  };
  for (let i = 0; i < count; i++) {
    if (orange.path[i]![1] > grey.path[i]![1]) band.push(i);
    else close();
  }
  close();
  // talon's buys stand on the floor of the picture, out of the way of the two lines: a bar per buy, as tall as it was big.
  const biggest = Math.max(...orange.buys.map((buy) => buy.sol), 0);
  const bars = orange.buys
    .map((buy) => `<path d="M${x(buy.t).toFixed(1)} ${HEIGHT}v-${(4 + (BAR_HEIGHT - 4) * (buy.sol / biggest)).toFixed(1)}"/>`)
    .join("");
  return svg([
    `<g stroke="${TALON_INK}" stroke-width="4">${bars}</g>`,
    `<g fill="${TALON_INK}" fill-opacity="0.3">${bands.join("")}</g>`,
    `<path d="${trace(grey.path, x, y)}" fill="none" stroke="${TIMER_INK}" stroke-width="1.5" stroke-linejoin="round"/>`,
    `<path d="${trace(orange.path, x, y)}" fill="none" stroke="${TALON_INK}" stroke-width="1.75" stroke-linejoin="round"/>`,
  ]);
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const spread = (values: number[]) => Math.sqrt(mean(values.map((value) => (value - mean(values)) ** 2))) || 1;
const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

const asked = process.argv[2] ? Number(process.argv[2]) : null;
const runs: { seed: number; talon: Run; timer: Run }[] = [];
for (let seed = 1; seed <= SEEDS; seed++) runs.push({ seed, talon: await runTalon(seed), timer: await runTimer(seed) });

// The market closest to the average of all of them, on every figure the site prints under the pictures.
const at = (run: Run, t: number) => run.path.reduce((best, point) => (Math.abs(point[0] - t) < Math.abs(best[0] - t) ? point : best))[1];
/** How far talon's price sat above the timer's at the lowest point of the week's deepest fall. */
const gapAtLow = (run: (typeof runs)[number]) => at(run.talon, run.timer.deepestAt) / at(run.timer, run.timer.deepestAt) - 1;
const printed: ((run: (typeof runs)[number]) => number)[] = [
  (run) => run.timer.nearHigh,
  (run) => run.talon.nearHigh,
  (run) => run.talon.handAtFalls,
  (run) => run.timer.deepestFall,
  (run) => run.talon.deepestFall,
  (run) => run.timer.farUnder,
  (run) => run.talon.farUnder,
  gapAtLow,
];
const centre = printed.map((pick) => ({ pick, mean: mean(runs.map(pick)), spread: spread(runs.map(pick)) }));
const distance = (run: (typeof runs)[number]) => Math.hypot(...centre.map((axis) => (axis.pick(run) - axis.mean) / axis.spread));
const typical = [...runs].sort((a, b) => distance(a) - distance(b))[0]!;
const picked = runs.find((run) => run.seed === asked) ?? typical;

console.log(`${SEEDS} simulated markets, ${RUN_HOURS / 24} days each\n`);
for (const name of ["timer", "talon"] as const) {
  console.log(
    `${name.padEnd(6)} spent within 10% of the high ${pct(mean(runs.map((run) => run[name].nearHigh)))}` +
      `  |  average distance under the high ${pct(mean(runs.map((run) => run[name].meanDepth)))}` +
      `  |  price paid vs the period's average ${pct(mean(runs.map((run) => run[name].vsAverage)))}` +
      `  |  buys ${mean(runs.map((run) => run[name].buys.length)).toFixed(0)}`,
  );
}
console.log("\nwhere the SOL went, by distance under the 12h high (0-5%, 5-10%, 10-20%, 20-30%, 30%+):");
for (const name of ["timer", "talon"] as const) {
  console.log(`${name.padEnd(6)} ${BANDS.map((_, i) => pct(mean(runs.map((run) => run[name].bands[i]!)))).join("  ")}`);
}
console.log("\nthe money:");
for (const name of ["timer", "talon"] as const) {
  console.log(
    `${name.padEnd(6)} in hand when a fall begins ${mean(runs.map((run) => run[name].handAtFalls)).toFixed(2)} SOL` +
      `  |  spent on buys ${mean(runs.map((run) => run[name].bought)).toFixed(1)} SOL` +
      `  |  taken in by sales ${mean(runs.map((run) => run[name].sold)).toFixed(1)} SOL in ${mean(runs.map((run) => merge(run[name].sells, SELL_MERGE_MS).length)).toFixed(0)} runs of sales` +
      `  |  profit on those sales ${mean(runs.map((run) => run[name].realised)).toFixed(1)} SOL`,
  );
}
console.log("\nwhat the price itself did:");
for (const name of ["timer", "talon"] as const) {
  console.log(
    `${name.padEnd(6)} deepest fall under the 12h high ${pct(mean(runs.map((run) => run[name].deepestFall)))}` +
      `  |  time more than 20% under it ${pct(mean(runs.map((run) => run[name].farUnder)))}`,
  );
}
const shallower = runs.filter((run) => run.talon.deepestFall < run.timer.deepestFall).length;
const lessTime = runs.filter((run) => run.talon.farUnder < run.timer.farUnder).length;
console.log(
  `talon's deepest fall is the shallower one in ${shallower} of ${SEEDS} markets, and it spends less time far under the high in ${lessTime}.` +
    ` Its price at the end of the week, against the timer's: ${pct(mean(runs.map((run) => run.talon.end / run.timer.end - 1)))} on average.` +
    ` At the lowest point of the deepest fall, its price is ${pct(mean(runs.map(gapAtLow)))} above the timer's on average.`,
);

// Three days with the week's deepest fall among them, and that fall closer up.
const start = picked.timer.path[0]![0];
const low = picked.timer.deepestAt;
const earliest = start + SKIP_HOURS * HOUR;
const latest = start + (RUN_HOURS - SHOWN_HOURS) * HOUR;
const from = Math.min(latest, Math.max(earliest, low - (SHOWN_HOURS / 2) * HOUR));
const days = frameFor(from, SHOWN_HOURS, [picked.timer, picked.talon]);
const fall = frameFor(low - FALL_BEFORE_HOURS * HOUR, FALL_BEFORE_HOURS + FALL_AFTER_HOURS, [picked.timer, picked.talon]);

const gaps = inside(picked.timer, fall).path.map(([t, price]) => at(picked.talon, t) / price - 1);
console.log(
  `\ndrawing market ${picked.seed}${asked ? "" : " (closest to the average)"}, hours ${Math.round((from - start) / HOUR)} to ${Math.round((from - start) / HOUR) + SHOWN_HOURS}:` +
    ` timer ${pct(picked.timer.nearHigh)} near the high and talon ${pct(picked.talon.nearHigh)} over its week.` +
    ` In the picture: ${inside(picked.timer, days).buys.length} timer buys, ${inside(picked.talon, days).buys.length} talon buys and ${inside(picked.talon, days).sells.length} runs of talon sales.`,
);
const inHand = (run: Run) => inside(run, days).hand.map((point) => point[1]);
console.log(
  `SOL in hand over those three days: timer at most ${Math.max(...inHand(picked.timer)).toFixed(2)}, talon between ${Math.min(...inHand(picked.talon)).toFixed(1)} and ${Math.max(...inHand(picked.talon)).toFixed(1)}.` +
    ` Over the week, when a fall begins: timer ${picked.timer.handAtFalls.toFixed(2)}, talon ${picked.talon.handAtFalls.toFixed(1)}.`,
);
console.log(
  `its deepest fall: ${pct(picked.timer.deepestFall)} with the timer, ${pct(picked.talon.deepestFall)} with talon.` +
    ` In the ${FALL_BEFORE_HOURS + FALL_AFTER_HOURS} hours drawn around it, talon's price is ${pct(at(picked.talon, low) / at(picked.timer, low) - 1)} above the timer's at the low,` +
    ` between ${pct(Math.min(...gaps))} and ${pct(Math.max(...gaps))} over the whole stretch, with ${inside(picked.talon, fall).buys.length} talon buys.`,
);

const farTimer = farUnder(picked.timer, days);
const farTalon = farUnder(picked.talon, days);
console.log(
  `more than ${FAR_UNDER * 100}% under the 12h high in the ${SHOWN_HOURS} hours drawn (the shaded bands): timer ${farTimer.hours.toFixed(1)} hours in ${farTimer.stretches.length} stretches, talon ${farTalon.hours.toFixed(1)} hours in ${farTalon.stretches.length}.`,
);
// What selling into rises costs the chart: the top of the week, and the price on average.
const top = (run: Run) => Math.max(...run.path.map((point) => point[1]));
const average = (run: Run) => mean(run.path.map((point) => point[1]));
console.log(
  `the other side, over all ${SEEDS} markets: talon's highest price of the week is ${pct(mean(runs.map((run) => top(run.talon) / top(run.timer) - 1)))} against the timer's on average,` +
    ` its average price over the week ${pct(mean(runs.map((run) => average(run.talon) / average(run.timer) - 1)))}` +
    ` (the higher of the two in ${runs.filter((run) => average(run.talon) > average(run.timer)).length} markets).`,
);

// The whole week: what each bot spent on buys, as a running total, and what it had in hand.
const week: Frame = { from: start, hours: RUN_HOURS, lo: 0, hi: 1 };
const weekHand = (run: Run) => inside(run, week).hand.map((point) => point[1]);
const mostBought = Math.max(picked.timer.bought, picked.talon.bought);
const mostHand = Math.max(...weekHand(picked.timer), ...weekHand(picked.talon));
const sales = merge(picked.talon.sells, SELL_MERGE_MS).length;
console.log(
  `\nthe week of market ${picked.seed}, drawn as running totals: the timer spent ${picked.timer.bought.toFixed(1)} SOL on buys, talon ${picked.talon.bought.toFixed(1)} SOL` +
    ` (${(picked.talon.bought / picked.timer.bought).toFixed(1)} times as much). talon's ${sales} runs of sales took in ${picked.talon.sold.toFixed(1)} SOL, at a profit of ${picked.talon.realised.toFixed(1)} SOL: that SOL paid for the buys its fees did not.` +
    ` Over all ${SEEDS} markets talon spent ${(mean(runs.map((run) => run.talon.bought)) / mean(runs.map((run) => run.timer.bought))).toFixed(1)} times as much on buys, and more than the timer in ${runs.filter((run) => run.talon.bought > run.timer.bought).length} of them.`,
);
console.log(
  `SOL in hand over that week: timer at most ${Math.max(...weekHand(picked.timer)).toFixed(2)}, talon at most ${Math.max(...weekHand(picked.talon)).toFixed(1)}` +
    ` (after the first day: between ${Math.min(...inside(picked.talon, { ...week, from: start + SKIP_HOURS * HOUR, hours: RUN_HOURS - SKIP_HOURS }).hand.map((point) => point[1])).toFixed(1)} and ${Math.max(...weekHand(picked.talon)).toFixed(1)}).`,
);

const web = resolve(dirname(fileURLToPath(import.meta.url)), "../../web");
const shownTrades = [picked.timer, picked.talon].flatMap((run) => [...inside(run, days).buys, ...inside(run, days).sells]);
const radius = radiusFor(Math.max(...shownTrades.map((trade) => trade.sol)));
const most = Math.max(...inHand(picked.timer), ...inHand(picked.talon));
writeFileSync(resolve(web, "figure-timer-bought.svg"), drawBought(picked.timer, week, TIMER_INK, mostBought));
writeFileSync(resolve(web, "figure-talon-bought.svg"), drawBought(picked.talon, week, TALON_INK, mostBought, true, picked.timer));
writeFileSync(resolve(web, "figure-timer-wallet.svg"), drawWallet(picked.timer, week, TIMER_INK, mostHand));
writeFileSync(resolve(web, "figure-talon-wallet.svg"), drawWallet(picked.talon, week, TALON_INK, mostHand));
writeFileSync(resolve(web, "figure-trades.svg"), drawBoth(picked.timer, picked.talon, days, radius));
writeFileSync(resolve(web, "figure-fall.svg"), drawFall(picked.timer, picked.talon, fall));
writeFileSync(resolve(web, "figure-timer.svg"), drawTrades(picked.timer, days, TIMER_INK, radius));
writeFileSync(resolve(web, "figure-talon.svg"), drawTrades(picked.talon, days, TALON_INK, radius, true));
console.log(`wrote the two running totals, the two wallet strips, figure-trades.svg, figure-fall.svg and the README's two pictures in ${web}`);
