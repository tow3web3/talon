import assert from "node:assert/strict";
import { test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { ClaudeBrain } from "../src/brain/claude";
import { RuleBrain } from "../src/brain/rules";
import type { BrainContext } from "../src/core/brain";
import { TalonEngine } from "../src/core/engine";
import { TUNABLE_BOUNDS } from "../src/core/params";
import { Runtime } from "../src/core/runtime";
import { SimMarket } from "../src/sim/market";

type ParseParams = Record<string, any>;

/** A stand-in for the SDK client that records the request and returns a canned reply. */
function fakeClient(reply: unknown | (() => never)) {
  const calls: ParseParams[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (params: ParseParams) => {
          calls.push(params);
          if (typeof reply === "function") return (reply as () => never)();
          return reply;
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const decision = {
  regime: "accumulation",
  depthScale: 0.9,
  sizeScale: 1.2,
  minProfit: 0.15,
  sellParticipation: 0.08,
  pauseBuys: false,
  pauseSells: false,
  confidence: 0.7,
  note: "Down 14% from the 12-hour high on fading selling. Buying slightly larger.",
};

const NOW = Date.UTC(2026, 11, 22, 14, 30);
const MIN = 60_000;

const context = {
  t: NOW,
  mode: "paper",
  market: { price: 0.00000343712345, ret1h: -0.1234567 },
  candles: [[NOW - 25 * MIN, 0.0000034111111, 2, 3, 4, 5, 6]],
  features: { volRatio: 1.23456789, swings: [[NOW - 90 * MIN, 0.0000031, -1]] },
  recentTrades: [{ t: NOW - 7 * MIN, side: "buy", sol: 0.5, tokens: 150000, price: 0.0000033333, reason: "dip rung 2", tier: 2, signature: "5hSig" }],
  history: [{ t: NOW - 40 * MIN, minutesAgo: 40, regime: "ranging", note: "Quiet range.", outcome: null, retSoFar: -0.0123456 }],
  tunables: {},
} as unknown as BrainContext;

test("asks Claude with the documented request shape and returns its decision", async () => {
  const { client, calls } = fakeClient({ stop_reason: "end_turn", parsed_output: decision });
  const result = await new ClaudeBrain({ client }).review(context);

  assert.deepEqual(result, { ...decision, source: "claude" });
  const request = calls[0]!;
  assert.equal(request.model, "claude-opus-5-6");
  assert.equal(request.fallbacks, "default");
  assert.deepEqual(request.betas, ["server-side-fallback-2026-07-01"]);
  assert.equal(request.output_config.effort, "medium");
  assert.ok(request.output_config.format, "a structured output format is attached");
  assert.equal(request.thinking, undefined, "thinking is left to the model default");
  assert.match(request.system, /never place an order/);
  assert.match(request.system, /"history" lists your own latest decisions/);
  assert.match(request.system, /depthScale down by 0\.2, sizeScale up by 0\.2/, "the risk limits are stated with their real values");
  assert.match(request.system, /down 18% or more in an hour, or 45% under the 24-hour high/);

  // Only numbers reach the model, rounded to keep the request small.
  const sent = JSON.parse(request.messages[0].content);
  assert.equal(sent.market.price, 0.0000034371);
  assert.equal(sent.market.ret1h, -0.12346);
  assert.equal(sent.features.volRatio, 1.2346);

  // Clock times are sent as minutes ago, never as raw timestamps that rounding would blur.
  assert.equal(sent.time, "2026-12-22T14:30:00.000Z");
  assert.equal(sent.t, undefined);
  assert.deepEqual(sent.candles[0], [25, 0.0000034111, 2, 3, 4, 5, 6]);
  assert.deepEqual(sent.features.swings[0], [90, 0.0000031, -1]);
  assert.deepEqual(sent.recentTrades[0], { minutesAgo: 7, side: "buy", sol: 0.5, tokens: 150000, price: 0.0000033333, reason: "dip rung 2", tier: 2 });
  assert.deepEqual(sent.history[0], { minutesAgo: 40, regime: "ranging", note: "Quiet range.", outcome: null, retSoFar: -0.012346 });
  assert.ok(!/\d{12}/.test(request.messages[0].content), "no raw timestamp is left in the request");
});

for (const stop of ["refusal", "schema_enforcement_failed", "max_tokens"]) {
  test(`discards a reply that stopped with ${stop}`, async () => {
    const errors: string[] = [];
    const { client } = fakeClient({ stop_reason: stop, parsed_output: stop === "max_tokens" ? decision : null });
    const result = await new ClaudeBrain({ client, onError: (m) => errors.push(m) }).review(context);
    assert.equal(result, null);
    assert.match(errors[0]!, new RegExp(stop));
  });
}

test("survives API failures without throwing", async () => {
  const errors: string[] = [];
  const { client } = fakeClient(() => {
    throw new Anthropic.AuthenticationError(401, undefined, "invalid x-api-key", new Headers());
  });
  const result = await new ClaudeBrain({ client, onError: (m) => errors.push(m) }).review(context);
  assert.equal(result, null);
  assert.match(errors[0]!, /credentials were rejected/);
});

test("whatever Claude proposes, the engine only accepts values inside the hard bounds", async () => {
  const wild = { ...decision, depthScale: 0, sizeScale: 500, minProfit: -1, sellParticipation: 9, note: "x".repeat(2000) };
  const { client } = fakeClient({ stop_reason: "end_turn", parsed_output: wild });
  const brain = new ClaudeBrain({ client });
  Object.defineProperty(brain, "blocking", { value: true }); // wait for each review so the test is deterministic
  const engine = new TalonEngine();
  const runtime = new Runtime({ mode: "sim", venue: new SimMarket({ seed: 3 }), engine, brain, brainIntervalSec: 600 });
  for (let i = 0; i < 1000; i++) await runtime.step();

  const dials = engine.tunables;
  assert.equal(dials.depthScale, TUNABLE_BOUNDS.depthScale[0]);
  assert.equal(dials.sizeScale, TUNABLE_BOUNDS.sizeScale[1]);
  assert.equal(dials.minProfit, TUNABLE_BOUNDS.minProfit[0]);
  assert.equal(dials.sellParticipation, TUNABLE_BOUNDS.sellParticipation[1]);

  const entry = runtime.snapshot().journal.at(-1)!;
  assert.equal(entry.source, "claude");
  assert.equal(entry.note.length, 280, "log entries are cut to a fixed length");
});

test("falls back to default settings when the strategist goes quiet", async () => {
  let alive = true;
  const brain = {
    blocking: true,
    review: async () => (alive ? { ...decision, depthScale: 2, note: "", source: "claude" as const } : null),
  };
  const engine = new TalonEngine();
  const runtime = new Runtime({
    mode: "sim",
    venue: new SimMarket({ seed: 3 }),
    engine,
    brain: brain as never,
    brainIntervalSec: 300,
    brainStaleSec: 1800,
  });
  for (let i = 0; i < 400; i++) await runtime.step();
  assert.equal(engine.tunables.depthScale, 2);

  alive = false;
  for (let i = 0; i < 500; i++) await runtime.step(); // more than 30 simulated minutes of silence
  assert.equal(engine.tunables.depthScale, 1);
  assert.equal(runtime.snapshot().journal.at(-1)!.source, "system");
});

/** The few numbers the rulebook reads, with everything else calm. */
function reading(t: number, market: Record<string, number>): BrainContext {
  return {
    t,
    market: { ret1h: 0, ret4h: 0, trend: 0, drawdownFrom24hHigh: 0, netFlow1hSol: 0, volume1hSol: 50, solReserve: 300, ...market },
    position: { premium: 0 },
  } as unknown as BrainContext;
}

test("the rulebook waits for two matching readings before it moves the dials", async () => {
  const brain = new RuleBrain();
  const quiet = {};
  const climbing = { ret4h: 0.2, trend: 1 };
  const minute = 60_000;

  assert.equal((await brain.review(reading(0, quiet))).regime, "ranging");
  const first = await brain.review(reading(10 * minute, climbing));
  assert.equal(first.regime, "ranging", "one reading is not enough");
  assert.equal(first.note, "");
  assert.equal((await brain.review(reading(20 * minute, quiet))).regime, "ranging", "a blip leaves no trace");

  await brain.review(reading(30 * minute, climbing));
  const second = await brain.review(reading(40 * minute, climbing));
  assert.equal(second.regime, "uptrend");
  assert.match(second.note, /Up 20\.0% over four hours/);
});

test("the rulebook reacts to a sell-off at once", async () => {
  const brain = new RuleBrain();
  await brain.review(reading(0, {}));
  const crash = await brain.review(reading(600_000, { ret1h: -0.25 }));
  assert.equal(crash.regime, "capitulation");
  assert.match(crash.note, /down 25\.0% in the last hour/);
});
