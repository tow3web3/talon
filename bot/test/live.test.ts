import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { AddressLookupTableAccount, Keypair, PublicKey, TransactionInstruction, TransactionMessage } from "@solana/web3.js";
import { TalonEngine } from "../src/core/engine";
import { Runtime } from "../src/core/runtime";
import { UnknownOutcomeError, type Attempt, type Chain, type FeeRoute, type MarketState, type Run } from "../src/live/chain";
import { MAX_TRANSACTION_BYTES, fitTransaction, openingDeposits } from "../src/live/pump";
import { feeLine, readLiveSettings } from "../src/live/setup";
import { StateStore } from "../src/live/store";
import { LiveVenue, type LiveOptions } from "../src/live/venue";
import { createKeypair, loadKeypair } from "../src/live/wallet";

const NETWORK_FEE = 0.00001;

/** A constant-product market and a wallet, standing in for the blockchain. Records every call. */
class ScriptedChain implements Chain {
  readonly wallet = "BotWa11et";
  feeRoute: FeeRoute = "creator";
  state: MarketState | null = { phase: "curve", slot: 1, price: 0.001, solReserve: 100, tokenReserve: 100_000, walletSol: 5, walletTokens: 0 };
  calls: { what: "buy" | "sell" | "claim"; run: Run; amount: number }[] = [];
  /** When set, the next order fails with this message. */
  failWith: string | null = null;
  /** When true, a sent order's fate cannot be established. */
  lost = false;
  waitingFees = 0;
  /** When set, the next buy that is sent also opens an account and pays this deposit for it. */
  openingDeposit = 0;
  private sent = 0;

  async observe(): Promise<MarketState | null> {
    return this.state ? { ...this.state } : null;
  }

  async buy(sol: number, run: Run): Promise<Attempt> {
    this.calls.push({ what: "buy", run, amount: sol });
    const pool = this.state!;
    const spend = sol / 1.02; // the slippage allowance is held back from the budget
    const quote = { sol: spend, tokens: (pool.tokenReserve * spend) / (pool.solReserve + spend) };
    const deposit = run === "send" && !this.failWith && !this.lost ? this.openingDeposit : 0;
    if (deposit > 0) this.openingDeposit = 0;
    return this.finish(run, quote, { sol: -(spend + NETWORK_FEE + deposit), tokens: quote.tokens, ...(deposit > 0 ? { deposit } : {}) }, spend);
  }

  async sell(tokens: number, run: Run): Promise<Attempt> {
    this.calls.push({ what: "sell", run, amount: tokens });
    const pool = this.state!;
    const out = (pool.solReserve * tokens) / (pool.tokenReserve + tokens);
    return this.finish(run, { sol: out, tokens }, { sol: out - NETWORK_FEE, tokens: -tokens }, -out);
  }

  async claimable(): Promise<number> {
    return this.waitingFees;
  }

  async claim(run: Run): Promise<Attempt> {
    this.calls.push({ what: "claim", run, amount: this.waitingFees });
    const fees = this.waitingFees;
    const attempt = await this.finish(run, { sol: fees, tokens: 0 }, { sol: fees - NETWORK_FEE, tokens: 0 }, 0);
    if (run === "send" && attempt.change) this.waitingFees = 0;
    return attempt;
  }

  /** Other traders move the pool between two readings. */
  othersTrade(sol: number): void {
    const pool = this.state!;
    const k = pool.solReserve * pool.tokenReserve;
    pool.solReserve += sol;
    pool.tokenReserve = k / pool.solReserve;
    pool.price = pool.solReserve / pool.tokenReserve;
  }

  private async finish(run: Run, quote: { sol: number; tokens: number }, change: { sol: number; tokens: number; deposit?: number }, poolSol: number): Promise<Attempt> {
    if (run === "build") return { quote, change: null };
    if (this.failWith) {
      const error = this.failWith;
      this.failWith = null;
      return { quote, change: null, error };
    }
    if (run === "simulate") return { quote, change };
    if (this.lost) throw new UnknownOutcomeError("LostSignature");

    const pool = this.state!;
    pool.walletSol += change.sol;
    pool.walletTokens += change.tokens;
    pool.solReserve += poolSol;
    pool.tokenReserve -= change.tokens;
    pool.price = pool.solReserve / pool.tokenReserve;
    return { quote, change: { ...change, signature: `Signature${++this.sent}` } };
  }
}

function setup(options: Partial<LiveOptions> & { send: boolean }) {
  const chain = new ScriptedChain();
  const notes: string[] = [];
  const venue = new LiveVenue({ chain, maxOrderSol: 1, minClaimSol: 0.02, log: (note) => notes.push(note), ...options });
  return { chain, venue, notes };
}

const runs = (chain: ScriptedChain) => chain.calls.map((call) => call.run);

test("a rehearsal never sends anything", async () => {
  const { chain, venue } = setup({ send: false });
  chain.waitingFees = 1;
  await venue.nextTick();

  const bought = await venue.buy(0.5);
  const sold = await venue.sell(1000);
  const fees = await venue.claimFees();

  assert.ok(bought && bought.tokens > 0 && bought.signature === undefined, "the buy is booked at the quoted price, with no signature");
  assert.ok(sold && sold.sol > 0);
  assert.equal(fees, 1, "fees waiting on-chain are counted");
  assert.ok(!runs(chain).includes("send"), `only build and simulate, got ${runs(chain)}`);
  assert.equal(venue.balances(), null, "the treasury is pretend money, so the wallet does not correct it");
  assert.equal(chain.state!.walletSol, 5, "the wallet is untouched");
});

test("a rehearsal simulates when the wallet could pay, and only builds when it could not", async () => {
  const funded = setup({ send: false });
  await funded.venue.nextTick();
  await funded.venue.buy(0.5);
  assert.deepEqual(runs(funded.chain), ["simulate"]);

  const empty = setup({ send: false });
  empty.chain.state!.walletSol = 0;
  await empty.venue.nextTick();
  const fill = await empty.venue.buy(0.5);
  assert.deepEqual(runs(empty.chain), ["build"]);
  assert.ok(fill && fill.tokens > 0, "still booked, so an unfunded rehearsal shows what the bot would do");
});

test("a rehearsal only builds a sale of tokens the real wallet does not hold", async () => {
  const pretend = setup({ send: false });
  await pretend.venue.nextTick();
  const fill = await pretend.venue.sell(1000);
  assert.deepEqual(runs(pretend.chain), ["build"], "the wallet holds none: a simulation could only fail");
  assert.ok(fill && fill.sol > 0, "still booked at the quoted price");
  assert.doesNotMatch(pretend.notes.join("\n"), /would fail/);

  const held = setup({ send: false });
  held.chain.state!.walletTokens = 1000;
  await held.venue.nextTick();
  await held.venue.sell(1000);
  assert.deepEqual(runs(held.chain), ["simulate"]);
});

test("a rehearsal counts fees as they build up, once each", async () => {
  const { chain, venue } = setup({ send: false });
  await venue.nextTick();
  chain.waitingFees = 0.4;
  assert.equal(await venue.claimFees(), 0.4);
  assert.equal(await venue.claimFees(), 0, "nothing new since the last look");
  chain.waitingFees = 0.5;
  assert.ok(Math.abs((await venue.claimFees()) - 0.1) < 1e-12);
  chain.waitingFees = 0.05; // collected by hand in the meantime
  assert.equal(await venue.claimFees(), 0);
  chain.waitingFees = 0.25;
  assert.ok(Math.abs((await venue.claimFees()) - 0.2) < 1e-12);
});

test("live: a buy is booked at what really left the wallet, with its signature", async () => {
  const { chain, venue } = setup({ send: true });
  await venue.nextTick();
  const fill = await venue.buy(0.5);

  assert.deepEqual(runs(chain), ["send"]);
  assert.ok(fill);
  assert.ok(Math.abs(fill.sol - (0.5 / 1.02 + NETWORK_FEE)) < 1e-12, "network fee included in the cost");
  assert.ok(fill.sol <= 0.5, "never more than the order");
  assert.equal(fill.signature, "Signature1");

  await venue.nextTick();
  const held = venue.balances();
  assert.ok(held && Math.abs(held.sol - (5 - fill.sol)) < 1e-12 && Math.abs(held.tokens - fill.tokens) < 1e-9, "the wallet is reported as it is");
});

test("live: the deposit for an account a first buy opens is kept out of what the tokens cost", async () => {
  const DEPOSIT = 0.00076735;
  const { chain, venue } = setup({ send: true });
  const engine = new TalonEngine({ seedSol: 5, params: { warmupMin: 0 } });
  const runtime = new Runtime({ mode: "live", venue, engine });
  await runtime.step();

  chain.openingDeposit = DEPOSIT;
  await venue.nextTick();
  const first = await venue.buy(0.01);
  assert.ok(first);
  const paidForTokens = 0.01 / 1.02 + NETWORK_FEE;
  assert.ok(Math.abs(first.sol - paidForTokens) < 1e-12, `booked ${first.sol}: the price and the network fee, not the deposit`);
  assert.ok(Math.abs(chain.state!.walletSol - (5 - paidForTokens - DEPOSIT)) < 1e-12, "the deposit did leave the wallet");

  // The next buy opens nothing: it is booked at all that left the wallet.
  const second = await venue.buy(0.01);
  assert.ok(second && Math.abs(second.sol - paidForTokens) < 1e-12);

  // The books take the deposit up with the wallet's balance.
  engine.onFill({ t: Date.now(), side: "buy", sol: first.sol, tokens: first.tokens, price: first.sol / first.tokens, reason: "test" });
  engine.onFill({ t: Date.now(), side: "buy", sol: second.sol, tokens: second.tokens, price: second.sol / second.tokens, reason: "test" });
  assert.ok(Math.abs(engine.treasury.sol - chain.state!.walletSol - DEPOSIT) < 1e-12, "before the next reading, the books are ahead by the deposit");
  await runtime.step();
  assert.ok(Math.abs(engine.treasury.sol - chain.state!.walletSol) < 1e-12, "after it, they match the wallet");
  assert.ok(Math.abs(engine.treasury.costBasisSol - 2 * paidForTokens) < 1e-12, "and the cost of the tokens is unchanged");
});

test("the deposits a transaction paid are the balances of the accounts it opened", () => {
  // The wallet, an account that existed, a token account opened by the buy, and one opened and closed again.
  assert.equal(openingDeposits({ preBalances: [50_000_000, 2_039_280, 0, 0], postBalances: [47_988_664, 3_249_805, 767_350, 0] }), 767_350);
  // A wallet that started empty is not an account the transaction opened.
  assert.equal(openingDeposits({ preBalances: [0, 1_000], postBalances: [5_000, 2_000] }), 0);
  assert.equal(openingDeposits({ preBalances: [1], postBalances: [1] }), 0);
});

test("live: the flow of other traders leaves out the bot's own trades", async () => {
  const { chain, venue } = setup({ send: true });
  await venue.nextTick();
  await venue.buy(0.5); // adds about 0.49 SOL to the pool
  chain.othersTrade(2);
  const afterBuy = await venue.nextTick();
  assert.ok(Math.abs(afterBuy!.netFlowSol - 2) < 1e-6, `others bought 2 SOL, got ${afterBuy!.netFlowSol}`);

  await venue.sell(1000);
  chain.othersTrade(-1.5);
  const afterSell = await venue.nextTick();
  assert.ok(Math.abs(afterSell!.netFlowSol + 1.5) < 1e-6, `others sold 1.5 SOL, got ${afterSell!.netFlowSol}`);

  const quiet = await venue.nextTick();
  assert.equal(quiet!.netFlowSol, 0);
});

test("live: graduation is not mistaken for a flood of buying", async () => {
  const { chain, venue } = setup({ send: true });
  await venue.nextTick();
  chain.state = { ...chain.state!, phase: "pool", solReserve: 400, tokenReserve: 380_000, price: 400 / 380_000 };
  const tick = await venue.nextTick();
  assert.equal(tick!.netFlowSol, 0);
  chain.othersTrade(3);
  assert.ok(Math.abs((await venue.nextTick())!.netFlowSol - 3) < 1e-6, "flow resumes on the pool");
});

test("live: an order above the limit is refused before it reaches the chain", async () => {
  const { chain, venue, notes } = setup({ send: true, maxOrderSol: 0.25 });
  await venue.nextTick();
  assert.equal(await venue.buy(0.3), null);
  assert.equal(chain.calls.length, 0);
  assert.match(notes.join("\n"), /order limit/);
  assert.ok(await venue.buy(0.25), "the limit itself is allowed");
});

test("live: a transaction that fails is a rejection, not a fill", async () => {
  const { chain, venue, notes } = setup({ send: true });
  await venue.nextTick();
  chain.failWith = "slippage exceeded";
  assert.equal(await venue.buy(0.5), null);
  assert.match(notes.join("\n"), /did not go through: slippage exceeded/);
  assert.ok(await venue.buy(0.5), "the next one goes through");
});

test("live: never tries to sell more tokens than the wallet holds", async () => {
  const { chain, venue } = setup({ send: true });
  chain.state!.walletTokens = 400;
  await venue.nextTick();
  const fill = await venue.sell(1000);
  assert.equal(chain.calls[0]!.amount, 400);
  assert.equal(fill!.tokens, 400);

  chain.state!.walletTokens = 0;
  await venue.nextTick();
  chain.calls.length = 0;
  assert.equal(await venue.sell(1000), null);
  assert.equal(chain.calls.length, 0);
});

test("live: the stop switch blocks every transaction", async () => {
  let stop = true;
  const { chain, venue, notes } = setup({ send: true, halted: () => stop });
  chain.waitingFees = 1;
  chain.state!.walletTokens = 1000;
  await venue.nextTick();

  assert.equal(await venue.buy(0.5), null);
  assert.equal(await venue.sell(500), null);
  assert.equal(await venue.claimFees(), 0);
  assert.equal(chain.calls.length, 0, "nothing reached the chain");
  assert.match(notes.join("\n"), /stop switch is on/);

  stop = false;
  assert.ok(await venue.buy(0.5), "trading resumes when the switch is released");
});

test("live: an order whose fate is unknown stops trading until a restart", async () => {
  const { chain, venue, notes } = setup({ send: true });
  chain.waitingFees = 1;
  await venue.nextTick();
  chain.lost = true;
  assert.equal(await venue.buy(0.5), null);
  assert.match(notes.join("\n"), /Trading is stopped/);

  chain.lost = false;
  chain.calls.length = 0;
  assert.equal(await venue.buy(0.5), null);
  assert.equal(await venue.sell(100), null);
  assert.equal(await venue.claimFees(), 0);
  assert.equal(chain.calls.length, 0, "no further order is attempted");
});

test("live: fees are collected only once enough has built up, and booked at what arrived", async () => {
  const { chain, venue } = setup({ send: true, minClaimSol: 0.05 });
  await venue.nextTick();
  chain.waitingFees = 0.03;
  assert.equal(await venue.claimFees(), 0);
  assert.equal(chain.calls.length, 0, "not worth a transaction yet");

  chain.waitingFees = 0.3;
  assert.ok(Math.abs((await venue.claimFees()) - (0.3 - NETWORK_FEE)) < 1e-12);
  assert.equal(chain.waitingFees, 0);
});

test("a wallet that is not entitled to the fees never tries to collect them", async () => {
  const { chain, venue } = setup({ send: true });
  chain.feeRoute = "none";
  chain.waitingFees = 5;
  await venue.nextTick();
  assert.equal(await venue.claimFees(), 0);
  assert.equal(chain.calls.length, 0);
});

test("the check says where the creator fees go, and whether that can still change", () => {
  const creator = "SomeOtherWallet";
  assert.match(feeLine({ feeRoute: "creator", shareBps: 0, sharing: null, creator }), /is the token's creator/);

  const locked = feeLine({ feeRoute: "shared", shareBps: 10_000, sharing: { locked: true }, creator });
  assert.match(locked, /^100% reach this wallet/);
  assert.match(locked, /locked/);

  const open = feeLine({ feeRoute: "shared", shareBps: 5_000, sharing: { locked: false }, creator });
  assert.match(open, /^50% reach this wallet/);
  assert.match(open, /can still change the split, once/);

  // A split that leaves the wallet out and is locked cannot be repaired: say so plainly.
  const leftOut = feeLine({ feeRoute: "none", shareBps: 0, sharing: { locked: true }, creator });
  assert.match(leftOut, /^NOT routed to this wallet/);
  assert.match(leftOut, /does not list it/);
  assert.match(leftOut, /locked/);

  assert.match(feeLine({ feeRoute: "none", shareBps: 0, sharing: null, creator }), /they go to SomeOtherWallet/);
});

test("live: the books follow the wallet, and a lasting token shortfall is written off", async () => {
  const { chain, venue } = setup({ send: true });
  const engine = new TalonEngine({ seedSol: 5 });
  const runtime = new Runtime({ mode: "live", venue, engine });
  await runtime.step();
  assert.equal(engine.treasury.sol, 5);

  // Someone tops the wallet up by hand: the books follow, and the site says so.
  chain.state!.walletSol = 7.5;
  await runtime.step();
  assert.equal(engine.treasury.sol, 7.5);
  assert.match(runtime.snapshot().journal.at(-1)!.note, /differs from the books by \+2\.500 SOL/);

  // The bot holds tokens on its books, then they leave the wallet.
  engine.onFill({ t: Date.now(), side: "buy", sol: 1, tokens: 1000, price: 0.001, reason: "test" });
  chain.state!.walletSol = 6.5;
  chain.state!.walletTokens = 1000;
  await runtime.step();
  assert.equal(engine.treasury.tokens, 1000);

  chain.state!.walletTokens = 250;
  await runtime.step();
  await runtime.step();
  assert.equal(engine.treasury.tokens, 1000, "two low readings are not enough: it could be a lagging node");
  await runtime.step();
  assert.equal(engine.treasury.tokens, 250, "the third one is acted on");
  assert.ok(Math.abs(engine.treasury.costBasisSol - 0.25) < 1e-9);
  assert.match(runtime.snapshot().journal.at(-1)!.note, /750 fewer tokens/);
});

test("a saved run resumes with its history, its trades and its books", async () => {
  const { venue } = setup({ send: true });
  const engine = new TalonEngine({ seedSol: 5 });
  const runtime = new Runtime({ mode: "live", venue, engine });
  for (let i = 0; i < 3; i++) await runtime.step();
  engine.onFill({ t: Date.now(), side: "buy", sol: 1, tokens: 1000, price: 0.001, reason: "Dip of 10.0% from the high", tier: 2, signature: "Signature1" });

  const dir = mkdtempSync(join(tmpdir(), "talon-test-"));
  const identity = { kind: "live", mint: "Mint111", wallet: "BotWa11et" } as const;
  const store = new StateStore(join(dir, "state.json"), identity);
  assert.equal(store.load(), null, "nothing saved yet");
  store.save(runtime.exportState());

  const books = new TalonEngine();
  const resumed = new Runtime({ mode: "live", venue: setup({ send: true }).venue, engine: books });
  resumed.importState(store.load()!, Date.now());
  assert.equal(books.treasury.tokens, 1000);
  assert.equal(books.treasury.costBasisSol, 1);
  assert.equal(books.treasury.buys, 1);
  assert.deepEqual(resumed.snapshot().series, runtime.snapshot().series);
  assert.deepEqual(resumed.snapshot().trades, runtime.snapshot().trades);
  assert.equal(resumed.snapshot().startedAt, runtime.snapshot().startedAt);

  // A file saved for another token, wallet or kind of run is refused, not silently reused.
  assert.throws(() => new StateStore(store.path, { ...identity, mint: "OtherMint" }).load(), /different mint/);
  assert.throws(() => new StateStore(store.path, { ...identity, wallet: "OtherWallet" }).load(), /different wallet/);
  assert.throws(() => new StateStore(store.path, { ...identity, kind: "rehearsal" }).load(), /different kind/);

  // So is a damaged one: starting from nothing would forget what the bot holds.
  writeFileSync(store.path, readFileSync(store.path, "utf8").slice(0, 40));
  assert.throws(() => store.load(), /cannot be read/);
});

test("the wallet key file is private, never overwritten, and checked before use", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "talon-test-"));
  const path = join(dir, "keys", "wallet.json");

  const address = createKeypair(path);
  assert.equal(statSync(path).mode & 0o777, 0o600, "readable by its owner only");
  assert.equal(loadKeypair(path).publicKey.toBase58(), address);
  assert.throws(() => createKeypair(path), /already exists/);
  assert.equal(loadKeypair(path).publicKey.toBase58(), address, "the existing key is untouched");

  chmodSync(path, 0o644);
  assert.throws(() => loadKeypair(path), /can be read by other users/);

  const junk = join(dir, "junk.json");
  writeFileSync(junk, "[1,2,3]", { mode: 0o600 });
  assert.throws(() => loadKeypair(junk), /not a key file/);
  assert.throws(() => loadKeypair(join(dir, "missing.json")), /No key file/);
});

test("live settings: sending is off unless asked for, and needs the key file", () => {
  // Any valid addresses will do here: these two are Solana's own wrapped-SOL mint and system program.
  const base = { TOKEN_MINT: "So11111111111111111111111111111111111111112", RPC_URL: "https://rpc.example", WALLET_ADDRESS: "11111111111111111111111111111111" };
  const settings = readLiveSettings(base);
  assert.equal(settings.send, false);
  assert.equal(settings.signer, undefined);
  assert.deepEqual([settings.maxOrderSol, settings.maxDailyBuySol, settings.slippagePct], [0.5, 5, 2], "conservative limits by default");

  assert.equal(readLiveSettings({ ...base, LIVE_SEND: "true" }).send, false, "only the exact value 1 arms it");
  assert.throws(() => readLiveSettings({ ...base, LIVE_SEND: "1" }), /needs KEYPAIR_PATH/);
  assert.throws(() => readLiveSettings({ ...base, TOKEN_MINT: undefined }), /needs TOKEN_MINT/);
  assert.throws(() => readLiveSettings({ ...base, RPC_URL: undefined }), /needs RPC_URL/);
  assert.throws(() => readLiveSettings({ ...base, WALLET_ADDRESS: undefined }), /KEYPAIR_PATH/);
  assert.throws(() => readLiveSettings({ ...base, TOKEN_MINT: "not-an-address" }), /not a valid Solana address/);
  assert.throws(() => readLiveSettings({ ...base, MAX_ORDER_SOL: "-1" }), /above zero/);
});

/** A stand-in order naming `count` accounts nobody else names, as a busy pool's order does. */
function orderNaming(count: number): { message: TransactionMessage; named: PublicKey[] } {
  const payer = Keypair.generate().publicKey;
  const named = Array.from({ length: count }, () => Keypair.generate().publicKey);
  const instruction = new TransactionInstruction({
    programId: Keypair.generate().publicKey,
    keys: named.map((pubkey) => ({ pubkey, isSigner: false, isWritable: false })),
    data: Buffer.alloc(24),
  });
  return { message: new TransactionMessage({ payerKey: payer, recentBlockhash: PublicKey.default.toBase58(), instructions: [instruction] }), named };
}

function tableOf(addresses: PublicKey[]): AddressLookupTableAccount {
  return new AddressLookupTableAccount({
    key: Keypair.generate().publicKey,
    state: { deactivationSlot: BigInt("0xffffffffffffffff"), lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, authority: undefined, addresses },
  });
}

test("an order that fits is sent as it is, without the address table", () => {
  const { message, named } = orderNaming(10);
  const transaction = fitTransaction(message, tableOf(named));
  assert.ok(transaction);
  assert.equal(transaction.message.addressTableLookups.length, 0);
  assert.ok(transaction.serialize().length <= MAX_TRANSACTION_BYTES);
});

test("an order too long for the network is shortened with the address table", () => {
  const { message, named } = orderNaming(40);
  assert.equal(fitTransaction(message, null), null, "40 accounts do not fit on their own");

  const transaction = fitTransaction(message, tableOf(named));
  assert.ok(transaction);
  assert.equal(transaction.message.addressTableLookups.length, 1);
  assert.ok(transaction.serialize().length <= MAX_TRANSACTION_BYTES);
});

test("an order no table can shorten is refused instead of being sent to fail", () => {
  const { message } = orderNaming(40);
  assert.equal(fitTransaction(message, tableOf([Keypair.generate().publicKey])), null);
  const huge = orderNaming(80);
  assert.equal(fitTransaction(huge.message, null), null);
});
