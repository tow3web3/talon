import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { BookedChain } from "../src/service/booked";
import { WalletBooks, type Movement } from "../src/service/books";
import { FEE, SOL, TokenChain, WALLET, World } from "./helpers/world";

async function setup(cutBps = 0) {
  const world = new World();
  world.deposit(0, ["before-the-books"]);
  const books = await WalletBooks.open({ path: join(mkdtempSync(join(tmpdir(), "talon-booked-")), "books.json"), wallet: WALLET, history: world });
  const seen: Movement[] = [];
  books.onMovement = (movement) => seen.push(movement);
  let now = 1_000_000;
  const sleeps: number[] = [];
  const token = (mint: string) => {
    const inner = new TokenChain(world, mint);
    books.track(mint, [mint], cutBps);
    const booked = new BookedChain(
      inner,
      mint,
      books,
      () => now,
      async (ms) => {
        sleeps.push(ms);
      },
    );
    return { inner, booked };
  };
  return { world, books, seen, sleeps, token, wait: (ms: number) => (now += ms) };
}

/** A token with fees collected and a first reading taken: ready to trade. */
async function funded(waiting = 0.5 * SOL) {
  const all = await setup();
  const a = all.token("AAA");
  const b = all.token("BBB");
  a.inner.waiting = waiting;
  await a.booked.observe();
  await a.booked.claim("send");
  await b.booked.observe();
  return { ...all, a, b };
}

test("a token is told its own SOL, not what the whole wallet holds", async () => {
  const { token } = await setup();
  const a = token("AAA");
  assert.equal((await a.booked.observe())!.walletSol, 0, "the 0.13 SOL in the wallet is the house's");
  assert.equal((await a.inner.observe())!.walletSol, 0.13);
});

test("fees collected for one token are that token's alone, to the lamport", async () => {
  const { a, b, books, world } = await funded();
  assert.equal((await a.booked.observe())!.walletSol, (0.5 * SOL - FEE) / SOL);
  assert.equal((await b.booked.observe())!.walletSol, 0);
  assert.equal(books.house, 0.13 * SOL);
  assert.equal(books.gap(world.lamports), 0);
});

test("a fee collection is reported to its token less the operator's cut, which goes to the house", async () => {
  const { token, books, world } = await setup(200);
  const a = token("AAA");
  a.inner.waiting = 0.5 * SOL;
  await a.booked.observe();
  const collected = await a.booked.claim("send");

  const arrived = 0.5 * SOL - FEE;
  const cut = Math.floor((arrived * 200) / 10_000);
  assert.equal(Math.round(collected.change!.sol * SOL), arrived - cut, "the token is told what it keeps");
  assert.equal(Math.round((await a.booked.observe())!.walletSol * SOL), arrived - cut);
  assert.equal(books.house, 0.13 * SOL + cut);
  assert.equal(books.cutTaken("AAA"), cut);
  assert.equal(books.gap(world.lamports), 0);

  // A sale is not fees: all of its proceeds are the token's.
  await a.booked.buy(0.1, "send");
  const before = books.balance("AAA");
  const sold = await a.booked.sell(100, "send");
  assert.equal(books.balance("AAA") - before, Math.round(sold.change!.sol * SOL));
  assert.equal(books.cutTaken("AAA"), cut);
});

test("a buy larger than the token's own SOL never reaches the chain, however full the wallet is", async () => {
  const { a, b, world } = await funded();

  const attempt = await b.booked.buy(0.05, "send");
  assert.match(attempt.error!, /larger than this token's own SOL/);
  assert.equal(attempt.change, null);
  assert.deepEqual(b.inner.calls, [], "nothing was sent");
  assert.equal(world.lamports, 0.13 * SOL + 0.5 * SOL - FEE, "and the wallet is untouched");

  // The token that owns the SOL can spend it, and only that much.
  assert.match((await a.booked.buy(0.6, "send")).error!, /larger than this token's own SOL/);
  const bought = await a.booked.buy(0.3, "send");
  assert.equal(bought.change!.tokens, 300);
  assert.equal((await a.booked.observe())!.walletSol, (0.5 * SOL - FEE - (0.3 * SOL + FEE)) / SOL);
});

test("a sale's proceeds go back to the token that sold", async () => {
  const { a, b, books } = await funded();
  await a.booked.buy(0.3, "send");
  await a.booked.sell(300, "send");
  assert.equal(books.balance("AAA"), 0.5 * SOL - FEE - (0.3 * SOL + FEE) + (0.3 * SOL - FEE));
  assert.equal(books.balance("BBB"), 0);
  assert.equal((await b.booked.observe())!.walletSol, 0);
});

test("fees someone else had paid out are seen at the next reading and reported as fees not asked for", async () => {
  const { token, world, seen } = await setup();
  const a = token("AAA");
  await a.booked.observe();
  world.payout("AAA", 0.04 * SOL, ["a-stranger"]);

  assert.equal((await a.booked.observe())!.walletSol, 0.04, "read before the share is reported");
  assert.deepEqual(
    seen.map((movement) => [movement.mint, movement.lamports, movement.own]),
    [["AAA", 0.04 * SOL, false]],
  );
});

test("SOL a stranger sends while naming a token is not that token's to spend", async () => {
  const { token, world, books } = await setup();
  const a = token("AAA");
  await a.booked.observe();
  world.deposit(1 * SOL, ["AAA"]);
  world.payout("BBB", 0.5 * SOL, ["AAA"]);

  assert.equal((await a.booked.observe())!.walletSol, 0);
  assert.match((await a.booked.buy(0.1, "send")).error!, /larger than this token's own SOL/);
  assert.deepEqual(a.inner.calls, []);
  assert.equal(books.house, 0.13 * SOL + 1.5 * SOL);
});

test("the bot's own orders are marked as its own, so their proceeds are not counted twice", async () => {
  const { seen } = await funded(0.2 * SOL);
  assert.deepEqual(
    seen.map((movement) => movement.own),
    [true],
  );
});

test("the fee of an order that failed is charged to its token, and the next reading clears the caution", async () => {
  const { a, books } = await funded(0.2 * SOL);
  a.inner.failNext = true;
  const attempt = await a.booked.buy(0.1, "send");
  assert.match(attempt.error!, /failed on-chain/);
  assert.equal(books.balance("AAA"), 0.2 * SOL - FEE - FEE);
  assert.equal(a.booked.behind, true, "an order with no confirmed result leaves the books in doubt");
  await a.booked.observe();
  assert.equal(a.booked.behind, false, "until the wallet's balance is seen to match them");
});

test("no buy before the first reading has matched the books to the wallet", async () => {
  const { token, world } = await setup();
  const a = token("AAA");
  world.payout("AAA", 0.5 * SOL);
  assert.match((await a.booked.buy(0.1, "send")).error!, /not level with the wallet yet/);
  assert.deepEqual(a.inner.calls, []);
  await a.booked.observe();
  assert.equal((await a.booked.buy(0.1, "send")).change!.tokens, 100);
});

test("while the wallet and the books are apart, nobody buys; selling and collecting go on", async () => {
  const { a, b, world, books, wait } = await funded();
  await a.booked.buy(0.1, "send");

  // SOL leaves the wallet in a way its history does not show.
  world.lamports -= 0.05 * SOL;
  await a.booked.observe();
  assert.equal(a.booked.behind, true);
  assert.match((await a.booked.buy(0.1, "send")).error!, /not level with the wallet yet/);
  assert.equal((await a.booked.sell(50, "send")).change!.tokens, -50);
  assert.match((await a.booked.buy(0.1, "send")).error!, /not level with the wallet yet/, "an order that went through does not lift the caution");
  await b.booked.observe();
  assert.match((await b.booked.buy(0.01, "send")).error!, /not level with the wallet yet/, "the other tokens hold back too");

  // Once the wallet and the books agree again, buying resumes.
  world.lamports += 0.05 * SOL;
  wait(10_000);
  await a.booked.observe();
  assert.equal(a.booked.behind, false);
  assert.equal(books.gap(world.lamports), 0);
  assert.equal((await a.booked.buy(0.1, "send")).change!.tokens, 100);
});

test("SOL in the wallet that its history does not show is nobody's to spend, and holds nobody back", async () => {
  const { a, b, world, books } = await funded();
  world.lamports += 0.2 * SOL;
  await a.booked.observe();
  assert.equal(a.booked.behind, false);
  assert.equal(books.gap(world.lamports), 0.2 * SOL, "it is in the wallet and in no account");
  assert.match((await b.booked.buy(0.05, "send")).error!, /larger than this token's own SOL/, "a token with nothing still has nothing");
  assert.match((await a.booked.buy(0.6, "send")).error!, /larger than this token's own SOL/, "and no token can reach it");
  assert.equal((await a.booked.buy(0.1, "send")).change!.tokens, 100, "a token's own SOL is still its own");
});

test("when the wallet's history cannot be read, no buy is sent on the last known balance", async () => {
  const { a, world, wait } = await funded();
  // The token's share, as last read, would cover the buy. Meanwhile a payout lands and the node stops answering.
  world.payout("AAA", 0.04 * SOL);
  world.down = true;
  wait(10_000);
  assert.equal((await a.booked.observe())!.walletSol, (0.5 * SOL - FEE) / SOL, "the reading still comes back, with the share as last booked");
  assert.match((await a.booked.buy(0.1, "send")).error!, /not level with the wallet yet/);
  assert.deepEqual(a.inner.calls, ["claim:send"], "nothing was sent since the first collection");

  world.down = false;
  wait(10_000);
  assert.equal((await a.booked.observe())!.walletSol, (0.5 * SOL - FEE + 0.04 * SOL) / SOL);
  assert.equal((await a.booked.buy(0.1, "send")).change!.tokens, 100);
});

test("an order the history does not show yet holds every token back until it does", async () => {
  const { a, b, world, sleeps, books, wait } = await funded();
  world.lagging = 100;
  const bought = await a.booked.buy(0.1, "send");
  assert.equal(bought.change!.tokens, 100, "the order itself went through");
  assert.equal(sleeps.length, 11, "the history was asked again and again");
  assert.equal(books.current, false);

  // Token B's own share is unchanged, but the wallet's books are not known to be up to date.
  await b.booked.observe();
  assert.match((await b.booked.buy(0.01, "send")).error!, /not level with the wallet yet/);
  assert.match((await a.booked.buy(0.1, "send")).error!, /not level with the wallet yet/);

  world.lagging = 0;
  wait(10_000);
  await a.booked.observe();
  assert.equal(books.balance("AAA"), 0.5 * SOL - FEE - (0.1 * SOL + FEE));
  assert.equal((await a.booked.buy(0.1, "send")).change!.tokens, 100);
});

test("SOL that reaches the wallet between two readings does not hold the buys back", async () => {
  const { a, world, books } = await funded();
  // Someone sends the wallet a lamport every time its history is asked for: the balance read a moment
  // before never matches the books read after it.
  world.meanwhile = () => world.deposit(1, ["a-spammer"]);
  for (let turn = 0; turn < 5; turn++) {
    await a.booked.observe();
    assert.equal(a.booked.behind, false, "what arrived after the history was read is nobody's yet, and holds nothing back");
    assert.equal((await a.booked.buy(0.02, "send")).change!.tokens, 20);
  }
  assert.equal(books.balance("AAA"), 0.5 * SOL - FEE - 5 * (0.02 * SOL + FEE), "and only the token's own SOL was spent");
});

test("with more owed to the tokens than the wallet holds, nobody buys until SOL is put back", async () => {
  const { a, b, world } = await funded();
  // The operator takes 0.3 SOL out by hand: more than the 0.13 that belong to no token.
  world.move(-0.3 * SOL, ["the-operator"]);
  await a.booked.observe();
  assert.match((await a.booked.buy(0.1, "send")).error!, /holds less than the tokens are owed/);
  await b.booked.observe();
  assert.match((await b.booked.buy(0.01, "send")).error!, /larger than this token's own SOL|holds less than the tokens are owed/);
  assert.deepEqual(a.inner.calls, ["claim:send"], "nothing was sent");

  world.deposit(0.2 * SOL);
  await a.booked.observe();
  assert.equal((await a.booked.buy(0.1, "send")).change!.tokens, 100);
});

test("an order whose confirmation never came back is charged to its token if it did reach the chain", async () => {
  const { a, b, books, world } = await funded();
  a.inner.loseNext = { lands: true };
  await assert.rejects(a.booked.buy(0.1, "send"), /Could not establish|could not establish/);
  await b.booked.observe();
  assert.equal(books.balance("AAA"), 0.5 * SOL - FEE - (0.1 * SOL + FEE), "it landed, and token A paid for it");
  assert.equal(books.gap(world.lamports), 0);

  // One that never lands holds nobody back.
  await a.booked.observe();
  a.inner.loseNext = { lands: false };
  await assert.rejects(a.booked.buy(0.1, "send"));
  await a.booked.observe();
  assert.equal(a.booked.behind, false);
  assert.equal(books.current, true);
});

test("an order just confirmed is waited for until the wallet's history shows it", async () => {
  const { token, world, books, sleeps } = await setup();
  const a = token("AAA");
  a.inner.waiting = 0.2 * SOL;
  await a.booked.observe();
  world.lagging = 3;
  await a.booked.claim("send");
  assert.equal(sleeps.length, 3, "asked again until the node listed it");
  assert.equal(books.balance("AAA"), 0.2 * SOL - FEE);
  assert.equal(a.booked.behind, false);
});

test("a rehearsal goes through untouched: nothing is sent, nothing is booked", async () => {
  const { token, books, world } = await setup();
  const a = token("AAA");
  a.inner.waiting = 0.2 * SOL;
  assert.equal((await a.booked.buy(5, "simulate")).change!.tokens, 5000, "a rehearsal is not held to the token's real SOL");
  assert.equal((await a.booked.claim("build")).change, null);
  assert.deepEqual(a.inner.calls, ["buy:simulate", "claim:build"]);
  assert.equal(books.balance("AAA"), 0);
  assert.equal(world.lamports, 0.13 * SOL);
});
