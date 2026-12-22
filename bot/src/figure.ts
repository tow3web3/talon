/**
 * Draws the website's comparison figure: the same simulated market run twice, once with a
 * buyback on a timer and once with talon, with every buy marked where it happened.
 *
 *   npm run figure            picks the market closest to the average result and writes
 *                             web/figure-timer.svg and web/figure-talon.svg
 *   npm run figure -- 12      draws market number 12 instead
 *
 * Each market runs for a week, and the printed figures cover all of it, the same runs as
 * `npm run compare -- 7 24`. The picture shows three of those days: the first day is left
 * out so both strategies start with fees already in hand. The market is synthetic: this
 * shows what the rules do, not what a real token will do.
 */
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RollingHigh } from "./core/rolling";
import { SimMarket } from "./sim/market";
import { createSim } from "./sim/run";

const HOUR = 3_600_000;
const RUN_HOURS = 7 * 24;
const SKIP_HOURS = 24;
const SHOWN_HOURS = 72;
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
}

function summarise(path: [number, number][], buys: Buy[], priceSum: number, ticks: number): Run {
  const spent = buys.reduce((total, buy) => total + buy.sol, 0);
  const tokens = buys.reduce((total, buy) => total + buy.sol / buy.price, 0);
  return {
    path,
    buys,
    nearHigh: spent > 0 ? buys.filter((buy) => buy.depth < 0.1).reduce((total, buy) => total + buy.sol, 0) / spent : 0,
    meanDepth: spent > 0 ? buys.reduce((total, buy) => total + buy.depth * buy.sol, 0) / spent : 0,
    vsAverage: tokens > 0 ? spent / tokens / (priceSum / ticks) - 1 : 0,
  };
}

async function runTalon(seed: number): Promise<Run> {
  const sim = createSim({ market: { seed } });
  const high = new RollingHigh(12 * HOUR);
  const path: [number, number][] = [];
  const buys: Buy[] = [];
  let priceSum = 0;
  let ticks = 0;
  sim.runtime.on((event) => {
    if (event.type === "tick") {
      high.push(event.t, event.price);
      priceSum += event.price;
      ticks++;
      if (path.length === 0 || event.t - path[path.length - 1]![0] >= 5 * 60_000) path.push([event.t, event.price]);
    } else if (event.type === "trade" && event.fill.side === "buy" && high.value > 0) {
      const { t, price, sol } = event.fill;
      buys.push({ t, price, sol, depth: Math.max(0, 1 - price / high.value) });
    }
  });
  await sim.advance(RUN_HOURS);
  return summarise(path, buys, priceSum, ticks);
}

/** The usual fee buyback: every ten minutes, spend whatever fees have come in. */
async function runTimer(seed: number): Promise<Run> {
  const market = new SimMarket({ seed });
  const steps = Math.round((RUN_HOURS * 3600) / market.config.stepSec);
  const claimEvery = Math.round(600 / market.config.stepSec);
  const high = new RollingHigh(12 * HOUR);
  const path: [number, number][] = [];
  const buys: Buy[] = [];
  let priceSum = 0;
  let ticks = 0;
  for (let i = 1; i <= steps; i++) {
    market.step();
    high.push(market.t, market.price);
    priceSum += market.price;
    ticks++;
    if (path.length === 0 || market.t - path[path.length - 1]![0] >= 5 * 60_000) path.push([market.t, market.price]);
    if (i % claimEvery !== 0) continue;
    const claimed = await market.claimFees();
    if (claimed <= 0.01) continue;
    const price = claimed / (await market.buy(claimed)).tokens;
    buys.push({ t: market.t, price, sol: claimed, depth: Math.max(0, 1 - price / high.value) });
  }
  return summarise(path, buys, priceSum, ticks);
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

/** The part of a run that the picture shows. */
function shown(run: Run, from: number): { path: [number, number][]; buys: Buy[] } {
  const inside = (t: number) => t >= from && t <= from + SHOWN_HOURS * HOUR;
  return { path: run.path.filter(([t]) => inside(t)), buys: merge(run.buys).filter((buy) => inside(buy.t)) };
}

function draw(run: { path: [number, number][]; buys: Buy[] }, range: { from: number; lo: number; hi: number }, ink: string): string {
  const x = (t: number) => PAD_X + ((t - range.from) / (SHOWN_HOURS * HOUR)) * (WIDTH - 2 * PAD_X);
  const y = (price: number) => HEIGHT - PAD_Y - ((price - range.lo) / (range.hi - range.lo)) * (HEIGHT - 2 * PAD_Y);
  const line = run.path.map(([t, price], i) => `${i ? "L" : "M"}${x(t).toFixed(1)} ${y(price).toFixed(1)}`).join("");
  // Area in proportion to the SOL spent, so a buy four times bigger covers four times the ink.
  const radius = (sol: number) => Math.min(14, Math.max(1.4, 1.8 * Math.sqrt(sol / 0.058)));
  const marks = run.buys
    .map((buy) => `<circle cx="${x(buy.t).toFixed(1)}" cy="${y(buy.price).toFixed(1)}" r="${radius(buy.sol).toFixed(1)}"/>`)
    .join("");
  // Day boundaries, as faint rules.
  const days = [1, 2].map((day) => `<path d="M${x(range.from + day * 24 * HOUR).toFixed(1)} 0V${HEIGHT}"/>`).join("");
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}">`,
    // Its own dark ground, so the picture reads the same on the site and on a white page.
    `<rect width="${WIDTH}" height="${HEIGHT}" fill="#0c0c0c"/>`,
    `<g stroke="#242424" stroke-width="1">${days}</g>`,
    `<path d="${line}" fill="none" stroke="#6b6b6b" stroke-width="1.25" stroke-linejoin="round"/>`,
    `<g fill="${ink}" stroke="#0c0c0c" stroke-width="1">${marks}</g>`,
    `</svg>\n`,
  ].join("");
}

const mean = (values: number[]) => values.reduce((a, b) => a + b, 0) / values.length;
const pct = (value: number) => `${(value * 100).toFixed(1)}%`;

const asked = process.argv[2] ? Number(process.argv[2]) : null;
const runs: { seed: number; talon: Run; timer: Run }[] = [];
for (let seed = 1; seed <= SEEDS; seed++) runs.push({ seed, talon: await runTalon(seed), timer: await runTimer(seed) });

const average = {
  talon: mean(runs.map((run) => run.talon.nearHigh)),
  timer: mean(runs.map((run) => run.timer.nearHigh)),
};
// The market whose two results sit closest to the average of all of them.
const typical = [...runs].sort(
  (a, b) =>
    Math.hypot(a.talon.nearHigh - average.talon, a.timer.nearHigh - average.timer) -
    Math.hypot(b.talon.nearHigh - average.talon, b.timer.nearHigh - average.timer),
)[0]!;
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
const from = picked.talon.path[0]![0] + SKIP_HOURS * HOUR;
const timer = shown(picked.timer, from);
const talon = shown(picked.talon, from);
console.log(
  `\ndrawing days 2 to 4 of market ${picked.seed}${asked ? "" : " (closest to the average)"}:` +
    ` over its week, timer ${pct(picked.timer.nearHigh)} near the high and talon ${pct(picked.talon.nearHigh)}.` +
    ` In the picture: ${timer.buys.length} timer buys, ${talon.buys.length} talon buys.`,
);

const prices = [...talon.path, ...timer.path].map((point) => point[1]);
const range = { from, lo: Math.min(...prices), hi: Math.max(...prices) };
const web = resolve(dirname(fileURLToPath(import.meta.url)), "../../web");
writeFileSync(resolve(web, "figure-timer.svg"), draw(timer, range, "#b4b4b4"));
writeFileSync(resolve(web, "figure-talon.svg"), draw(talon, range, "#ee6a3b"));
console.log(`wrote ${resolve(web, "figure-timer.svg")} and figure-talon.svg`);
