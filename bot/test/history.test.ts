import assert from "node:assert/strict";
import { test } from "node:test";
import { PUMP_PROGRAM_ID, pumpIdl } from "@pump-fun/pump-sdk";
import { Keypair } from "@solana/web3.js";
import bs58 from "bs58";
import type { RpcCall } from "../src/live/rpc";
import { ChainHistory, readPayout } from "../src/service/history";

// Addresses made up for the tests: none of them exists on-chain.
const key = () => Keypair.generate().publicKey.toBase58();
const WALLET = key();
const OTHER = key();
const MINT = key();
const PUMP = PUMP_PROGRAM_ID.toBase58();

const TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const MARKER = Buffer.from((pumpIdl as unknown as { events: { name: string; discriminator: number[] }[] }).events.find((event) => event.name === "DistributeCreatorFeesEvent")!.discriminator);

const NO_CURRENCY = "11111111111111111111111111111111";
const WRAPPED_SOL = "So11111111111111111111111111111111111111112";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";

/** A payout event as pump.fun's program writes it. `currency` is what it was paid in: none means SOL, as on real payouts. */
function payoutEvent(mint: string, shares: [string, number][], distributed: bigint, currency = NO_CURRENCY): Buffer {
  const address = (text: string) => Buffer.from(bs58.decode(text));
  const time = Buffer.alloc(8);
  time.writeBigInt64LE(1_800_000_000n);
  const count = Buffer.alloc(4);
  count.writeUInt32LE(shares.length);
  const total = Buffer.alloc(8);
  total.writeBigUInt64LE(distributed);
  return Buffer.concat([
    TAG,
    MARKER,
    time,
    address(mint),
    address(key()),
    address(key()),
    address(key()),
    count,
    ...shares.map(([holder, bps]) => {
      const share = Buffer.alloc(2);
      share.writeUInt16LE(bps);
      return Buffer.concat([address(holder), share]);
    }),
    total,
    address(currency),
  ]);
}

test("a payout event says which token paid and how much of it is the wallet's", () => {
  const whole = readPayout(payoutEvent(MINT, [[WALLET, 10_000]], 116_196n), WALLET, MARKER);
  assert.deepEqual(whole, { payout: { mint: MINT, lamports: 116_196 } });

  const half = readPayout(payoutEvent(MINT, [[OTHER, 5_000], [WALLET, 5_000]], 1_000_001n), WALLET, MARKER);
  assert.deepEqual(half, { payout: { mint: MINT, lamports: 500_000 } }, "rounded down, as the program pays");

  const none = readPayout(payoutEvent(MINT, [[OTHER, 10_000]], 1_000_000n), WALLET, MARKER);
  assert.deepEqual(none, { payout: { mint: MINT, lamports: 0 } }, "a payout to others is nothing to the wallet");
});

test("a payout in another currency is worth no SOL to anyone", () => {
  // pump.fun records payouts in other currencies with the same event: the amount is then in that currency's units.
  const inUsdc = readPayout(payoutEvent(MINT, [[WALLET, 10_000]], 5_000_000_000n, USDC), WALLET, MARKER);
  assert.deepEqual(inUsdc, { payout: { mint: MINT, lamports: 0 } });
  const inSomeCoin = readPayout(payoutEvent(MINT, [[WALLET, 10_000]], 5_000_000_000n, key()), WALLET, MARKER);
  assert.deepEqual(inSomeCoin, { payout: { mint: MINT, lamports: 0 } });

  const inWrappedSol = readPayout(payoutEvent(MINT, [[WALLET, 10_000]], 7_000n, WRAPPED_SOL), WALLET, MARKER);
  assert.deepEqual(inWrappedSol, { payout: { mint: MINT, lamports: 7_000 } }, "wrapped SOL is SOL");
});

test("anything that is not exactly a payout event is not read as one", () => {
  const event = payoutEvent(MINT, [[WALLET, 10_000]], 1_000_000n);
  const another = Buffer.from(event);
  another[8] = another[8]! ^ 0xff;
  assert.equal(readPayout(another, WALLET, MARKER), null, "another event of the program");
  assert.equal(readPayout(event.subarray(8), WALLET, MARKER), null, "the same bytes without the event marker");
  assert.equal(readPayout(Buffer.alloc(4), WALLET, MARKER), null);

  // A payout whose layout does not fit is reported as unreadable, never half-read.
  assert.deepEqual(readPayout(event.subarray(0, event.length - 1), WALLET, MARKER), { unreadable: true });
  assert.deepEqual(readPayout(Buffer.concat([event, Buffer.alloc(8)]), WALLET, MARKER), { unreadable: true }, "a field this version does not know was added");
  assert.deepEqual(readPayout(payoutEvent(MINT, [[WALLET, 6_000]], 1_000_000n), WALLET, MARKER), { unreadable: true }, "shares that do not add up to the whole");
  const liar = payoutEvent(MINT, [[WALLET, 10_000]], 1_000_000n);
  liar.writeUInt32LE(4_000_000, 24 + 32 * 4);
  assert.deepEqual(readPayout(liar, WALLET, MARKER), { unreadable: true }, "a count larger than the event");
});

interface FakeTx {
  signature: string;
  keys: string[];
  signers?: number;
  pre: number[];
  post: number[];
  loaded?: { writable: string[]; readonly: string[] };
  inner?: { program: string; data: Buffer }[];
  /** The node did not keep what ran inside the transaction. */
  innerLost?: boolean;
  failed?: boolean;
}

/** A node that knows a fixed list of transactions, newest last. */
function node(transactions: FakeTx[], balance = 0) {
  const calls: { method: string; params: unknown[] }[] = [];
  /** Transactions the node lists but cannot return yet. */
  const pending = new Set<string>();
  const call: RpcCall = async (method, params) => {
    calls.push({ method, params });
    if (method === "getBalance") return { value: balance };
    if (method === "getSignaturesForAddress") {
      const options = params[1] as { limit: number; before?: string };
      const newestFirst = [...transactions].reverse();
      const from = options.before ? newestFirst.findIndex((tx) => tx.signature === options.before) + 1 : 0;
      return newestFirst.slice(from, from + options.limit).map((tx) => ({ signature: tx.signature }));
    }
    if (method === "getTransaction") {
      const tx = transactions.find((candidate) => candidate.signature === params[0]);
      if (!tx || pending.has(tx.signature)) return null;
      const all = [...tx.keys, ...(tx.loaded?.writable ?? []), ...(tx.loaded?.readonly ?? [])];
      return {
        transaction: { message: { accountKeys: tx.keys, header: { numRequiredSignatures: tx.signers ?? 1 } } },
        meta: {
          err: tx.failed ? { InstructionError: [0, "Custom"] } : null,
          preBalances: tx.pre,
          postBalances: tx.post,
          loadedAddresses: tx.loaded,
          innerInstructions: tx.innerLost ? null : tx.inner ? [{ index: 0, instructions: tx.inner.map((instruction) => ({ programIdIndex: all.indexOf(instruction.program), data: bs58.encode(instruction.data) })) }] : [],
        },
      };
    }
    throw new Error(`unexpected call ${method}`);
  };
  return { call, calls, pending };
}

/** `count` plain transactions that pay the wallet one lamport each. */
const filler = (count: number, from = 0): FakeTx[] => Array.from({ length: count }, (_, n) => ({ signature: `tx-${from + n}`, keys: [OTHER, WALLET], pre: [10, from + n], post: [9, from + n + 1] }));

test("a transaction is read for what it did to the wallet, who signed it and what pump.fun reported paying", async () => {
  const stranger = key();
  const { call } = node([
    // The bot's own order: the wallet signs and pays.
    { signature: "own-buy", keys: [WALLET, MINT, PUMP], pre: [1_000_000, 0, 1], post: [400_000, 0, 1] },
    // Someone else has the token's fees paid out to the wallet.
    { signature: "crank", keys: [stranger, WALLET, PUMP], pre: [50_000, 400_000, 1], post: [45_000, 516_196, 1], inner: [{ program: PUMP, data: payoutEvent(MINT, [[WALLET, 10_000]], 116_196n) }] },
    // The wallet is only reached through an address table, and is the second of two signers' worth of keys.
    { signature: "via-table", keys: [stranger, OTHER], signers: 2, pre: [9, 9, 516_196], post: [8, 9, 516_200], loaded: { writable: [WALLET], readonly: [] } },
    // The wallet is not part of it at all.
    { signature: "elsewhere", keys: [stranger, OTHER], pre: [5, 5], post: [4, 6] },
  ]);
  const history = new ChainHistory(call, WALLET);

  assert.deepEqual(await history.record("own-buy"), { signature: "own-buy", lamports: -600_000, signed: true, accounts: [WALLET, MINT, PUMP], payouts: [] });
  const crank = (await history.record("crank"))!;
  assert.equal(crank.signed, false);
  assert.equal(crank.lamports, 116_196);
  assert.deepEqual(crank.payouts, [{ mint: MINT, lamports: 116_196 }]);
  const table = (await history.record("via-table"))!;
  assert.deepEqual([table.lamports, table.signed], [4, false], "found by its place among the loaded addresses, and not a signer");
  assert.equal((await history.record("elsewhere"))!.lamports, 0);
  assert.equal(await history.record("unknown-to-the-node"), null);
});

test("only pump.fun's own program is believed about a payout, and only in a transaction that went through", async () => {
  const impostor = key();
  const event = payoutEvent(MINT, [[WALLET, 10_000]], 900_000n);
  const { call } = node([
    // Another program records the very same bytes while sending the wallet SOL.
    { signature: "forged", keys: [OTHER, WALLET, impostor], pre: [1_000_000, 0, 1], post: [100_000, 900_000, 1], inner: [{ program: impostor, data: event }] },
    // The real program, in a transaction that failed.
    { signature: "failed", keys: [OTHER, WALLET, PUMP], pre: [5_000, 900_000, 1], post: [0, 900_000, 1], inner: [{ program: PUMP, data: event }], failed: true },
    // The real program, with one payout this version cannot read next to one it can.
    {
      signature: "half-known",
      keys: [OTHER, WALLET, PUMP],
      pre: [5_000, 900_000, 1],
      post: [0, 1_900_000, 1],
      inner: [
        { program: PUMP, data: event },
        { program: PUMP, data: Buffer.concat([payoutEvent(key(), [[WALLET, 10_000]], 100_000n), Buffer.alloc(8)]) },
      ],
    },
  ]);
  const lines: string[] = [];
  const history = new ChainHistory(call, WALLET, (line) => lines.push(line));

  const forged = (await history.record("forged"))!;
  assert.equal(forged.lamports, 900_000);
  assert.deepEqual(forged.payouts, [], "the SOL arrived, but nothing says it is the token's");
  assert.deepEqual((await history.record("failed"))!.payouts, []);
  assert.deepEqual((await history.record("half-known"))!.payouts, [], "one unreadable payout and the whole transaction's split is unknown");
  assert.match(lines.join("\n"), /half-known is written in a layout this version does not know/);
});

test("a payout in another currency cannot take the place of a real one in the same transaction", async () => {
  const hostile = key();
  // One transaction: a coin priced in something else "pays" the wallet five billion units, then token MINT's real fees arrive.
  const { call } = node([
    {
      signature: "two-payouts",
      keys: [OTHER, WALLET, PUMP],
      pre: [10_000, 0, 1],
      post: [5_000, 1_000_000_000, 1],
      inner: [
        { program: PUMP, data: payoutEvent(hostile, [[WALLET, 10_000]], 5_000_000_000n, USDC) },
        { program: PUMP, data: payoutEvent(MINT, [[WALLET, 10_000]], 1_000_000_000n) },
      ],
    },
  ]);
  const record = (await new ChainHistory(call, WALLET).record("two-payouts"))!;
  assert.deepEqual(record.payouts, [{ mint: MINT, lamports: 1_000_000_000 }], "only the payout made in SOL counts, and it counts in full");
});

test("the bot's own fee collection says what pump.fun paid in it, and is booked even by a node that kept nothing of it", async () => {
  const claim = { signature: "own-claim", keys: [WALLET, MINT, PUMP], pre: [1_000, 0, 1], post: [500_995_000, 0, 1], inner: [{ program: PUMP, data: payoutEvent(MINT, [[WALLET, 10_000]], 501_000_000n) }] };
  const { call } = node([claim, { ...claim, signature: "own-claim-bare", innerLost: true }, { signature: "own-sale", keys: [WALLET, MINT, PUMP], pre: [10, 0, 1], post: [900, 0, 1] }]);
  const history = new ChainHistory(call, WALLET);

  const record = (await history.record("own-claim"))!;
  assert.equal(record.signed, true);
  assert.deepEqual(record.payouts, [{ mint: MINT, lamports: 501_000_000 }]);
  // Its token gets the whole of it either way, so nothing waits: only the operator's cut goes untaken.
  assert.deepEqual((await history.record("own-claim-bare"))!.payouts, []);
  assert.deepEqual((await history.record("own-sale"))!.payouts, [], "a sale brings SOL in too, and is no payout");
});

test("someone else's transaction is not read until a node can say what ran inside it", async () => {
  const transactions: FakeTx[] = [
    { signature: "crank", keys: [OTHER, WALLET, PUMP], pre: [9, 0, 1], post: [4, 500, 1], inner: [{ program: PUMP, data: payoutEvent(MINT, [[WALLET, 10_000]], 500n) }], innerLost: true },
    { signature: "own", keys: [WALLET, MINT], pre: [500, 0], post: [300, 0], innerLost: true },
  ];
  const { call } = node(transactions);
  const history = new ChainHistory(call, WALLET);
  assert.equal(await history.record("crank"), null, "without it a payout would be taken for a plain transfer, for good");
  assert.equal((await history.record("own"))!.lamports, -200, "the bot's own order needs no such reading");

  transactions[0]!.innerLost = false;
  assert.deepEqual((await history.record("crank"))!.payouts, [{ mint: MINT, lamports: 500 }]);
});

test("the books start from the wallet's latest transaction and what the wallet held right after it", async () => {
  const { call } = node([...filler(3), { signature: "latest", keys: [OTHER, WALLET], pre: [10, 3], post: [3, 10] }], 999);
  assert.deepEqual(await new ChainHistory(call, WALLET).newest(), { signature: "latest", lamports: 10 }, "from the transaction itself, not from a balance asked for separately");

  const empty = node([], 130_000_000);
  assert.deepEqual(await new ChainHistory(empty.call, WALLET).newest(), { signature: null, lamports: 130_000_000 }, "a wallet with no history: what it holds");

  const notYet = node(filler(1));
  notYet.pending.add("tx-0");
  await assert.rejects(new ChainHistory(notYet.call, WALLET).newest(), /cannot be read yet/);

  // The wallet's very first transaction lands between the two questions: it is found, not counted twice.
  const list: FakeTx[] = [];
  const racing = node(list, 130_000_000);
  const landsMeanwhile: RpcCall = async (method, params) => {
    const answer = await racing.call(method, params);
    if (method === "getBalance") list.push({ signature: "first-ever", keys: [OTHER, WALLET], pre: [200_000_000, 0], post: [70_000_000, 130_000_000] });
    return answer;
  };
  assert.deepEqual(await new ChainHistory(landsMeanwhile, WALLET).newest(), { signature: "first-ever", lamports: 130_000_000 });
});

test("new transactions are listed oldest first, back to the last one booked and no further", async () => {
  const transactions = filler(130);
  const { call, calls } = node(transactions);
  const history = new ChainHistory(call, WALLET);

  assert.deepEqual(await history.since("tx-127"), ["tx-128", "tx-129"]);
  assert.equal(calls.length, 1, "a short first look is enough when little is new");

  calls.length = 0;
  const many = await history.since("tx-9");
  assert.equal(many.length, 120);
  assert.deepEqual([many[0], many.at(-1)], ["tx-10", "tx-129"]);
  assert.equal(calls.length, 2, "then it pages back until the last one booked is met");

  assert.equal((await history.since(null)).length, 130, "with nothing booked yet, the whole history");
  assert.deepEqual(await history.since("tx-129"), []);
});

test("a node that has never heard of the last transaction booked is not believed", async () => {
  const { call } = node(filler(60));
  const history = new ChainHistory(call, WALLET);
  // Reading on from an unknown point would hand back the whole history as if it were new.
  await assert.rejects(history.since("a-transaction-this-node-does-not-have"), /does not reach back to the last transaction booked/);
});
