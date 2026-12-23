/**
 * Runs the same simulated markets three ways and prints what each did with the fees:
 *   talon     dip-sized buys, slow sells into strength (this bot)
 *   interval  spend every claimed fee on a market buy at a fixed interval, never sell
 *   none      no bot at all
 *
 *   npm run compare -- [days] [seeds]
 *
 * The market is synthetic, so treat this as a check on the rules, not a forecast.
 */
import { RollingHigh } from "./core/rolling";
import { FallTracker } from "./sim/falls";
import { SimMarket } from "./sim/market";
import { createSim } from "./sim/run";

const days = Number(process.argv[2] ?? 7);
const seeds = Number(process.argv[3] ?? 12);

interface Row {
  /** Share of the SOL spent on buys made within 10% of the 12-hour high. */
  nearHigh: number;
  /** Share of the SOL spent on buys made more than 30% under the 12-hour high. */
  deep: number;
  feesSol: number;
  spentSol: number;
  tokens: number;
  avgBuy: number;
  twap: number;
  finalPrice: number;
  chestSol: number;
  realizedSol: number;
  buys: number;
  sells: number;
  /** The furthest the price fell under its 12-hour high. */
  deepestFall: number;
  /** Share of the time the price spent more than 20% under its 12-hour high. */
  farUnder: number;
  /** When each order was placed, in hours from the start. The slices of one order count once. */
  orderHours: number[];
}

/** Buys this close together are slices of one order. */
const SAME_ORDER_MS = 5 * 60_000;

/** Optional engine overrides for tuning runs, e.g. TALON_PARAMS='{"lookbackMin":360}'. */
const params = JSON.parse(process.env.TALON_PARAMS ?? "{}");
const tunables = JSON.parse(process.env.TALON_TUNABLES ?? "{}");
const strategist = process.env.TALON_STRATEGIST !== "off";

async function runTalon(seed: number): Promise<Row> {
  const sim = createSim({ market: { seed }, params, tunables, strategist });
  const high = new RollingHigh(12 * 3_600_000);
  const falls = new FallTracker();
  let priceSum = 0;
  let ticks = 0;
  let nearHigh = 0;
  let deep = 0;
  let startedAt: number | null = null;
  let lastBuyAt = -Infinity;
  const orderHours: number[] = [];
  sim.runtime.on((event) => {
    if (event.type === "tick") {
      startedAt ??= event.t;
      high.push(event.t, event.price);
      falls.push(event.t, event.price);
      priceSum += event.price;
      ticks++;
    } else if (event.type === "trade" && event.fill.side === "buy" && high.value > 0) {
      const depth = 1 - event.fill.price / high.value;
      if (depth < 0.1) nearHigh += event.fill.sol;
      if (depth > 0.3) deep += event.fill.sol;
      if (event.fill.t - lastBuyAt > SAME_ORDER_MS) orderHours.push((event.fill.t - (startedAt ?? event.fill.t)) / 3_600_000);
      lastBuyAt = event.fill.t;
    }
  });
  await sim.advance(days * 24);
  const tr = sim.engine.treasury;
  return {
    nearHigh: tr.boughtSol > 0 ? nearHigh / tr.boughtSol : 0,
    deep: tr.boughtSol > 0 ? deep / tr.boughtSol : 0,
    feesSol: tr.feesClaimedSol,
    spentSol: tr.boughtSol,
    tokens: tr.tokens,
    avgBuy: tr.boughtTokens > 0 ? tr.boughtSol / tr.boughtTokens : 0,
    twap: priceSum / ticks,
    finalPrice: sim.market.price,
    chestSol: tr.sol,
    realizedSol: tr.realizedPnlSol,
    buys: tr.buys,
    sells: tr.sells,
    deepestFall: falls.deepest,
    farUnder: falls.farShare,
    orderHours,
  };
}

async function runInterval(seed: number, buyBack: boolean): Promise<Row> {
  const market = new SimMarket({ seed });
  const steps = Math.round((days * 86_400) / market.config.stepSec);
  const claimEvery = Math.round(600 / market.config.stepSec);
  let fees = 0;
  let spent = 0;
  let tokens = 0;
  let buys = 0;
  let priceSum = 0;
  let nearHigh = 0;
  let deep = 0;
  const high = new RollingHigh(12 * 3_600_000);
  const falls = new FallTracker();
  for (let i = 1; i <= steps; i++) {
    market.step();
    high.push(market.t, market.price);
    falls.push(market.t, market.price);
    priceSum += market.price;
    if (i % claimEvery === 0) {
      const claimed = await market.claimFees();
      fees += claimed;
      if (buyBack && claimed > 0.01) {
        const bought = (await market.buy(claimed)).tokens;
        const depth = 1 - claimed / bought / high.value;
        if (depth < 0.1) nearHigh += claimed;
        if (depth > 0.3) deep += claimed;
        tokens += bought;
        spent += claimed;
        buys++;
      }
    }
  }
  return {
    nearHigh: spent > 0 ? nearHigh / spent : 0,
    deep: spent > 0 ? deep / spent : 0,
    feesSol: fees,
    spentSol: spent,
    tokens,
    avgBuy: tokens > 0 ? spent / tokens : 0,
    twap: priceSum / steps,
    finalPrice: market.price,
    chestSol: fees - spent,
    realizedSol: 0,
    buys,
    sells: 0,
    deepestFall: falls.deepest,
    farUnder: falls.farShare,
    orderHours: [],
  };
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;

const talon: Row[] = [];
const interval: Row[] = [];
const none: Row[] = [];
for (let seed = 1; seed <= seeds; seed++) {
  talon.push(await runTalon(seed));
  interval.push(await runInterval(seed, true));
  none.push(await runInterval(seed, false));
}

const start = new SimMarket().price;
const line = (name: string, rows: Row[]) => {
  const bought = rows.filter((r) => r.spentSol > 0);
  const share = (pick: (r: Row) => number) => (bought.length ? (mean(bought.map(pick)) * 100).toFixed(0).padStart(3) + "%" : " n/a");
  const worth = rows.map((r) => r.chestSol + r.tokens * r.finalPrice);
  console.log(
    [
      name.padEnd(9),
      `fees ${mean(rows.map((r) => r.feesSol)).toFixed(1).padStart(6)} SOL`,
      `buys ${mean(rows.map((r) => r.buys)).toFixed(0).padStart(4)}`,
      `sells ${mean(rows.map((r) => r.sells)).toFixed(0).padStart(4)}`,
      `spent near the high ${share((r) => r.nearHigh)}`,
      `spent 30%+ under it ${share((r) => r.deep)}`,
      `treasury worth ${mean(worth).toFixed(1).padStart(6)} SOL`,
      `realised ${mean(rows.map((r) => r.realizedSol)).toFixed(2).padStart(6)} SOL`,
      `deepest fall ${(mean(rows.map((r) => r.deepestFall)) * 100).toFixed(1)}%`,
      `time 20%+ under the high ${(mean(rows.map((r) => r.farUnder)) * 100).toFixed(1).padStart(4)}%`,
      `price x${median(rows.map((r) => r.finalPrice / start)).toFixed(2)} (median)`,
    ].join("  |  "),
  );
};

console.log(`${seeds} simulated markets, ${days} days each\n`);
line("talon", talon);
line("interval", interval);
line("none", none);

// How soon and how often talon is seen buying.
const active = talon.filter((r) => r.orderHours.length > 1);
if (active.length) {
  const longestWait = (hours: number[]) => Math.max(...hours.slice(1).map((hour, i) => hour - hours[i]!));
  console.log(
    `\ntalon's pace: ${(mean(active.map((r) => r.orderHours.length)) / days).toFixed(1)} buy orders a day` +
      `, the first ${mean(active.map((r) => r.orderHours[0]!)).toFixed(1)} hours after it starts` +
      `, the longest wait between two ${mean(active.map((r) => longestWait(r.orderHours))).toFixed(1)} hours on average` +
      ` (${Math.max(...active.map((r) => longestWait(r.orderHours))).toFixed(1)} at worst).` +
      ` The slices of one order count once.`,
  );
}
