import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WalletBooks, type Movement, type Payout, type WalletHistory, type WalletRecord } from "../src/service/books";

const WALLET = "BotWa11et";
const SOL = 1_000_000_000;
const OPENING = 0.13 * SOL;

/** A wallet's history that the test writes as it goes. */
class ScriptedHistory implements WalletHistory {
  readonly records: (WalletRecord & { after: number })[] = [];
  /** Signatures the node cannot return yet. */
  readonly unreadable = new Set<string>();
  /** Signatures whose reading breaks the connection. */
  readonly broken = new Set<string>();
  /** The node answers again with transactions it returned in an earlier reading. */
  repeats = false;

  /** The node has never heard of the transaction the books stopped at. */
  forgetful = false;
  reads = 0;
  private lamports = 0;

  private write(signature: string, lamports: number, rest: { signed: boolean; accounts: string[]; payouts: Payout[] }): void {
    this.lamports += lamports;
    this.records.push({ signature, lamports, signed: rest.signed, accounts: [WALLET, ...rest.accounts], payouts: rest.payouts, after: this.lamports });
  }
  /** A transaction the wallet signed, with what pump.fun reported paying the wallet in it (a fee collection). */
  own(signature: string, lamports: number, accounts: string[], payouts: Payout[] = []): void {
    this.write(signature, lamports, { signed: true, accounts, payouts });
  }
  /** Someone else's transaction, with what pump.fun reported paying the wallet in it. */
  theirs(signature: string, lamports: number, naming: string[], payouts: Payout[] = []): void {
    this.write(signature, lamports, { signed: false, accounts: naming, payouts });
  }

  async newest(): Promise<{ signature: string | null; lamports: number }> {
    return { signature: this.records.at(-1)?.signature ?? null, lamports: this.lamports };
  }
  async since(cursor: string | null): Promise<string[]> {
    const at = cursor === null ? -1 : this.records.findIndex((record) => record.signature === cursor);
    if (cursor !== null && (at < 0 || this.forgetful)) throw new Error("the node's history of the wallet does not reach back to the last transaction booked");
    return this.records.slice(this.repeats ? 1 : at + 1).map((record) => record.signature);
  }
  async record(signature: string): Promise<WalletRecord | null> {
    this.reads++;
    if (this.broken.has(signature)) throw new Error("the node did not answer");
    return this.unreadable.has(signature) ? null : (this.records.find((record) => record.signature === signature) ?? null);
  }
  get held(): number {
    return this.lamports;
  }
  /** Lists two transactions the other way round, as another node might for one block. */
  swap(first: string, second: string): void {
    const a = this.records.findIndex((record) => record.signature === first);
    const b = this.records.findIndex((record) => record.signature === second);
    [this.records[a], this.records[b]] = [this.records[b]!, this.records[a]!];
  }
}

async function fresh() {
  const history = new ScriptedHistory();
  history.theirs("before-the-books", OPENING, ["someone"]);
  const path = join(mkdtempSync(join(tmpdir(), "talon-books-")), "books.json");
  const books = await WalletBooks.open({ path, wallet: WALLET, history });
  const seen: Movement[] = [];
  books.onMovement = (movement) => seen.push(movement);
  return { history, path, books, seen };
}

test("a wallet seen for the first time: all it holds is the house's, from its latest transaction on", async () => {
  const { books, history } = await fresh();
  assert.equal(books.house, OPENING);
  assert.equal(books.total(), OPENING);
  assert.deepEqual(await books.sync(), [], "the transaction that came before the books is not booked again");
  assert.equal(history.reads, 0);
  assert.equal(books.gap(history.held), 0);
});

test("the opening balance is what the wallet held right after the transaction the reading starts from", async () => {
  // Read separately, the balance and the starting point could straddle a transaction, which would then count twice or never.
  const history = new ScriptedHistory();
  history.theirs("old", OPENING, []);
  const racing: WalletHistory = {
    newest: async () => {
      const start = await history.newest();
      history.theirs("landed-meanwhile", 0.5 * SOL, []);
      return start;
    },
    since: (cursor) => history.since(cursor),
    record: (signature) => history.record(signature),
  };
  const books = await WalletBooks.open({ path: join(mkdtempSync(join(tmpdir(), "talon-books-")), "books.json"), wallet: WALLET, history: racing });
  assert.equal(books.house, OPENING, "not the 0.63 SOL the wallet held a moment later");
  await books.sync();
  assert.equal(books.house, OPENING + 0.5 * SOL, "the transaction that landed meanwhile is read once");
  assert.equal(books.gap(history.held), 0);
});

test("a wallet with no history starts with what it holds, read from the start", async () => {
  const history = new ScriptedHistory();
  const books = await WalletBooks.open({ path: join(mkdtempSync(join(tmpdir(), "talon-books-")), "books.json"), wallet: WALLET, history });
  assert.equal(books.house, 0);
  history.theirs("first-deposit", 0.2 * SOL, []);
  await books.sync();
  assert.equal(books.house, 0.2 * SOL);
});

test("each token's SOL is the sum of what the bot's own orders for it did to the wallet", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA", "curve-A", "split-A"]);
  books.track("BBB", ["BBB", "curve-B", "split-B"]);

  history.own("a-claim", 0.5 * SOL - 5_000, ["split-A", "AAA"]);
  history.own("b-claim", 0.2 * SOL - 5_000, ["split-B"]);
  history.own("a-buy", -(0.3 * SOL + 5_000 + 2_039_280), ["AAA", "curve-A"]);
  history.own("a-sell", 0.35 * SOL - 5_000, ["curve-A", "AAA"]);
  await books.sync();

  assert.equal(books.balance("AAA"), 0.5 * SOL - 5_000 - (0.3 * SOL + 5_000 + 2_039_280) + 0.35 * SOL - 5_000);
  assert.equal(books.balance("BBB"), 0.2 * SOL - 5_000);
  assert.equal(books.house, OPENING, "the house is untouched by the tokens' trading");
  assert.equal(books.gap(history.held), 0);
});

test("fees someone else had paid out are the token's for the amount pump.fun reported, and are not the bot's own", async () => {
  const { books, history, seen } = await fresh();
  books.track("AAA", ["AAA", "split-A"]);
  history.theirs("crank", 0.04 * SOL, ["split-A", "a-stranger"], [{ mint: "AAA", lamports: 0.04 * SOL }]);
  history.own("our-claim", 0.06 * SOL - 5_000, ["split-A"]);
  await books.sync();

  assert.equal(books.balance("AAA"), 0.1 * SOL - 5_000);
  assert.deepEqual(
    seen.map((movement) => [movement.signature, movement.mint, movement.own]),
    [
      ["crank", "AAA", false],
      ["our-claim", "AAA", true],
    ],
  );
});

test("what a stranger's transaction names proves nothing: SOL it sends is no token's unless pump.fun paid it as that token's fees", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA", "curve-A", "split-A"]);
  books.track("BBB", ["BBB", "curve-B", "split-B"]);

  // A plain transfer that lists token A's accounts.
  history.theirs("dressed-up-transfer", 0.3 * SOL, ["AAA", "curve-A", "split-A"]);
  // Token B's fees, paid out in a transaction that also lists token A's accounts.
  history.theirs("b-payout-naming-a", 0.2 * SOL, ["AAA", "curve-A", "split-A", "split-B"], [{ mint: "BBB", lamports: 0.2 * SOL }]);
  await books.sync();

  assert.equal(books.balance("AAA"), 0, "token A gained nothing from being named");
  assert.equal(books.balance("BBB"), 0.2 * SOL, "token B's fees are token B's");
  assert.equal(books.house, OPENING + 0.3 * SOL, "the transfer belongs to no token");
  assert.equal(books.gap(history.held), 0);
});

test("when pump.fun reports paying out more than arrived, no token is credited on a guess", async () => {
  const { books, history, seen } = await fresh();
  books.track("AAA", ["AAA"]);
  books.track("BBB", ["BBB"]);
  // Two payouts reported, and the wallet gained less than their sum: one of them is not what it seems.
  history.theirs("over-reported", 0.05 * SOL, [], [
    { mint: "AAA", lamports: 0.04 * SOL },
    { mint: "BBB", lamports: 0.04 * SOL },
  ]);
  history.theirs("nothing-gained", 0, [], [{ mint: "BBB", lamports: 0.5 * SOL }]);
  // An honest one, with a transfer on top.
  history.theirs("with-a-tip", 0.03 * SOL, [], [{ mint: "AAA", lamports: 0.01 * SOL }]);
  await books.sync();

  assert.equal(books.balance("AAA"), 0.01 * SOL, "only the payout that arrived in full");
  assert.equal(books.balance("BBB"), 0);
  assert.equal(books.house, OPENING + 0.05 * SOL + 0.02 * SOL, "the rest is the house's");
  assert.equal(seen.find((movement) => movement.signature === "over-reported")!.unexplained, true, "and the operator is told");
  assert.equal(books.gap(history.held), 0);
});

test("the operator's cut of a token's fees moves to the house as they are booked, and is counted token by token", async () => {
  const { books, history, seen } = await fresh();
  books.track("AAA", ["curve-A"], 200); // 2%
  books.track("BBB", ["curve-B"], 500); // 5%: taken on under another rate
  books.track("CCC", ["curve-C"]); // none

  // Someone else has each token's fees paid out.
  history.theirs("crank-A", 0.5 * SOL, ["someone"], [{ mint: "AAA", lamports: 0.5 * SOL }]);
  history.theirs("crank-B", 0.1 * SOL, ["someone"], [{ mint: "BBB", lamports: 0.1 * SOL }]);
  history.theirs("crank-C", 0.3 * SOL, ["someone"], [{ mint: "CCC", lamports: 0.3 * SOL }]);
  await books.sync();
  assert.equal(books.balance("AAA"), 0.49 * SOL);
  assert.equal(books.balance("BBB"), 0.095 * SOL);
  assert.equal(books.balance("CCC"), 0.3 * SOL);
  assert.equal(books.house, OPENING + 0.01 * SOL + 0.005 * SOL);
  assert.deepEqual([books.cutTaken("AAA"), books.cutTaken("BBB"), books.cutTaken("CCC")], [0.01 * SOL, 0.005 * SOL, 0]);
  assert.equal(books.cutIn("crank-A"), 0.01 * SOL);
  assert.equal(books.gap(history.held), 0, "the cut moves between accounts: the books still add up to the wallet");
  assert.deepEqual(
    seen.filter((movement) => movement.signature === "crank-A"),
    [
      { mint: "AAA", lamports: 0.49 * SOL, signature: "crank-A", own: false },
      { mint: null, lamports: 0.01 * SOL, signature: "crank-A", own: false, cutFrom: "AAA" },
    ],
  );

  // The bot's own collection: the cut is on what reached the wallet, network fee paid.
  history.own("claim-A", 0.2 * SOL - 5_000, ["curve-A"], [{ mint: "AAA", lamports: 0.2 * SOL }]);
  // Its own buy and its own sale are not fees: nothing is taken from them.
  history.own("buy-A", -0.1 * SOL, ["curve-A"]);
  history.own("sell-A", 0.15 * SOL, ["curve-A"]);
  await books.sync();
  const cut = Math.floor(((0.2 * SOL - 5_000) * 200) / 10_000);
  assert.equal(books.cutIn("claim-A"), cut);
  assert.equal(books.cutIn("sell-A"), 0);
  assert.equal(books.balance("AAA"), 0.49 * SOL + (0.2 * SOL - 5_000 - cut) - 0.1 * SOL + 0.15 * SOL);
  assert.equal(books.cutTaken("AAA"), 0.01 * SOL + cut);
  assert.equal(books.gap(history.held), 0);

  // Always rounded down: an amount too small to take 2% of costs its token nothing.
  history.theirs("dust", 49, ["someone"], [{ mint: "AAA", lamports: 49 }]);
  await books.sync();
  assert.equal(books.cutIn("dust"), 0);
});

test("fees that waited for a token are handed over less the cut it is taken on at", async () => {
  const { books, history, path } = await fresh();
  history.theirs("early", 0.07 * SOL, ["someone"], [{ mint: "CCC", lamports: 0.07 * SOL }]);
  await books.sync();
  assert.equal(books.house, OPENING + 0.07 * SOL, "kept whole while the token is not connected");

  assert.equal(books.track("CCC", ["curve-C"], 200), 0.0686 * SOL, "what moved to the token");
  assert.equal(books.balance("CCC"), 0.0686 * SOL);
  assert.equal(books.cutTaken("CCC"), 0.0014 * SOL);
  assert.equal(books.house, OPENING + 0.0014 * SOL);
  assert.equal(books.gap(history.held), 0);

  // What was taken is remembered across a restart, and tracking the token again takes nothing more.
  const again = await WalletBooks.open({ path, wallet: WALLET, history });
  assert.equal(again.track("CCC", ["curve-C"], 200), 0);
  assert.equal(again.cutTaken("CCC"), 0.0014 * SOL);
  assert.equal(again.balance("CCC"), 0.0686 * SOL);
});

test("the cut can never be most of a token's fees, whatever rate is asked for", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["curve-A"], 20_000);
  books.track("BBB", ["curve-B"], -300);
  books.track("CCC", ["curve-C"], Number.NaN);
  for (const mint of ["AAA", "BBB", "CCC"]) history.theirs(`crank-${mint}`, 1 * SOL, ["someone"], [{ mint, lamports: 1 * SOL }]);
  await books.sync();
  assert.equal(books.balance("AAA"), 0.5 * SOL, "half at most");
  assert.equal(books.balance("BBB"), 1 * SOL);
  assert.equal(books.balance("CCC"), 1 * SOL);
});

test("the fee of an order that failed is charged to the token that tried it", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("failed-buy", -105_000, ["AAA"]);
  await books.sync();
  assert.equal(books.balance("AAA"), -105_000, "it owes the house until its fees arrive");
  assert.equal(books.house, OPENING);
  assert.equal(books.total(), OPENING - 105_000);
});

test("fees paid for a token that is not connected wait for that token, and for no other", async () => {
  const { books, history, seen } = await fresh();
  history.theirs("deposit", 1 * SOL, ["the-operator"]);
  history.theirs("early-payout", 0.07 * SOL, ["split-C", "a-stranger"], [{ mint: "CCC", lamports: 0.07 * SOL }]);
  history.theirs("dust", 1, ["a-spammer"]);
  await books.sync();
  assert.equal(books.house, OPENING + 1 * SOL + 0.07 * SOL + 1, "until then they sit with the house");
  assert.equal(seen.find((movement) => movement.signature === "early-payout")!.heldFor, "CCC");

  // Another token connects, claiming the very accounts the early payout named.
  assert.equal(books.track("DDD", ["DDD", "split-C", "a-stranger"]), 0, "it gets nothing: the payout was not for it");
  assert.equal(books.balance("DDD"), 0);

  assert.equal(books.track("CCC", ["CCC", "split-C"]), 0.07 * SOL, "the token it was paid for gets it");
  assert.equal(books.balance("CCC"), 0.07 * SOL);
  assert.equal(books.house, OPENING + 1 * SOL + 1, "the deposit and the dust stay with the house");
  assert.equal(books.track("CCC", ["CCC", "split-C"]), 0, "and it is only moved once");
  assert.equal(books.total(), history.held);
});

test("a token taken off the list keeps what it owns, and fees paid for it meanwhile wait for it", async () => {
  const { books, history, path } = await fresh();
  books.track("AAA", ["AAA"]);
  history.theirs("fees", 0.1 * SOL, [], [{ mint: "AAA", lamports: 0.1 * SOL }]);
  await books.sync();

  // A restart without the token: the operator removed it from the list.
  const without = await WalletBooks.open({ path, wallet: WALLET, history });
  history.theirs("more-fees", 0.02 * SOL, [], [{ mint: "AAA", lamports: 0.02 * SOL }]);
  await without.sync();
  assert.equal(without.balance("AAA"), 0.1 * SOL);
  assert.equal(without.house, OPENING + 0.02 * SOL);
  assert.equal(without.track("AAA", ["AAA"]), 0.02 * SOL, "connected again, it gets them");
  assert.equal(without.balance("AAA"), 0.12 * SOL);
});

test("an order of the bot's own that touches two tokens, or none, belongs to the house", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  books.track("BBB", ["BBB"]);
  history.own("both", 0.01 * SOL, ["AAA", "BBB"]);
  history.own("a-withdrawal-by-hand", -0.02 * SOL, ["the-operator"]);
  await books.sync();
  assert.equal(books.balance("AAA"), 0);
  assert.equal(books.balance("BBB"), 0);
  assert.equal(books.house, OPENING + 0.01 * SOL - 0.02 * SOL);
});

test("a transaction the node cannot return yet is taken up again later, and nothing is booked twice", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("one", 0.1 * SOL, ["AAA"]);
  history.own("two", 0.2 * SOL, ["AAA"]);
  history.own("three", 0.3 * SOL, ["AAA"]);
  history.unreadable.add("two");

  await books.sync();
  assert.equal(books.balance("AAA"), 0.1 * SOL, "it stops at the unreadable one rather than skip it");
  assert.equal(books.current, false, "and knows it has not read to the end");
  await books.sync();
  assert.equal(books.balance("AAA"), 0.1 * SOL);

  history.unreadable.clear();
  await books.sync();
  await books.sync();
  assert.equal(books.balance("AAA"), 0.6 * SOL);
  assert.equal(books.current, true);
});

test("a node that returns again what an earlier reading returned does not get it booked twice", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("one", 0.1 * SOL, ["AAA"]);
  await books.sync();
  history.repeats = true;
  history.own("two", 0.2 * SOL, ["AAA"]);
  await books.sync();
  await books.sync();
  assert.equal(books.balance("AAA"), 0.3 * SOL);
  assert.equal(books.gap(history.held), 0);
});

test("a node that does not know where the books stopped is not believed: nothing is booked", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("one", 0.1 * SOL, ["AAA"]);
  await books.sync();
  assert.equal(books.current, true);

  history.forgetful = true;
  history.own("two", 0.2 * SOL, ["AAA"]);
  await assert.rejects(books.sync(), /does not reach back/);
  assert.equal(books.balance("AAA"), 0.1 * SOL, "the whole history was not read again from the start");
  assert.equal(books.current, false);

  history.forgetful = false;
  await books.sync();
  assert.equal(books.balance("AAA"), 0.3 * SOL);
  assert.equal(books.current, true);
});

test("a reading that breaks halfway keeps what it had booked, reports it, and carries on from there", async () => {
  const { books, history, seen, path } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("one", 0.1 * SOL, ["AAA"]);
  history.own("two", 0.2 * SOL, ["AAA"]);
  history.broken.add("two");

  await assert.rejects(books.sync(), /did not answer/);
  assert.equal(books.balance("AAA"), 0.1 * SOL);
  assert.deepEqual(
    seen.map((movement) => movement.signature),
    ["one"],
    "what was booked is reported even though the reading failed",
  );
  assert.equal(JSON.parse(readFileSync(path, "utf8")).cursor, "one", "and saved");
  assert.equal(books.current, false);

  history.broken.clear();
  await books.sync();
  assert.equal(books.balance("AAA"), 0.3 * SOL);
  assert.deepEqual(
    seen.map((movement) => movement.signature),
    ["one", "two"],
  );
});

test("the books are current only when the history was read to its end and every order sent is in them", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  assert.equal(books.current, false, "nothing read yet");
  await books.sync();
  assert.equal(books.current, true);

  // An order was sent and confirmed; the node's history does not list it yet.
  books.expect("our-buy", "AAA");
  assert.equal(books.current, false);
  await books.sync();
  assert.equal(books.current, false, "a reading that does not show the order changes nothing");
  assert.equal(books.hasRead("our-buy"), false);

  history.own("our-buy", -0.05 * SOL, ["AAA"]);
  await books.sync();
  assert.equal(books.hasRead("our-buy"), true);
  assert.equal(books.current, true);
  books.expect("our-buy", "AAA");
  assert.equal(books.current, true, "an order already read is not waited for again");
});

test("an order belongs to the token that sent it, whatever accounts it touched", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  books.track("BBB", ["BBB"]);
  await books.sync();

  // Token A's buy, in a transaction that also touches an account of token B, and one that touches none of A's.
  books.expect("a-buy", "AAA");
  history.own("a-buy", -0.05 * SOL, ["AAA", "BBB"]);
  books.expect("a-sell", "AAA");
  history.own("a-sell", 0.06 * SOL, ["a-route-through-somewhere-else"]);
  await books.sync();

  assert.equal(books.balance("AAA"), 0.01 * SOL, "token A paid for its buy and got its sale");
  assert.equal(books.balance("BBB"), 0);
  assert.equal(books.house, OPENING, "the house paid for nothing");
});

test("an order sent and never heard of again is its token's if it shows up, and holds nobody back if it does not", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  books.track("BBB", ["BBB"]);
  await books.sync();

  books.maybe("lost-buy", "AAA");
  books.maybe("never-landed", "AAA");
  assert.equal(books.current, true, "it may never reach the chain: nothing waits for it");
  history.own("lost-buy", -0.05 * SOL, ["AAA", "BBB"]);
  await books.sync();
  assert.equal(books.balance("AAA"), -0.05 * SOL, "it did land, and it is charged to the token that sent it");
  assert.equal(books.house, OPENING);
});

test("after a restart, a node that lists one block's transactions in another order gets nothing booked twice", async () => {
  const { books, history, path } = await fresh();
  books.track("AAA", ["AAA"]);
  history.theirs("first", 0.5 * SOL, [], [{ mint: "AAA", lamports: 0.5 * SOL }]);
  history.theirs("second", 0.1 * SOL, [], [{ mint: "AAA", lamports: 0.1 * SOL }]);
  await books.sync();
  assert.equal(books.balance("AAA"), 0.6 * SOL);

  // A new process, and a node that lists the two the other way round: "first" now looks newer than where the books stopped.
  history.swap("first", "second");
  const again = await WalletBooks.open({ path, wallet: WALLET, history, mustExist: true });
  again.track("AAA", ["AAA"]);
  await again.sync();
  assert.equal(again.balance("AAA"), 0.6 * SOL, "what was booked is remembered across the restart");
  assert.equal(again.gap(history.held), 0);
  assert.equal(again.current, true);
});

test("a transaction that a node lists before the last one booked is still read", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.theirs("first", 0.5 * SOL, [], [{ mint: "AAA", lamports: 0.5 * SOL }]);
  history.theirs("second", 0.1 * SOL, [], [{ mint: "AAA", lamports: 0.1 * SOL }]);
  history.unreadable.add("second");
  await books.sync();
  assert.equal(books.balance("AAA"), 0.5 * SOL);

  // Another node answers next, with the two the other way round: "second" is listed before the last one booked.
  history.swap("first", "second");
  history.unreadable.clear();
  await books.sync();
  assert.equal(books.balance("AAA"), 0.6 * SOL, "it was not skipped");
  assert.equal(books.gap(history.held), 0);
});

test("a wallet flooded with transactions is read a set number at a time", async () => {
  const { books, history } = await fresh();
  for (let n = 0; n < 450; n++) history.theirs(`dust-${n}`, 1, []);
  await books.sync();
  assert.equal(books.house, OPENING + 200);
  assert.equal(books.current, false, "not at the end yet: the reading goes on at the next turn");
  await books.sync();
  await books.sync();
  assert.equal(books.house, OPENING + 450);
  assert.equal(books.current, true);
  assert.equal(history.reads, 450, "each one was read once");
});

test("fees held for a token that is not connected are not the house's to lose", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.theirs("for-a", 0.4 * SOL, [], [{ mint: "AAA", lamports: 0.4 * SOL }]);
  history.theirs("for-c", 0.1 * SOL, [], [{ mint: "CCC", lamports: 0.1 * SOL }]);
  await books.sync();
  assert.equal(books.house, OPENING + 0.1 * SOL);
  assert.equal(books.spare, OPENING, "what is held for token C is set aside");

  // The wallet turns out 0.2 SOL short. The house proper holds 0.13: settling would eat into token C's fees.
  assert.throws(() => books.settle(history.held - 0.2 * SOL), /Some token's SOL is missing/);
  assert.equal(books.settle(history.held - 0.1 * SOL), -0.1 * SOL, "a shortfall the house proper can cover is settled");
  assert.equal(books.track("CCC", ["CCC"]), 0.1 * SOL, "and token C still gets all of its fees");
  assert.ok(books.spare >= 0);
});

test("taking more out of the wallet by hand than belongs to no token leaves the books overdrawn, and they say so", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.theirs("for-a", 0.4 * SOL, [], [{ mint: "AAA", lamports: 0.4 * SOL }]);
  history.own("withdrawal-by-hand", -0.3 * SOL, ["the-operator"]);
  await books.sync();
  assert.equal(books.balance("AAA"), 0.4 * SOL, "the token is still owed all of its SOL");
  assert.equal(books.spare, OPENING - 0.3 * SOL, "which the wallet no longer holds: nobody may buy until it is put back");
  history.theirs("put-back", 0.2 * SOL, []);
  await books.sync();
  assert.ok(books.spare >= 0);
});

test("two reads asked for at once are one read", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("one", 0.1 * SOL, ["AAA"]);
  const [first, second] = await Promise.all([books.sync(), books.sync()]);
  assert.equal(first, second);
  assert.equal(history.reads, 1);
  assert.equal(books.balance("AAA"), 0.1 * SOL);
});

test("the gap says how far the wallet is from the books, and the operator can book what stays unexplained to the house", async () => {
  const { books, history } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("fees", 0.1 * SOL, ["AAA"]);
  assert.equal(books.gap(0.23 * SOL), 0.1 * SOL, "the wallet already holds SOL the books have not read");
  assert.throws(() => books.settle(0.23 * SOL), /has not been read to its end/, "nothing is settled on a reading that is not complete");
  await books.sync();
  assert.equal(books.gap(0.23 * SOL), 0);
  assert.equal(books.settle(0.23 * SOL), 0);
  assert.equal(books.gap(0.2 * SOL), -0.03 * SOL, "less in the wallet than the books say");

  assert.equal(books.settle(0.24 * SOL), 0.01 * SOL);
  assert.equal(books.house, OPENING + 0.01 * SOL);
  assert.equal(books.balance("AAA"), 0.1 * SOL, "no token gains by it");
  assert.equal(books.settle(0.2 * SOL), -0.04 * SOL, "a shortfall the house can cover is the house's loss");
  assert.equal(books.balance("AAA"), 0.1 * SOL, "no token loses by it");
  assert.throws(() => books.settle(0.05 * SOL), /Some token's SOL is missing/, "the house cannot go below nothing");
});

test("more tokens with fees waiting than the books will remember: the smallest amounts are given up to the house", async () => {
  const { books, history } = await fresh();
  for (let n = 0; n < 2_000; n++) history.theirs(`payout-${n}`, 10, [], [{ mint: `mint-${n}`, lamports: 10 }]);
  history.theirs("smaller", 5, [], [{ mint: "smaller", lamports: 5 }]);
  history.theirs("larger", 5_000, [], [{ mint: "larger", lamports: 5_000 }]);
  while (!books.current) await books.sync();

  assert.equal(books.track("larger", ["larger"]), 5_000, "an amount worth having is kept");
  assert.equal(books.track("smaller", ["smaller"]), 0, "the smallest was let go");
  assert.equal(books.total(), history.held, "and nothing left the books: it is the house's");
});

test("the books survive a restart, and refuse a file they cannot trust", async () => {
  const { books, history, path } = await fresh();
  books.track("AAA", ["AAA"]);
  history.own("fees", 0.1 * SOL, ["AAA"]);
  history.theirs("early", 0.05 * SOL, ["split-D"], [{ mint: "DDD", lamports: 0.05 * SOL }]);
  await books.sync();

  const again = await WalletBooks.open({ path, wallet: WALLET, history, mustExist: true });
  assert.equal(again.balance("AAA"), 0.1 * SOL);
  assert.equal(again.house, OPENING + 0.05 * SOL);
  assert.equal(again.current, false, "a new process has read nothing yet");
  again.track("AAA", ["AAA"]);
  history.own("more", 0.02 * SOL, ["AAA"]);
  await again.sync();
  assert.equal(again.balance("AAA"), 0.12 * SOL, "it carries on from where it stopped");
  assert.equal(again.track("DDD", ["DDD"]), 0.05 * SOL, "what was waiting for a token is remembered too");

  assert.equal(JSON.parse(readFileSync(path, "utf8")).wallet, WALLET);
  await assert.rejects(WalletBooks.open({ path, wallet: "AnotherWa11et", history }), /different wallet/);
  writeFileSync(path, JSON.stringify({ version: 2, wallet: WALLET, cursor: null, house: 0, tokens: {}, unclaimed: {} }));
  await assert.rejects(WalletBooks.open({ path, wallet: WALLET, history }), /not a books file this version understands/);
  writeFileSync(path, "{ not json");
  await assert.rejects(WalletBooks.open({ path, wallet: WALLET, history }), /cannot be read/);
});

test("tokens that already trade are never handed fresh, empty books", async () => {
  const history = new ScriptedHistory();
  history.theirs("old", OPENING, []);
  const path = join(mkdtempSync(join(tmpdir(), "talon-books-")), "books.json");
  await assert.rejects(WalletBooks.open({ path, wallet: WALLET, history, mustExist: true }), /is missing.*Restore it from a copy/);
  assert.equal((await WalletBooks.open({ path, wallet: WALLET, history })).house, OPENING, "a first start, with no token yet, is fine");
});
