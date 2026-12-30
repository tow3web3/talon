import assert from "node:assert/strict";
import { test } from "node:test";
import { ThriftyBrain } from "../src/brain/thrifty";
import type { Brain, BrainContext } from "../src/core/brain";
import { describeToken } from "../src/service/open";

const MINT = `${"A".repeat(40)}pump`;

function counting(source: "claude" | "rules"): Brain & { asked: number } {
  return {
    blocking: source === "rules",
    asked: 0,
    async review() {
      this.asked++;
      return null;
    },
  };
}

const holding = (sol: number, valueSol: number, volume1hSol = 3) => ({ treasury: { sol }, position: { valueSol }, market: { volume1hSol } }) as unknown as BrainContext;

test("a token with nothing to manage is reviewed by the rulebook, not the paid model", async () => {
  const paid = counting("claude");
  const free = counting("rules");
  const brain = new ThriftyBrain(paid, free, 0.05);
  assert.equal(brain.blocking, false, "a review never holds up the other tokens");

  await brain.review(holding(0, 0));
  await brain.review(holding(0.03, 0.01));
  assert.deepEqual([paid.asked, free.asked], [0, 2]);

  await brain.review(holding(0.05, 0));
  await brain.review(holding(0, 0.4));
  await brain.review(holding(0.02, 0.03));
  assert.deepEqual([paid.asked, free.asked], [3, 2], "SOL waiting or a position held: the model is asked");
});

test("a token nobody traded in the last hour is reviewed by the rulebook, whatever it holds", async () => {
  const paid = counting("claude");
  const free = counting("rules");
  const brain = new ThriftyBrain(paid, free, 0.05);

  await brain.review(holding(2, 5, 0));
  assert.deepEqual([paid.asked, free.asked], [0, 1], "no trading: nothing new for the model to read");
  await brain.review(holding(2, 5, 0.4));
  assert.deepEqual([paid.asked, free.asked], [1, 1], "trading resumed: the model is asked again");
});

test("a token's name is taken only from its own listing, and never needed", async () => {
  const listing = (body: unknown, status = 200) => (async () => new Response(JSON.stringify(body), { status })) as unknown as typeof fetch;

  const found = await describeToken(
    MINT,
    listing({
      pairs: [
        { chainId: "ethereum", baseToken: { address: MINT, name: "Wrong chain", symbol: "NOPE" } },
        { chainId: "solana", baseToken: { address: "SomeOtherToken", name: "Quoted against it", symbol: "OTHER" } },
        { chainId: "solana", baseToken: { address: MINT, name: "Test Coin", symbol: "$TEST" } },
      ],
    }),
  );
  assert.deepEqual(found, { name: "Test Coin", ticker: "$TEST" });

  assert.equal(await describeToken(MINT, listing({ pairs: null })), null, "not listed anywhere yet");
  assert.equal(await describeToken(MINT, listing({}, 429)), null, "the listing site refuses");
});
