import assert from "node:assert/strict";
import { test } from "node:test";
import { extractFeatures, findSwings } from "../src/brain/features";
import { govern, MAX_STEP } from "../src/brain/governor";
import { Ledger } from "../src/brain/ledger";
import type { Brain, BrainContext, BrainDecision, Candle } from "../src/core/brain";
import { TalonEngine } from "../src/core/engine";
import { DEFAULT_TUNABLES, TUNABLE_BOUNDS, type Tunables } from "../src/core/params";
import { Runtime } from "../src/core/runtime";
import type { Execution, Fill, Tick, Venue } from "../src/core/types";
import { SimMarket } from "../src/sim/market";

const MINUTE = 60_000;
const RUNGS = [0.06, 0.1, 0.14, 0.19, 0.25];

/** One point a minute through a list of [minutes, price] legs, each a straight line from the previous price. */
function path(start: number, legs: [minutes: number, to: number][]): [number, number][] {
  const series: [number, number][] = [[0, start]];
  let price = start;
  for (const [minutes, to] of legs) {
    for (let i = 1; i <= minutes; i++) series.push([series.length * MINUTE, price + ((to - price) * i) / minutes]);
    price = to;
  }
  return series;
}

function features(series: [number, number][], candles: Candle[] = []) {
  return extractFeatures({ now: series[series.length - 1]![0], series, candles, volPerMin: 0.004, rungDepths: RUNGS, lookbackMin: 720 });
}

const near = (actual: number, expected: number, tolerance = 1e-9) =>
  assert.ok(Math.abs(actual - expected) <= tolerance, `${actual} is not within ${tolerance} of ${expected}`);

// ---------- features ----------

test("measures each past dip the way the engine defines one", () => {
  const series = path(100, [
    [60, 100],
    [30, 89], // an 11% dip
    [60, 100],
    [30, 100],
    [60, 80], // a 20% dip
    [120, 101],
    [30, 101],
  ]);
  const { dips } = features(series);
  assert.equal(dips.count, 2);
  near(dips.deepest, 0.2);
  near(dips.medianDepth, 0.155);
  assert.deepEqual(dips.reachedRung, [2, 2, 1, 1, 0], "both dips reached the first two rungs, one reached the next two, none the last");
  assert.ok(dips.medianBounce1h > 0.1, "price rebounded more than 10% in the hour after each low");
  assert.ok(dips.medianMinutesToLow > 10 && dips.medianMinutesToLow < 45);
  assert.equal(dips.open, null);
});

test("reports the dip in progress separately from finished ones", () => {
  const series = path(100, [
    [60, 100],
    [40, 90],
    [10, 92],
  ]);
  const { dips } = features(series);
  assert.equal(dips.count, 0, "a dip that has not recovered is not a finished dip");
  assert.ok(dips.open);
  near(dips.open.depth, 0.1);
  assert.equal(dips.open.minutesSinceLow, 10);
  near(dips.open.bounce, 92 / 90 - 1);
});

test("finds the chart's turning points and whether lows are rising", () => {
  const series = path(100, [
    [30, 120],
    [30, 105],
    [30, 130],
    [30, 115],
    [30, 140],
  ]);
  const swings = findSwings(series, 0.05);
  assert.deepEqual(
    swings.map(([, price, kind]) => [Math.round(price), kind]),
    [
      [100, -1],
      [120, 1],
      [105, -1],
      [130, 1],
      [115, -1],
    ],
    "the climb still in progress is not reported as a high",
  );
  const f = features(series);
  near(f.lastLowVsPrevious!, 115 / 105 - 1);
  near(f.lastHighVsPrevious!, 130 / 120 - 1);
  assert.equal(f.rangePosition24h, 1, "price is at the top of its range");
});

test("turns candles into flow and volume readings", () => {
  // Two hours of balanced trading, then an hour where sellers outweigh buyers three to one on double the volume.
  const candles: Candle[] = [];
  for (let i = 0; i < 24; i++) candles.push([i * 5 * MINUTE, 1, 1, 1, 1, 2, 0]);
  for (let i = 24; i < 36; i++) candles.push([i * 5 * MINUTE, 1, 1, 1, 1, 4, -2]);
  const f = features(path(1, [[180, 1]]), candles);
  near(f.flow.imbalance1h, -0.5);
  near(f.flow.imbalance15m, -0.5);
  near(f.flow.shift1h, -0.5, 1e-9);
  near(f.flow.imbalance4h, -24 / 96);
  near(f.relVolume1h, 48 / (96 / 3), 1e-9);
});

test("stays finite on an empty or flat history", () => {
  for (const series of [[], [[0, 1]], path(1, [[200, 1]])] as [number, number][][]) {
    const f = extractFeatures({ now: 0, series, candles: [], volPerMin: 0, rungDepths: [], lookbackMin: 720 });
    const numbers = JSON.stringify(f).match(/-?\d+(\.\d+)?(e-?\d+)?/g) ?? [];
    assert.ok(numbers.every((n) => Number.isFinite(Number(n))));
    assert.ok(!JSON.stringify(f).includes("null,null"), "no NaN slipped into the output");
    assert.equal(f.dips.count, 0);
  }
});

// ---------- risk limits ----------

const calm = { ret1h: 0, drawdownFrom24hHigh: 0.05, volume1hSol: 20, solReserve: 300 };
const neutral: Tunables = { ...DEFAULT_TUNABLES };

test("a move toward caution applies in full, at once", () => {
  const { dials, held, overridden } = govern(neutral, { depthScale: 2.2, sizeScale: 0.3, minProfit: 0.4, sellParticipation: 0.02, pauseBuys: true }, calm);
  assert.deepEqual(dials, { depthScale: 2.2, sizeScale: 0.3, minProfit: 0.4, sellParticipation: 0.02, pauseBuys: true, pauseSells: false });
  assert.deepEqual([held, overridden], [[], []]);
});

test("a move toward more risk advances one step per review", () => {
  const asked = { depthScale: 0.6, sizeScale: 1.5, minProfit: TUNABLE_BOUNDS.minProfit[0], sellParticipation: TUNABLE_BOUNDS.sellParticipation[1] };
  const first = govern(neutral, asked, calm);
  near(first.dials.depthScale, 1 - MAX_STEP.depthScale);
  near(first.dials.sizeScale, 1 + MAX_STEP.sizeScale);
  near(first.dials.minProfit, neutral.minProfit - MAX_STEP.minProfit);
  near(first.dials.sellParticipation, neutral.sellParticipation + MAX_STEP.sellParticipation);
  assert.deepEqual(first.held, ["depthScale", "sizeScale", "minProfit", "sellParticipation"]);

  // Asked again and again, the dials get there, and never past the hard bounds.
  let dials = first.dials;
  for (let i = 0; i < 10; i++) dials = govern(dials, asked, calm).dials;
  near(dials.depthScale, TUNABLE_BOUNDS.depthScale[0]);
  near(dials.sizeScale, TUNABLE_BOUNDS.sizeScale[1]);
  near(dials.minProfit, TUNABLE_BOUNDS.minProfit[0]);
  near(dials.sellParticipation, TUNABLE_BOUNDS.sellParticipation[1]);
});

test("low confidence halves the step toward risk, and never slows a move toward caution", () => {
  const unsure = govern(neutral, { depthScale: 0.6, sizeScale: 0.4 }, calm, 0.3);
  near(unsure.dials.depthScale, 1 - MAX_STEP.depthScale / 2);
  near(unsure.dials.sizeScale, 0.4);
});

test("in a sell-off, buys are never shallower or larger than the default, whatever is asked", () => {
  for (const market of [
    { ...calm, ret1h: -0.2 },
    { ...calm, drawdownFrom24hHigh: 0.5 },
  ]) {
    const aggressive: Tunables = { ...neutral, depthScale: 0.7, sizeScale: 1.4 };
    const result = govern(aggressive, { depthScale: 0.6, sizeScale: 1.5 }, market);
    assert.equal(result.dials.depthScale, 1, "pulled straight back to the default, not one step at a time");
    assert.equal(result.dials.sizeScale, 1);
    assert.deepEqual(result.overridden, ["depthScale", "sizeScale"]);
    assert.equal(result.stress, "a sell-off");
  }
  const careful = govern(neutral, { depthScale: 1.8, sizeScale: 0.5 }, { ...calm, ret1h: -0.3 });
  assert.deepEqual([careful.dials.depthScale, careful.dials.sizeScale, careful.stress], [1.8, 0.5, null], "a careful answer is left alone");
});

test("in thin trading, buys are not enlarged and sells are not sped up", () => {
  const result = govern(neutral, { sizeScale: 1.2, sellParticipation: neutral.sellParticipation + 0.02, depthScale: 0.9 }, { ...calm, volume1hSol: 0.1 });
  assert.equal(result.dials.sizeScale, 1);
  assert.equal(result.dials.sellParticipation, neutral.sellParticipation);
  near(result.dials.depthScale, 0.9);
  assert.equal(result.stress, "thin trading");
});

test("malformed answers change nothing", () => {
  const result = govern(neutral, { depthScale: Number.NaN, sizeScale: "big", minProfit: null, pauseBuys: "yes" } as never, calm, "high");
  assert.deepEqual(result.dials, neutral);
});

// ---------- decision ledger ----------

const call = (t: number, over: Partial<Tunables> = {}, regime: BrainDecision["regime"] = "ranging") => ({
  t,
  source: "claude" as const,
  regime,
  dials: { ...neutral, ...over },
  confidence: 0.8,
  limited: [],
  note: "",
  price: 100,
  drawdown: 0.1,
});

const fill = (t: number, side: Fill["side"], sol: number, tokens: number): Fill => ({ t, side, sol, tokens, price: sol / tokens, reason: "" });

test("the ledger writes down changes of mind, not every identical answer", () => {
  const ledger = new Ledger();
  assert.equal(ledger.record(call(0), 0), true);
  assert.equal(ledger.record(call(5 * MINUTE), 0), false, "same call five minutes later");
  assert.equal(ledger.record(call(10 * MINUTE, { depthScale: 1.3 }), 0), true, "a dial moved");
  assert.equal(ledger.record(call(15 * MINUTE, { depthScale: 1.3 }, "distribution"), 0), true, "the regime changed");
  assert.equal(ledger.record(call(50 * MINUTE, { depthScale: 1.3 }, "distribution"), 0), true, "unchanged, but half an hour has passed");
  assert.equal(ledger.recent(50 * MINUTE, 100).length, 4);
});

test("an hour later, each decision is graded on what price and the bot did next", () => {
  const ledger = new Ledger();
  ledger.record(call(0), 1.5);
  ledger.onTick(10 * MINUTE, 90, 1.5);
  ledger.onFill(fill(10 * MINUTE, "buy", 2, 0.022)); // bought at about 90.9
  ledger.onTick(30 * MINUTE, 112, 1.5);
  ledger.onFill(fill(30 * MINUTE, "sell", 1.1, 0.01));

  const pending = ledger.recent(30 * MINUTE, 112)[0]!;
  assert.equal(pending.outcome, null);
  near(pending.retSoFar!, 0.12);

  ledger.onTick(60 * MINUTE, 105, 1.9);
  ledger.onFill(fill(61 * MINUTE, "buy", 5, 0.05)); // after the window: not counted
  const graded = ledger.recent(61 * MINUTE, 105)[0]!;
  assert.equal(graded.retSoFar, null);
  assert.equal(graded.minutesAgo, 61);
  const outcome = graded.outcome!;
  assert.equal(outcome.minutes, 60);
  near(outcome.ret, 0.05);
  near(outcome.maxUp, 0.12);
  near(outcome.maxDown, -0.1);
  assert.deepEqual([outcome.buys, outcome.buySol, outcome.sells, outcome.sellSol], [1, 2, 1, 1.1]);
  near(outcome.buysVsEnd!, 105 / (2 / 0.022) - 1);
  near(outcome.realizedSol, 0.4);
});

test("a restart keeps graded decisions and drops windows nobody watched to the end", () => {
  const ledger = new Ledger();
  ledger.record(call(0), 0);
  ledger.onTick(60 * MINUTE, 110, 0);
  ledger.record(call(70 * MINUTE, { sizeScale: 0.5 }), 0);
  const saved = JSON.parse(JSON.stringify(ledger.export()));

  const soon = new Ledger();
  soon.import(saved, 80 * MINUTE);
  assert.equal(soon.recent(80 * MINUTE, 110).length, 2, "back within the hour: the open window carries on");

  const late = new Ledger();
  late.import(saved, 5 * 60 * MINUTE);
  const kept = late.recent(5 * 60 * MINUTE, 110);
  assert.equal(kept.length, 1);
  near(kept[0]!.outcome!.ret, 0.1);

  const broken = new Ledger();
  broken.import("not a ledger", 0);
  broken.import([null, { t: "x" }, {}], 0);
  assert.equal(broken.recent(0, 1).length, 0);
});

// ---------- in the loop ----------

/** A market that follows a script: one tick every five seconds, steady volume, no fills. */
class ScriptedMarket implements Venue {
  private i = 0;
  constructor(private readonly priceAt: (minute: number) => number) {}
  async nextTick(): Promise<Tick> {
    const t = this.i++ * 5_000;
    const price = this.priceAt(t / MINUTE);
    return { t, price, solReserve: 300, tokenReserve: 300 / price, netFlowSol: 0, volumeSol: 0.01 };
  }
  async buy(_sol: number): Promise<Execution | null> {
    return null;
  }
  async sell() {
    return null;
  }
  async claimFees() {
    return 0;
  }
}

const greedy: Omit<BrainDecision, "source"> = {
  regime: "accumulation",
  depthScale: 0.6,
  sizeScale: 1.5,
  minProfit: 0.12,
  sellParticipation: 0.1,
  pauseBuys: false,
  pauseSells: false,
  confidence: 0.9,
  note: "",
};

function recorder(reply: Omit<BrainDecision, "source">) {
  const contexts: BrainContext[] = [];
  const brain: Brain = {
    blocking: true,
    review: async (context) => {
      contexts.push(structuredClone(context));
      return { ...reply, source: "claude" };
    },
  };
  return { brain, contexts };
}

async function run(runtime: Runtime, minutes: number) {
  for (let i = 0; i < minutes * 12; i++) await runtime.step();
}

test("a greedy strategist moves the engine one step per review, and its record says so", async () => {
  const { brain, contexts } = recorder(greedy);
  const engine = new TalonEngine();
  const runtime = new Runtime({ mode: "paper", venue: new ScriptedMarket(() => 0.000001), engine, brain, brainIntervalSec: 600 });

  await run(runtime, 20); // warm-up is 15 minutes: one review so far
  assert.equal(contexts.length, 1);
  near(engine.tunables.depthScale, 0.8);
  near(engine.tunables.sizeScale, 1.2);

  await run(runtime, 10);
  near(engine.tunables.depthScale, 0.6);
  near(engine.tunables.sizeScale, 1.4);

  await run(runtime, 10);
  near(engine.tunables.sizeScale, 1.5);

  const seen = contexts[2]!.history;
  assert.equal(seen.length, 2, "the third review is shown the first two decisions");
  assert.deepEqual(seen[0]!.limited, ["depthScale", "sizeScale"]);
  near(seen[0]!.dials.depthScale, 0.8);
  assert.equal(seen[1]!.minutesAgo, 10);
});

test("a sell-off pulls a greedy strategist's dials back to the defaults and says so in the log", async () => {
  const { brain } = recorder(greedy);
  const engine = new TalonEngine();
  // Flat for 80 minutes, then down 30% over the next 20.
  const priceAt = (minute: number) => 0.000001 * (minute < 80 ? 1 : Math.max(0.7, 1 - (0.3 * (minute - 80)) / 20));
  const runtime = new Runtime({ mode: "paper", venue: new ScriptedMarket(priceAt), engine, brain, brainIntervalSec: 600 });

  await run(runtime, 78);
  near(engine.tunables.depthScale, 0.6);
  near(engine.tunables.sizeScale, 1.5);

  await run(runtime, 30);
  assert.equal(engine.tunables.depthScale, 1);
  assert.equal(engine.tunables.sizeScale, 1);
  const notes = runtime.snapshot().journal.filter((entry) => entry.source === "system");
  assert.equal(notes.length, 1, "said once, not at every review");
  assert.match(notes[0]!.note, /Risk limits overrode the strategist during a sell-off/);
});

test("every review is handed computed readings and the strategist's graded record", async () => {
  const { brain, contexts } = recorder({ ...greedy, depthScale: 1, sizeScale: 1, regime: "ranging" });
  const engine = new TalonEngine();
  const runtime = new Runtime({ mode: "sim", venue: new SimMarket({ seed: 4 }), engine, brain, brainIntervalSec: 600 });
  await run(runtime, 6 * 60);

  const last = contexts[contexts.length - 1]!;
  assert.ok(last.features.historyHours > 5.8, "the last review, at most ten minutes before the end, saw the whole run");
  assert.ok(last.features.swings.length > 0);
  assert.equal(last.features.dips.reachedRung.length, engine.params.tiers.length);
  const graded = last.history.filter((decision) => decision.outcome);
  assert.ok(graded.length >= 5, "an unchanged call is still written down and graded every half hour");
  assert.ok(graded.every((decision) => Number.isFinite(decision.outcome!.ret) && decision.outcome!.minutes >= 60));

  // What the model is sent is numbers and its own notes: count them, and check nothing is NaN.
  const sent = JSON.stringify(last);
  assert.ok(!/NaN|Infinity|undefined/.test(sent));

  const published = runtime.snapshot().decisions;
  assert.ok(published.length > 0 && published.length <= 8);
});

test("the decision record survives a restart", async () => {
  const { brain } = recorder({ ...greedy, depthScale: 1.4, sizeScale: 0.8 });
  const first = new Runtime({ mode: "sim", venue: new SimMarket({ seed: 4 }), engine: new TalonEngine(), brain, brainIntervalSec: 600 });
  await run(first, 4 * 60);
  const before = first.snapshot();
  const saved = JSON.parse(JSON.stringify(first.exportState()));

  const second = new Runtime({ mode: "sim", venue: new SimMarket({ seed: 4 }), engine: new TalonEngine(), brain, brainIntervalSec: 600 });
  second.importState(saved, before.t);
  const after = second.snapshot().decisions;
  assert.deepEqual(
    after.filter((d) => d.outcome).map((d) => [d.t, d.outcome]),
    before.decisions.filter((d) => d.outcome).map((d) => [d.t, d.outcome]),
  );

  // A file saved before the ledger existed still loads.
  delete saved.decisions;
  const old = new Runtime({ mode: "sim", venue: new SimMarket({ seed: 4 }), engine: new TalonEngine(), brain });
  old.importState(saved, before.t);
  assert.deepEqual(old.snapshot().decisions, []);
});

/** A scripted market that fills every buy and keeps a list of them. */
class FillingMarket extends ScriptedMarket {
  buys: number[] = [];
  override async buy(sol: number) {
    this.buys.push(sol);
    return { sol, tokens: sol / 0.0000004 };
  }
}

// Flat for ten minutes, then down 60% in four: the bot comes out of its 15-minute warm-up in the middle of a collapse.
const collapse = (minute: number) => 0.000001 * (minute < 10 ? 1 : Math.max(0.4, 1 - (0.6 * (minute - 10)) / 4));

test("no order goes out before the strategist's first review has been answered", async () => {
  const market = new FillingMarket(collapse);
  let asked = 0;
  let answer: (decision: BrainDecision | null) => void = () => {};
  // Like Claude: the loop does not wait for the answer, which takes a few seconds to come.
  const brain: Brain = {
    blocking: false,
    review: () => {
      asked++;
      return new Promise((resolve) => (answer = resolve));
    },
  };
  const runtime = new Runtime({ mode: "paper", venue: market, engine: new TalonEngine({ seedSol: 5 }), brain, brainIntervalSec: 600 });

  await run(runtime, 17); // two minutes past the warm-up, the strategist still thinking
  assert.equal(asked, 1);
  assert.deepEqual(market.buys, [], "the engine waits for it");

  answer({ ...greedy, regime: "capitulation", pauseBuys: true, source: "claude" });
  await run(runtime, 10);
  assert.deepEqual(market.buys, [], "and its pause is in force before any order");
});

test("when the strategist cannot answer, the engine goes ahead on its default settings", async () => {
  const market = new FillingMarket(collapse);
  const brain: Brain = { blocking: false, review: async () => null };
  const runtime = new Runtime({ mode: "paper", venue: market, engine: new TalonEngine({ seedSol: 5 }), brain, brainIntervalSec: 600 });

  await run(runtime, 15);
  assert.deepEqual(market.buys, [], "nothing during the warm-up");
  await run(runtime, 10);
  assert.ok(market.buys.length > 0, "the fall is bought once the failed review is out of the way");
});
