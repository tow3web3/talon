import assert from "node:assert/strict";
import { test } from "node:test";
import { TalonEngine } from "../src/core/engine";
import { TUNABLE_BOUNDS, type Params, type Tunables } from "../src/core/params";
import type { Fill, Order, Tick } from "../src/core/types";

const STEP_MS = 5_000;
const POOL_SOL = 300;

/** Drives an engine along a price path, filling every order at the tick price. */
class Harness {
  readonly engine: TalonEngine;
  readonly fills: Fill[] = [];
  t = Date.UTC(2026, 0, 1);

  private readonly poolSol: number;

  constructor(options: { params?: Partial<Params>; tunables?: Partial<Tunables>; seedSol?: number; poolSol?: number } = {}) {
    this.poolSol = options.poolSol ?? POOL_SOL;
    this.engine = new TalonEngine({
      seedSol: options.seedSol,
      tunables: options.tunables,
      // Fixed rung depths: synthetic paths have no meaningful volatility to scale by.
      params: { autoVolScale: false, ...options.params },
    });
  }

  /** Holds a price for a span, with a constant net flow from other traders per tick. */
  hold(price: number, minutes: number, netFlowSol = 0): Order[] {
    const orders: Order[] = [];
    for (let i = 0; i < (minutes * 60_000) / STEP_MS; i++) orders.push(...this.tick(price, netFlowSol));
    return orders;
  }

  /** Moves price in a straight line over a span. */
  glide(from: number, to: number, minutes: number, netFlowSol = 0): Order[] {
    const steps = (minutes * 60_000) / STEP_MS;
    const orders: Order[] = [];
    for (let i = 1; i <= steps; i++) orders.push(...this.tick(from + ((to - from) * i) / steps, netFlowSol));
    return orders;
  }

  tick(price: number, netFlowSol = 0): Order[] {
    this.t += STEP_MS;
    const tick: Tick = {
      t: this.t,
      price,
      solReserve: this.poolSol,
      tokenReserve: this.poolSol / price,
      netFlowSol,
      volumeSol: Math.abs(netFlowSol),
    };
    const orders = this.engine.onTick(tick);
    for (const order of orders) {
      const fill: Fill =
        order.side === "buy"
          ? { t: this.t, side: "buy", sol: order.amount, tokens: order.amount / price, price, reason: order.reason, tier: order.tier }
          : { t: this.t, side: "sell", sol: order.amount * price, tokens: order.amount, price, reason: order.reason };
      this.engine.onFill(fill);
      this.fills.push(fill);
    }
    return orders;
  }

  bought(): number {
    return this.fills.filter((f) => f.side === "buy").reduce((sum, f) => sum + f.sol, 0);
  }
}

test("stays idle during warm-up, even in a crash", () => {
  const h = new Harness({ seedSol: 10 });
  h.hold(1, 5);
  assert.deepEqual(h.glide(1, 0.6, 5), []);
});

test("never buys when there is no dip", () => {
  const h = new Harness({ seedSol: 10 });
  h.hold(1, 30);
  h.glide(1, 1.5, 120);
  h.hold(1.5, 60);
  h.glide(1.5, 1.485, 30); // 1% off the high: shallower than the first rung
  assert.equal(h.bought(), 0);
  assert.equal(h.engine.view().status, "PERCHED");
});

test("a deeper dip spends more, rung by rung", () => {
  const shallow = new Harness({ seedSol: 10 });
  shallow.hold(1, 30);
  shallow.glide(1, 0.97, 60); // 3%: first rung only
  shallow.hold(0.97, 20);

  const deep = new Harness({ seedSol: 10 });
  deep.hold(1, 30);
  deep.glide(1, 0.78, 60); // 22%: six rungs
  deep.hold(0.78, 20);

  const tiersHit = (h: Harness) => new Set(h.fills.map((f) => f.tier)).size;
  assert.equal(tiersHit(shallow), 1);
  assert.equal(tiersHit(deep), 6);
  assert.ok(shallow.bought() > 0.08 && shallow.bought() < 0.12, `first rung spends about 1% of the chest, got ${shallow.bought()}`);
  assert.ok(deep.bought() > 10 * shallow.bought(), "six rungs spend far more than one");

  // Each successive rung commits more SOL than the one before.
  const perTier = [1, 2, 3, 4, 5, 6].map((tier) => deep.fills.filter((f) => f.tier === tier).reduce((s, f) => s + f.sol, 0));
  for (let i = 1; i < perTier.length; i++) assert.ok(perTier[i]! > perTier[i - 1]!, `rung ${i + 1} outspends rung ${i}`);
});

test("the ladder deepens and grows from the first rung to the last", () => {
  const { tiers } = new TalonEngine().params;
  assert.equal(tiers.length, 7);
  assert.ok(tiers[0]!.depth <= 0.03, "the first rung is shallow enough to be reached on an ordinary day");
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(tiers[i]!.depth > tiers[i - 1]!.depth);
    assert.ok(tiers[i]!.size > tiers[i - 1]!.size);
  }
});

test("a young treasury buys the smallest order rather than nothing", () => {
  // 0.1 SOL to spend: the first rung's 1% share would be 0.001 SOL, under the smallest order.
  const h = new Harness({ seedSol: 0.13 });
  h.hold(1, 30);
  h.glide(1, 0.97, 60);
  h.hold(0.97, 20);
  const min = h.engine.params.minOrderSol;
  assert.equal(h.fills.length, 1);
  assert.ok(Math.abs(h.bought() - min) < 1e-9, `spent ${h.bought()}, the smallest order is ${min}`);

  // With less than one smallest order to spend, it waits for fees.
  const empty = new Harness({ seedSol: 0.035 });
  empty.hold(1, 30);
  empty.glide(1, 0.9, 60);
  empty.hold(0.9, 20);
  assert.equal(empty.bought(), 0);
});

test("a dip met with nothing to spend is still bought when fees arrive during it", () => {
  // A token that has just been connected: no SOL of its own yet.
  const h = new Harness({ seedSol: 0 });
  h.hold(1, 30);
  h.glide(1, 0.97, 60);
  h.hold(0.97, 20);
  assert.equal(h.bought(), 0, "nothing to spend, nothing bought");

  // Fees arrive while price is still in the dip: the rung was not used up by the empty attempt.
  h.engine.onFees(0.05);
  h.hold(0.97, 5);
  const min = h.engine.params.minOrderSol;
  assert.equal(h.fills.length, 1);
  assert.ok(Math.abs(h.bought() - min) < 1e-9, `spent ${h.bought()}, the smallest order is ${min}`);

  // It bought once: the rung is now used until price recovers.
  h.engine.onFees(0.05);
  h.hold(0.97, 60);
  assert.equal(h.fills.length, 1);

  // A dip that closed before any fees came is not bought after the fact.
  const late = new Harness({ seedSol: 0 });
  late.hold(1, 30);
  late.glide(1, 0.96, 60);
  late.glide(0.96, 1, 30);
  late.engine.onFees(0.05);
  late.hold(1, 30);
  assert.equal(late.bought(), 0);
});

test("waits for a free fall to slow before buying", () => {
  const h = new Harness({ seedSol: 10 });
  h.hold(1, 30);
  const during = h.glide(1, 0.8, 3); // 20% in three minutes: a falling knife
  assert.deepEqual(during, [], "no buys while price is in free fall");
  assert.equal(h.engine.view().status, "CIRCLING");
  const after = h.hold(0.8, 5);
  assert.ok(after.some((o) => o.side === "buy"), "buys once the fall stops");
});

test("buys anyway if the fall never slows, after the maximum wait", () => {
  const h = new Harness({ seedSol: 10, params: { knifeMaxWaitSec: 120 } });
  h.hold(1, 30);
  const orders = h.glide(1, 0.5, 12); // falls 4%+ a minute the whole way
  assert.ok(orders.some((o) => o.side === "buy"));
});

test("a rung does not buy twice until price has recovered from it", () => {
  const h = new Harness({ seedSol: 10 });
  h.hold(1, 30);
  h.glide(1, 0.93, 30);
  h.hold(0.93, 120);
  const first = h.bought();
  // Wobble inside the dip without recovering halfway: nothing new.
  h.glide(0.93, 0.95, 20);
  h.glide(0.95, 0.93, 20);
  h.hold(0.93, 60);
  assert.equal(h.bought(), first);
  // Recover fully, then dip again: the rung is live again.
  h.glide(0.93, 1, 30);
  h.glide(1, 0.93, 30);
  h.hold(0.93, 10);
  assert.ok(h.bought() > first);
});

test("slices a large buy so no single order moves price past the cap", () => {
  const h = new Harness({ seedSol: 200 });
  h.hold(1, 30);
  h.glide(1, 0.7, 90);
  h.hold(0.7, 30);
  const cap = POOL_SOL * (Math.sqrt(1 + h.engine.params.maxBuyImpact) - 1);
  const buys = h.fills.filter((f) => f.side === "buy");
  assert.ok(buys.length > 10, "a big budget is spread over many slices");
  for (const buy of buys) assert.ok(buy.sol <= cap + 1e-9);
});

test("never spends the fee reserve or more than it holds", () => {
  const h = new Harness({ seedSol: 0.3 });
  h.hold(1, 30);
  h.glide(1, 0.4, 180);
  h.hold(0.4, 60);
  assert.ok(h.engine.treasury.sol >= h.engine.params.reserveSol - 1e-9);
});

test("caps how much of the chest can be deployed in a day", () => {
  const h = new Harness({ seedSol: 100, params: { maxDeployFracPerDay: 0.2 } });
  h.hold(1, 30);
  h.glide(1, 0.6, 120);
  h.hold(0.6, 60);
  assert.ok(h.bought() <= 20 + 1e-6, `spent ${h.bought()} of a 20 SOL daily allowance`);
});

/** Buys the first rung on a 3% dip, then lifts price to `to` with other traders net buying. */
function boughtThenRising(to: number, netFlowSol: number, tunables: Partial<Tunables> = {}) {
  const h = new Harness({ seedSol: 50, tunables });
  h.hold(1, 30);
  h.glide(1, 0.97, 30);
  h.hold(0.97, 20);
  const sells = [...h.glide(0.97, to, 60, netFlowSol), ...h.hold(to, 20, netFlowSol)].filter((o) => o.side === "sell");
  return { h, sells };
}

test("does not sell below cost plus the profit margin", () => {
  const { h, sells } = boughtThenRising(1.03, 0.5); // about 5% over what the rung paid
  const paid = Math.min(...h.fills.map((f) => f.price));
  assert.ok(1.03 < paid * (1 + h.engine.tunables.minProfit), "the case this test is about: the rise stops short of the margin");
  assert.equal(sells.length, 0);
});

test("does not sell without other traders net buying", () => {
  const { sells: flat } = boughtThenRising(1.2, 0);
  const { sells: outflow } = boughtThenRising(1.2, -0.5);
  assert.equal(flat.length, 0);
  assert.equal(outflow.length, 0);
});

test("sells into strength, in profit, as a fraction of net buying", () => {
  const netFlowPerTick = 0.05;
  const { h, sells } = boughtThenRising(1.2, netFlowPerTick);
  assert.ok(sells.length > 0);
  const sold = h.fills.filter((f) => f.side === "sell");
  const paid = Math.min(...h.fills.filter((f) => f.side === "buy").map((f) => f.price));
  for (const fill of sold) assert.ok(fill.price >= paid * (1 + h.engine.tunables.minProfit) - 1e-9, "every sell clears cost plus margin");
  assert.ok(h.engine.treasury.realizedPnlSol > 0);

  // 80 minutes of net buying at 0.05 SOL per tick, sold into at no more than base rate times the boost cap.
  const totalNetFlow = netFlowPerTick * ((80 * 60_000) / STEP_MS);
  const soldSol = sold.reduce((sum, f) => sum + f.sol, 0);
  const ceiling = totalNetFlow * h.engine.tunables.sellParticipation * h.engine.params.maxSellBoost;
  assert.ok(soldSol <= ceiling, `sold ${soldSol} SOL against a ceiling of ${ceiling}`);
});

test("sells the cheapest tokens first and leaves underwater ones alone", () => {
  const h = new Harness({ seedSol: 50 });
  h.hold(1, 30);
  h.glide(1, 0.93, 30); // rung 1 buys near 0.93
  h.hold(0.93, 20);
  h.glide(0.93, 0.85, 30); // rungs 2 and 3 buy lower
  h.hold(0.85, 20);
  const costBefore = h.engine.treasury.costBasisSol / h.engine.treasury.tokens;
  h.glide(0.85, 0.99, 90, 0.05); // enough for the 0.85 lots (+16%), not the 0.93 lot (+6%)
  h.hold(0.99, 30, 0.05);
  const sold = h.fills.filter((f) => f.side === "sell");
  assert.ok(sold.length > 0, "the cheap lots are sold on the recovery");
  assert.ok(h.engine.treasury.tokens > 0, "the dearer lot is kept");
  const costAfter = h.engine.treasury.costBasisSol / h.engine.treasury.tokens;
  assert.ok(costAfter > costBefore, "what remains is the more expensive inventory");
  assert.ok(h.engine.treasury.realizedPnlSol > 0);
});

test("limits how much of the bag is sold per hour", () => {
  const { h } = boughtThenRising(1.6, 5); // enormous net buying
  const tr = h.engine.treasury;
  const soldShare = tr.soldTokens / tr.boughtTokens;
  // Under two hours of selling, each hour limited to a share of the bag as it stood then.
  assert.ok(soldShare > 0, "it does sell");
  assert.ok(soldShare <= 2 * h.engine.params.maxSellFracPerHour, `sold ${(soldShare * 100).toFixed(1)}% of the bag in under two hours`);
});

/** Buys a dip with a treasury of `seedSol` in a pool of `poolSol`, then lets the price climb for four hours with other traders net buying. */
function smallBagInBigPool(seedSol: number, poolSol: number) {
  const h = new Harness({ seedSol, poolSol });
  h.hold(1, 30);
  h.glide(1, 0.9, 30);
  h.hold(0.9, 20);
  const bag = h.engine.treasury.tokens;
  h.glide(0.9, 1.2, 60, 0.5);
  h.hold(1.2, 180, 0.5);
  return { h, bag, sold: h.fills.filter((f) => f.side === "sell") };
}

test("a small bag still sells: one smallest order an hour when its hourly share would be less", () => {
  // 0.06 SOL of treasury in a 900 SOL pool: it buys three smallest orders, and a fifth of that bag is under one.
  const { h, bag, sold } = smallBagInBigPool(0.06, 900);
  const min = h.engine.params.minOrderSol;
  assert.ok(bag * 0.9 > min && bag * 1.2 * h.engine.params.maxSellFracPerHour < min, "the case this test is about");
  assert.ok(sold.length >= 2, "it takes profit on the climb");
  for (const fill of sold) assert.ok(Math.abs(fill.sol - min) < 1e-6, `each sale is one smallest order, not ${fill.sol} SOL`);
  for (let i = 1; i < sold.length; i++) assert.ok(sold[i]!.t - sold[i - 1]!.t >= 3_600_000, "and no more than one an hour");
  assert.ok(h.engine.treasury.realizedPnlSol > 0);
});

test("a bag too small for the pool's usual slice sells what the hour allows", () => {
  // 50 SOL of treasury in a 9,000 SOL pool: a slice is usually worth 2.7 SOL there, more than the bag's hourly share.
  const { h, bag, sold } = smallBagInBigPool(50, 9_000);
  const usual = 9_000 * h.engine.params.minSellPoolFrac;
  assert.ok(bag * 1.2 * h.engine.params.maxSellFracPerHour < usual, "the case this test is about");
  assert.ok(sold.length >= 2, "it takes profit on the climb");
  for (const fill of sold) assert.ok(fill.sol >= h.engine.params.minOrderSol && fill.sol < usual);
  // Three hours and a half of selling, each hour limited to a share of what is held at the time.
  const share = h.engine.treasury.soldTokens / bag;
  assert.ok(share <= 4 * h.engine.params.maxSellFracPerHour, `sold ${(share * 100).toFixed(1)}% of the bag`);
});

test("pausing buys cancels the dip budget, pausing sells stops sells", () => {
  const paused = new Harness({ seedSol: 10, tunables: { pauseBuys: true } });
  paused.hold(1, 30);
  paused.glide(1, 0.6, 120);
  assert.equal(paused.bought(), 0);

  const { sells } = boughtThenRising(1.3, 0.5, { pauseSells: true });
  assert.equal(sells.length, 0);
});

test("strategist proposals are clamped to the hard bounds and junk is ignored", () => {
  const engine = new TalonEngine();
  const before = engine.tunables;
  const after = engine.setTunables({
    depthScale: 0.01,
    sizeScale: 99,
    minProfit: -5,
    sellParticipation: Number.NaN,
    pauseBuys: "yes",
  });
  assert.equal(after.depthScale, TUNABLE_BOUNDS.depthScale[0]);
  assert.equal(after.sizeScale, TUNABLE_BOUNDS.sizeScale[1]);
  assert.equal(after.minProfit, TUNABLE_BOUNDS.minProfit[0]);
  assert.equal(after.sellParticipation, before.sellParticipation);
  assert.equal(after.pauseBuys, false);
});

test("a rejected buy keeps its budget for the next slice", () => {
  const engine = new TalonEngine({ seedSol: 10, params: { autoVolScale: false } });
  let t = Date.UTC(2026, 0, 1);
  const at = (price: number): Tick => ({ t: (t += STEP_MS), price, solReserve: POOL_SOL, tokenReserve: POOL_SOL / price, netFlowSol: 0, volumeSol: 0 });
  for (let i = 0; i < 400; i++) engine.onTick(at(1));
  let order: Order | undefined;
  for (let i = 0; i < 400 && !order; i++) order = engine.onTick(at(0.93))[0];
  assert.ok(order && order.side === "buy");
  engine.onReject(order);
  assert.equal(engine.treasury.sol, 10, "nothing was spent");
  let retry: Order | undefined;
  for (let i = 0; i < 10 && !retry; i++) retry = engine.onTick(at(0.93))[0];
  assert.ok(retry && retry.side === "buy" && Math.abs(retry.amount - order.amount) < 1e-9);
});

test("hard SOL ceilings hold whatever the chest and the pool would allow", () => {
  const h = new Harness({ seedSol: 100, params: { maxOrderSol: 0.5, maxDeploySolPerDay: 3 } });
  h.hold(1, 30);
  h.glide(1, 0.7, 60); // a dip deep enough to fire every rung
  h.hold(0.7, 120);

  const buys = h.fills.filter((f) => f.side === "buy");
  assert.ok(buys.length > 0);
  assert.ok(Math.max(...buys.map((f) => f.sol)) <= 0.5 + 1e-9, "no single order above the order ceiling");
  assert.ok(h.bought() <= 3 + 1e-9, `no more than the daily ceiling, got ${h.bought()}`);
  assert.ok(h.bought() > 2.5, "and the ceiling is what stopped it, not a lack of SOL");
});

test("a restart carries on from the saved books", () => {
  const first = new Harness({ seedSol: 10 });
  const history: [number, number][] = [];
  const run = (h: Harness, from: number, to: number, minutes: number, flow = 0) => {
    const steps = (minutes * 60_000) / STEP_MS;
    for (let i = 1; i <= steps; i++) {
      const price = from + ((to - from) * i) / steps;
      h.tick(price, flow);
      const last = history[history.length - 1];
      if (h === first && (!last || h.t - last[0] >= 60_000)) history.push([h.t, price]);
    }
  };
  run(first, 1, 1, 30);
  run(first, 1, 0.85, 60); // five rungs buy
  run(first, 0.85, 0.85, 20);
  const held = first.engine.treasury.tokens;
  assert.ok(held > 0);

  // Save, go through JSON as the state file does, and resume in a new engine a minute later.
  const saved = JSON.parse(JSON.stringify(first.engine.exportState()));
  const second = new Harness();
  second.t = first.t + 60_000;
  second.engine.restore(saved, history, second.t);

  const before = first.engine.view();
  const after = second.engine.view();
  // The totals are rebuilt from the lots: the same books, to within the last digit of a sum.
  const books = (h: Harness) => Object.entries(h.engine.treasury).map(([name, value]) => [name, Number(value.toFixed(9))]);
  assert.deepEqual(books(second), books(first), "same treasury");
  assert.equal(after.ready, true, "no second warm-up");
  assert.ok(Math.abs(after.refHigh - before.refHigh) < 1e-9, "same recent high");
  assert.deepEqual(after.tiers.map((t) => t.state), before.tiers.map((t) => t.state), "rungs that bought stay spent");

  // Still in the same dip: it must not buy the same rungs a second time.
  run(second, 0.85, 0.85, 30);
  assert.equal(second.fills.filter((f) => f.side === "buy").length, 0, "no repeat buys after the restart");

  // And it still knows what it paid: it sells into the recovery, in profit, cheapest first.
  run(second, 0.85, 1.15, 120, 0.5);
  const sells = second.fills.filter((f) => f.side === "sell");
  assert.ok(sells.length > 0, "sells the tokens bought before the restart");
  assert.ok(second.engine.treasury.realizedPnlSol > 0, "at a profit against the saved cost");
});

test("a dip budget left over from before a long outage is dropped", () => {
  const h = new Harness({ seedSol: 100, params: { maxBuyImpact: 0.0005 } }); // tiny slices: the budget takes a long time to spend
  const history: [number, number][] = [];
  for (let i = 0; i < 60; i++) history.push([h.t + i * 60_000, 1]);
  h.hold(1, 30);
  h.glide(1, 0.75, 20);
  assert.ok(h.engine.view().pendingBuySol > 0, "budget still waiting to be spent");
  const saved = h.engine.exportState();

  const soon = new TalonEngine();
  soon.restore(saved, [...history, [h.t, 0.75]], h.t + 60_000);
  assert.ok(soon.view().pendingBuySol > 0, "kept after a one-minute restart");

  const late = new TalonEngine();
  late.restore(saved, [...history, [h.t, 0.75]], h.t + 3_600_000);
  assert.equal(late.view().pendingBuySol, 0, "dropped after an hour away");
});

test("the wallet is the truth: SOL follows it and missing tokens are written off the books", () => {
  const h = new Harness({ seedSol: 10 });
  h.hold(1, 30);
  h.glide(1, 0.85, 60);
  h.hold(0.85, 20);
  const tr = h.engine.treasury;
  const tokens = tr.tokens;
  const cost = tr.costBasisSol;

  assert.ok(Math.abs(h.engine.syncSol(tr.sol - 0.002) + 0.002) < 1e-12, "reports the correction");
  assert.equal(h.engine.capTokens(tokens * 2), 0, "extra tokens in the wallet are not the bot's: nothing changes");
  assert.equal(tr.tokens, tokens);

  const lost = h.engine.capTokens(tokens / 2);
  assert.ok(Math.abs(lost - tokens / 2) < 1e-6);
  assert.ok(Math.abs(tr.tokens - tokens / 2) < 1e-6);
  assert.ok(Math.abs(tr.costBasisSol - cost / 2) < 1e-9, "cost follows the tokens, so the average cost is unchanged");

  h.engine.capTokens(0);
  assert.equal(tr.tokens, 0);
  assert.equal(tr.costBasisSol, 0);
  assert.equal(h.engine.view().sellableTokens, 0);
});
