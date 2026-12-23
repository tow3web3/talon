import assert from "node:assert/strict";
import { test } from "node:test";
import { RollingHigh } from "../src/core/rolling";
import { FallTracker } from "../src/sim/falls";
import { SimMarket } from "../src/sim/market";
import { createSim } from "../src/sim/run";

test("the simulated pool only grows by the liquidity-provider fee", async () => {
  const market = new SimMarket({ seed: 11 });
  let k = market.sol * market.tokens;
  for (let i = 0; i < 5_000; i++) {
    market.step();
    const next = market.sol * market.tokens;
    assert.ok(next >= k * (1 - 1e-12), "the pool invariant never shrinks");
    k = next;
  }
});

test("creator fees accrue at the configured rate on all volume", async () => {
  const market = new SimMarket({ seed: 5, creatorFeeBps: 50 });
  for (let i = 0; i < 20_000; i++) market.step();
  const claimed = await market.claimFees();
  assert.ok(Math.abs(claimed / market.totalVolumeSol - 0.005) < 1e-9);
  assert.equal(await market.claimFees(), 0, "claiming empties the balance");
});

test("the same seed replays the same run exactly", async () => {
  const run = async () => {
    const sim = createSim({ market: { seed: 21 } });
    await sim.advance(36);
    return JSON.stringify(sim.runtime.snapshot());
  };
  assert.equal(await run(), await run());
});

for (const seed of [1, 2, 3, 4, 5, 6]) {
  test(`three simulated days keep every promise (seed ${seed})`, async () => {
    const sim = createSim({ market: { seed } });
    const tr = sim.engine.treasury;
    const high = new RollingHigh(sim.engine.params.lookbackMin * 60_000);
    let lastRealized = 0;
    let price = sim.market.price;

    sim.runtime.on((event) => {
      if (event.type === "tick") {
        // Evaluate each trade against the high as it stood before this tick's price.
        price = event.price;
        high.push(event.t, event.price);
        assert.ok(tr.sol >= sim.engine.params.reserveSol - 1e-9 || tr.feesClaimedSol < sim.engine.params.reserveSol);
        assert.ok(tr.tokens >= 0);
        return;
      }
      if (event.type !== "trade") return;
      const fill = event.fill;
      if (fill.side === "buy") {
        // The shallowest a first rung can ever sit: lowest volatility scale times lowest strategist scale.
        const shallowest = sim.engine.params.tiers[0]!.depth * sim.engine.params.volScaleMin * 0.6;
        const drawdown = 1 - sim.market.price / Math.max(high.value, price);
        assert.ok(drawdown >= shallowest * 0.5, `bought only ${(drawdown * 100).toFixed(1)}% under the high`);
      } else {
        assert.ok(tr.realizedPnlSol >= lastRealized - 1e-9, "no sell ever realises a loss");
        lastRealized = tr.realizedPnlSol;
      }
    });

    await sim.advance(72);

    // SOL enters only as fees and sale proceeds, and leaves only through buys.
    assert.ok(Math.abs(tr.sol - (tr.feesClaimedSol - tr.boughtSol + tr.soldSol)) < 1e-6);
    assert.ok(Math.abs(tr.tokens - (tr.boughtTokens - tr.soldTokens)) < 1e-3);
    assert.ok(tr.buys > 0, "three days always contain a dip worth buying");
    const snapshot = sim.runtime.snapshot();
    assert.ok(snapshot.journal.length > 0);
    assert.ok(snapshot.series.length > 1000);
  });
}

test("a fall is measured under the 12-hour high, once that high has had 12 hours to fill", () => {
  const HOUR = 3_600_000;
  const falls = new FallTracker();
  // Twelve quiet hours at 1, then down to 0.7, an hour there, and back to 0.9.
  let t = 0;
  for (let i = 0; i <= 12 * 60; i++) falls.push((t = i * 60_000), 1);
  assert.equal(falls.deepest, 0, "nothing has fallen yet");
  for (let i = 1; i <= 60; i++) falls.push((t += 60_000), 0.7);
  for (let i = 1; i <= 60; i++) falls.push((t += 60_000), 0.9);

  assert.ok(Math.abs(falls.deepest - 0.3) < 1e-9, "30% under the high at the lowest");
  assert.equal(falls.deepestAt, 12 * HOUR + 60_000, "and it says when it first got there");
  // Of the 121 minutes counted, the 60 at 0.7 were more than 20% under the high.
  assert.ok(Math.abs(falls.farShare - 60 / 121) < 1e-9);
});

test("a price that has not had 12 hours of history is not counted as a fall", () => {
  const falls = new FallTracker();
  for (let i = 0; i < 60; i++) falls.push(i * 60_000, i < 30 ? 1 : 0.5);
  assert.equal(falls.deepest, 0);
  assert.equal(falls.farShare, 0);
});
