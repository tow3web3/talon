import assert from "node:assert/strict";
import { test } from "node:test";
import { PUMP_PROGRAM_ID, canonicalPumpPoolPda, feeSharingConfigPda } from "@pump-fun/pump-sdk";
import { Keypair, PublicKey, SystemProgram, type AccountInfo } from "@solana/web3.js";
import { RouteError, checkDestination, factsOf, planRoute, readToken, routeAccounts, type TokenState } from "../src/live/route";

// Every address here is made up on the spot: none belongs to a real wallet or token.
const key = () => Keypair.generate().publicKey;
const SOL = new PublicKey("So11111111111111111111111111111111111111112");

interface Shape {
  /** Graduated, with its pool open. */
  pool?: boolean;
  /** Curve complete, pool not opened yet. */
  migrating?: boolean;
  /** A fee split the token's fees are paid through. */
  split?: { admin: PublicKey; locked: boolean; holders: [PublicKey, number][] };
  /** A fee split that was used, after which the fees went back to the creator's own wallet. */
  shell?: boolean;
}

function token(creator: PublicKey, shape: Shape = {}): TokenState {
  const mint = key();
  const paidTo = shape.split ? feeSharingConfigPda(mint) : creator;
  const sharing = shape.split
    ? { admin: shape.split.admin, adminRevoked: shape.split.locked, version: 2, shareholders: shape.split.holders.map(([address, shareBps]) => ({ address, shareBps })) }
    : shape.shell
      ? { admin: PublicKey.default, adminRevoked: true, version: 2, shareholders: [] }
      : null;
  return {
    mint,
    curve: { creator: paidTo, complete: Boolean(shape.pool || shape.migrating), quoteMint: SOL },
    pool: shape.pool ? { coinCreator: paidTo } : null,
    sharing,
  };
}

const programs = (plan: Awaited<ReturnType<typeof planRoute>>) => (plan.status === "ready" ? plan.instructions.length : 0);

test("a token nobody has routed says who is paid and that routing is open", () => {
  const creator = key();
  const curve = factsOf(token(creator));
  assert.deepEqual({ phase: curve.phase, creator: curve.creator, sharing: curve.sharing, spent: curve.spent }, { phase: "curve", creator: creator.toBase58(), sharing: null, spent: false });
  assert.equal(factsOf(token(creator, { pool: true })).phase, "pool");
  assert.equal(factsOf(token(creator, { migrating: true })).phase, "migrating");
});

test("a fee split only counts while the token's fees are paid through it", () => {
  const [creator, bot, other] = [key(), key(), key()];
  const split = factsOf(token(creator, { split: { admin: creator, locked: true, holders: [[bot, 5000], [other, 5000]] } }));
  assert.deepEqual(split.sharing, { admin: creator.toBase58(), locked: true, shares: [{ address: bot.toBase58(), bps: 5000 }, { address: other.toBase58(), bps: 5000 }] });
  assert.equal(split.spent, false);

  // pump.fun handed the fees back to the creator: the old split decides nothing, but its one change is gone.
  const shell = factsOf(token(creator, { shell: true }));
  assert.equal(shell.sharing, null);
  assert.equal(shell.creator, creator.toBase58());
  assert.equal(shell.spent, true);
});

test("the creator gets one transaction that creates the split and locks it on the bot's wallet", async () => {
  const [creator, bot] = [key(), key()];
  const onCurve = await planRoute(token(creator), creator, bot);
  assert.equal(onCurve.status, "ready");
  if (onCurve.status !== "ready") return;
  // Pay out what is waiting, create the setup, set the split.
  assert.equal(onCurve.instructions.length, 3);
  assert.equal(onCurve.steps.length, 2);
  assert.match(onCurve.steps[1]!, new RegExp(`100% for ${bot.toBase58()}`));
  assert.match(onCurve.steps[1]!, /can never be changed again/);

  // A graduated token also has fees waiting in its pool.
  assert.equal(programs(await planRoute(token(creator, { pool: true }), creator, bot)), 4);
});

test("only the wallet with the right to change the fees is handed anything to sign", async () => {
  const [creator, stranger, bot] = [key(), key(), key()];
  const asStranger = await planRoute(token(creator), stranger, bot);
  assert.equal(asStranger.status, "blocked");
  assert.match(asStranger.status === "blocked" ? asStranger.reason : "", new RegExp(creator.toBase58()));

  // An open split is changed by its admin, in one step, without creating anything.
  const open = token(creator, { split: { admin: creator, locked: false, holders: [[creator, 10_000]] } });
  const asAdmin = await planRoute(open, creator, bot);
  assert.equal(asAdmin.status, "ready");
  assert.equal(programs(asAdmin), 2);
  assert.equal(asAdmin.status === "ready" ? asAdmin.steps.length : 0, 1);
  assert.equal((await planRoute(open, stranger, bot)).status, "blocked");
});

test("nothing is offered when the fees already arrive, or can never be moved", async () => {
  const [creator, bot, other] = [key(), key(), key()];

  // The bot's wallet created the token: it collects the fees itself.
  const own = await planRoute(token(bot), bot, bot);
  assert.deepEqual({ status: own.status, locked: own.status === "done" && own.locked }, { status: "done", locked: false });

  // Already routed, locked or not.
  const routed = (locked: boolean) => token(creator, { split: { admin: creator, locked, holders: [[bot, 10_000]] } });
  const locked = await planRoute(routed(true), creator, bot);
  assert.deepEqual({ status: locked.status, locked: locked.status === "done" && locked.locked }, { status: "done", locked: true });
  const loose = await planRoute(routed(false), creator, bot);
  assert.deepEqual({ status: loose.status, locked: loose.status === "done" && loose.locked }, { status: "done", locked: false });

  // Locked on another split: the one change is spent, even for the creator.
  const elsewhere = await planRoute(token(creator, { split: { admin: creator, locked: true, holders: [[bot, 5000], [other, 5000]] } }), creator, bot);
  assert.equal(elsewhere.status, "blocked");
  assert.match(elsewhere.status === "blocked" ? elsewhere.reason : "", /locked \(50% to .+, 50% to .+\)/);

  // Used, then handed back to the creator: a new split would be refused by pump.fun.
  const shell = await planRoute(token(creator, { shell: true }), creator, bot);
  assert.equal(shell.status, "blocked");
  assert.match(shell.status === "blocked" ? shell.reason : "", /already used its one change/);

  // Between the curve and the pool there is nothing stable to change.
  assert.equal((await planRoute(token(creator, { migrating: true }), creator, bot)).status, "blocked");
});

test("the receiving address has to be a wallet somebody can spend from", () => {
  const state = token(key());
  const account = (owner: PublicKey): AccountInfo<Buffer> => ({ owner, lamports: 1_000_000, data: Buffer.alloc(0), executable: false });
  const wallet = key();

  assert.equal(checkDestination(wallet, account(SystemProgram.programId), state), null);
  assert.match(checkDestination(wallet, null, state) ?? "", /never held any SOL/);
  assert.throws(() => checkDestination(state.mint, account(SystemProgram.programId), state), RouteError);
  // An address derived by a program has no key: fees sent there are stuck.
  assert.throws(() => checkDestination(feeSharingConfigPda(state.mint), null, state), /belongs to a program/);
  assert.throws(() => checkDestination(wallet, account(PUMP_PROGRAM_ID), state), /not a wallet/);
});

test("an address that is not a pump.fun token is turned away with a reason", () => {
  const mint = key();
  const account: AccountInfo<Buffer> = { owner: SystemProgram.programId, lamports: 1, data: Buffer.alloc(0), executable: false };
  assert.deepEqual(routeAccounts(mint).slice(0, 1).concat(routeAccounts(mint).slice(2)), [mint, canonicalPumpPoolPda(mint), feeSharingConfigPda(mint)]);
  assert.throws(() => readToken(mint, [null, null, null, null]), /No token with that address/);
  assert.throws(() => readToken(mint, [account, null, null, null]), /not launched on pump\.fun/);
});
