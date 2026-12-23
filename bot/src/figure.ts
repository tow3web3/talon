/**
 * Draws the website's comparison figures: the same simulated market run twice, once with a
 * buyback on a timer and once with talon.
 *
 *   npm run figure            picks the market closest to the average result and writes
 *                             web/figure-timer.svg, web/figure-talon.svg (every buy marked
 *                             where it happened) and web/figure-fall.svg (the two price
 *                             lines over the week's deepest fall)
 *   npm run figure -- 12      draws market number 12 instead
 *
 * Each market runs for a week, and the printed figures cover all of it, the same runs as
 * `npm run compare -- 7 24`. The pictures show three of those days, the deepest fall among
 * them, and that fall closer up. The market is synthetic: this shows what the rules do, not
 * what a real token will do.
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

interface Buy {
  t: number;
  price: number;
  sol: number;
  /** How far under the 12-hour high the buy happened. */
  depth: number;
}

interface Run {
  /** One point every five minutes: [time, price]. */
  path: [number, number][];
  buys: Buy[];
  /** Share of the SOL spent within 10% of the 12-hour high. */
  nearHigh: number;
  /** Average distance under the 12-hour high, weighted by SOL spent. */
  meanDepth: number;
  /** Average price paid over the average price of the period, minus one. */
  vsAverage: number;
  /** The furthest the price fell under its 12-hour high, and when. */
  deepestFall: number;
  deepestAt: number;
  /** Share of the week the price spent more than 20% under its 12-hour high. */
  farUnder: number;
  /** Price at the end of the week. */
  end: number;
}

function summarise(path: [number, number][], buys: Buy[], priceSum: number, ticks: number, falls: FallTracker, end: number): Run {
  const spent = buys.reduce((total, buy) => total + buy.sol, 0);
  const tokens = buys.reduce((total, buy) => total + buy.sol / buy.price, 0);
  return {
    path,
    buys,
    nearHigh: spent > 0 ? buys.filter((buy) => buy.depth < 0.1).reduce((total, buy) => total + buy.sol, 0) / spent : 0,
    meanDepth: spent > 0 ? buys.reduce((total, buy) => total + buy.depth * buy.sol, 0) / spent : 0,
    vsAverage: tokens > 0 ? spent / tokens / (priceSum / ticks) - 1 : 0,
    deepestFall: falls.deepest,
    deepestAt: falls.deepestAt,
    farUnder: falls.farShare,
    end,
  };
}

async function runTalon(seed: number): Promise<Run> {
  const sim = createSim({ market: { seed } });
  const high = new RollingHigh(12 * HOUR);
  const falls = new FallTracker();
  const path: [number, number][] = [];
  const buys: Buy[] = [];
  let priceSum = 0;
  let ticks = 0;
  sim.runtime.on((event) => {
    if (event.type === "tick") {
      high.push(event.t, event.price);
      falls.push(event.t, event.price);
      priceSum += event.price;
      ticks++;
      if (path.length === 0 || event.t - path[path.length - 1]![0] >= 5 * 60_000) path.push([event.t, event.price]);
    } else if (event.type === "trade" && event.fill.side === "buy" && high.value > 0) {
      const { t, price, sol } = event.fill;
      buys.push({ t, price, sol, depth: Math.max(0, 1 - price / high.value) });
    }
  });
  await sim.advance(RUN_HOURS);
  return summarise(path, buys, priceSum, ticks, falls, sim.market.price);
}

/** The usual fee buyback: every ten minutes, spend whatever fees have come in. */
async function runTimer(seed: number): Promise<Run> {
  const market = new SimMarket({ seed });
  const steps = Math.round((RUN_HOURS * 3600) / market.config.stepSec);
  const claimEvery = Math.round(600 / market.config.stepSec);
  const high = new RollingHigh(12 * HOUR);
  const falls = new FallTracker();
  const path: [number, number][] = [];
  const buys: Buy[] = [];
  let priceSum = 0;
  let ticks = 0;
  for (let i = 1; i <= steps; i++) {
    market.step();
    high.push(market.t, market.price);
    falls.push(market.t, market.price);
    priceSum += market.price;
    ticks++;
    if (path.length === 0 || market.t - path[path.length - 1]![0] >= 5 * 60_000) path.push([market.t, market.price]);
    if (i % claimEvery !== 0) continue;
    const claimed = await market.claimFees();
    if (claimed <= 0.01) continue;
    const price = claimed / (await market.buy(claimed)).tokens;
    buys.push({ t: market.t, price, sol: claimed, depth: Math.max(0, 1 - price / high.value) });
  }
  return summarise(path, buys, priceSum, ticks, falls, market.price);
}

function merge(buys: Buy[]): Buy[] {
  const marks: Buy[] = [];
  for (const buy of buys) {
    const last = marks[marks.length - 1];
    if (last && buy.t - last.t <= MERGE_MS) {
      last.price = (last.price * last.sol + buy.price * buy.sol) / (last.sol + buy.sol);
      last.sol += buy.sol;
      last.t = buy.t;
    } else marks.push({ ...buy });
  }
  return marks;
}

const WIDTH = 600;
const HEIGHT = 230;
const PAD_X = 4;
const PAD_Y = 16;
/** In the close-up, the tallest bar for a buy. The price lines stay above it. */
const BAR_HEIGHT = 34;
const GROUND = "#0c0c0c";
const TIMER_INK = "#b4b4b4";
const TALON_INK = "#ee6a3b";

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
/** Area in proportion to the SOL spent, so a buy four times bigger covers four times the ink. */
const radius = (sol: number) => Math.min(14, Math.max(1.4, 1.8 * Math.sqrt(sol / 0.058)));

/** The part of a run inside a frame. */
function inside(run: Run, frame: Frame): { path: [number, number][]; buys: Buy[] } {
  const within = (t: number) => t >= frame.from && t <= frame.from + frame.hours * HOUR;
  return { path: run.path.filter(([t]) => within(t)), buys: merge(run.buys).filter((buy) => within(buy.t)) };
}

function frameFor(from: number, hours: number, runs: Run[]): Frame {
  const frame = { from, hours, lo: 0, hi: 1 };
  const prices = runs.flatMap((run) => inside(run, frame).path.map((point) => point[1]));
  return { ...frame, lo: Math.min(...prices), hi: Math.max(...prices) };
}

function svg(parts: string[]): string {
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
    // Its own dark ground, so the picture reads the same on the site and on a white page.
    `<rect width="${WIDTH}" height="${HEIGHT}" fill="${GROUND}"/>`,
    ...parts,
    `</svg>\n`,
  ].join("");
}

const trace = (path: [number, number][], x: (t: number) => number, y: (price: number) => number) =>
  path.map(([t, price], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(price).toFixed(1)}`).join("");

/** One bot's three days: the price, and every buy where it happened. */
function drawBuys(run: Run, frame: Frame, ink: string): string {
  const x = xOf(frame);
  const y = yOf(frame);
  const shown = inside(run, frame);
  const marks = shown.buys.map((buy) => `<circle cx="${x(buy.t).toFixed(1)}" cy="${y(buy.price).toFixed(1)}" r="${radius(buy.sol).toFixed(1)}"/>`).join("");
  // Day boundaries, as faint rules.
  const days = [1, 2].map((day) => `<path d="M${x(frame.from + day * 24 * HOUR).toFixed(1)} 0V${HEIGHT}"/>`).join("");
  return svg([
    `<g stroke="#242424" stroke-width="1">${days}</g>`,
    `<path d="${trace(shown.path, x, y)}" fill="none" stroke="#6b6b6b" stroke-width="1.25" stroke-linejoin="round"/>`,
    `<g fill="${ink}" stroke="${GROUND}" stroke-width="1">${marks}</g>`,
  ]);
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
const printed: ((run: (typeof runs)[number]) => number)[] = [
  (run) => run.timer.nearHigh,
  (run) => run.talon.nearHigh,
  (run) => run.timer.deepestFall,
  (run) => run.talon.deepestFall,
  (run) => run.timer.farUnder,
  (run) => run.talon.farUnder,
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
    ` Its price at the end of the week, against the timer's: ${pct(mean(runs.map((run) => run.talon.end / run.timer.end - 1)))} on average.`,
);

// Three days with the week's deepest fall among them, and that fall closer up.
const start = picked.timer.path[0]![0];
const low = picked.timer.deepestAt;
const earliest = start + SKIP_HOURS * HOUR;
const latest = start + (RUN_HOURS - SHOWN_HOURS) * HOUR;
const from = Math.min(latest, Math.max(earliest, low - (SHOWN_HOURS / 2) * HOUR));
const days = frameFor(from, SHOWN_HOURS, [picked.timer, picked.talon]);
const fall = frameFor(low - FALL_BEFORE_HOURS * HOUR, FALL_BEFORE_HOURS + FALL_AFTER_HOURS, [picked.timer, picked.talon]);

const at = (run: Run, t: number) => run.path.reduce((best, point) => (Math.abs(point[0] - t) < Math.abs(best[0] - t) ? point : best))[1];
const gaps = inside(picked.timer, fall).path.map(([t, price]) => at(picked.talon, t) / price - 1);
console.log(
  `\ndrawing market ${picked.seed}${asked ? "" : " (closest to the average)"}, hours ${Math.round((from - start) / HOUR)} to ${Math.round((from - start) / HOUR) + SHOWN_HOURS}:` +
    ` timer ${pct(picked.timer.nearHigh)} near the high and talon ${pct(picked.talon.nearHigh)} over its week.` +
    ` In the picture: ${inside(picked.timer, days).buys.length} timer buys, ${inside(picked.talon, days).buys.length} talon buys.`,
);
console.log(
  `its deepest fall: ${pct(picked.timer.deepestFall)} with the timer, ${pct(picked.talon.deepestFall)} with talon.` +
    ` In the ${FALL_BEFORE_HOURS + FALL_AFTER_HOURS} hours drawn around it, talon's price is ${pct(at(picked.talon, low) / at(picked.timer, low) - 1)} above the timer's at the low,` +
    ` between ${pct(Math.min(...gaps))} and ${pct(Math.max(...gaps))} over the whole stretch, with ${inside(picked.talon, fall).buys.length} talon buys.`,
);

const web = resolve(dirname(fileURLToPath(import.meta.url)), "../../web");
writeFileSync(resolve(web, "figure-timer.svg"), drawBuys(picked.timer, days, TIMER_INK));
writeFileSync(resolve(web, "figure-talon.svg"), drawBuys(picked.talon, days, TALON_INK));
writeFileSync(resolve(web, "figure-fall.svg"), drawFall(picked.timer, picked.talon, fall));
console.log(`wrote figure-timer.svg, figure-talon.svg and figure-fall.svg in ${web}`);
