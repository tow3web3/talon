import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { UntradableError, type FeeRoute } from "../src/live/chain";
import { WalletBooks } from "../src/service/books";
import { Registry } from "../src/service/registry";
import { room, Service, type ServiceOptions } from "../src/service/service";
import { FEE, SOL, TokenChain, WALLET, World } from "./helpers/world";

const mintOf = (letter: string) => `${letter.repeat(40)}pump`;
const A = mintOf("A");
const B = mintOf("B");
const C = mintOf("C");
const D = mintOf("D");
const HOUR = 3_600_000;

interface Route {
  route: FeeRoute;
  shareBps: number;
  locked: boolean | null;
}

async function setup(overrides: Partial<ServiceOptions> = {}) {
  const world = new World();
  world.deposit(0, ["before-the-books"]);
  const dir = mkdtempSync(join(tmpdir(), "talon-service-"));
  const chains = new Map<string, TokenChain>();
  const routes = new Map<string, Partial<Route>>();
  /** Tokens the node fails to return, and tokens that cannot be traded at all. */
  const unreadable = new Set<string>();
  const untradable = new Map<string, string>();
  const logs: string[] = [];
  const clock = { now: Date.UTC(2027, 0, 1) };
  const chain = (mint: string) => {
    if (!chains.has(mint)) chains.set(mint, new TokenChain(world, mint));
    return chains.get(mint)!;
  };

  /** A new process on the same files, as after a restart. */
  const boot = async (more: Partial<ServiceOptions> = {}) => {
    const send = more.send ?? overrides.send ?? true;
    // As the bot does: a rehearsal keeps its own list of tokens, and no books.
    const registry = new Registry(join(dir, send ? "tokens.json" : "tokens.rehearsal.json"));
    const books = send ? await WalletBooks.open({ path: join(dir, "books.json"), wallet: WALLET, history: world, mustExist: registry.list().length > 0 }) : null;
    const service = new Service({
      wallet: WALLET,
      send,
      books,
      registry,
      stateDir: dir,
      home: null,
      maxTokens: 3,
      minShareBps: 10_000,
      pollMs: 5_000,
      gapMs: 5_000,
      maxOrderSol: 0.5,
      maxDailyBuySol: 5,
      minClaimSol: 0.02,
      brain: () => ({ brain: undefined, intervalSec: 300 }),
      open: async (mint) => {
        if (unreadable.has(mint)) throw new Error("the node did not answer (https://node.example/?api-key=secret)");
        if (untradable.has(mint)) throw new UntradableError(untradable.get(mint)!);
        const route: Route = { route: "shared", shareBps: 10_000, locked: true, ...routes.get(mint) };
        return { chain: chain(mint), accounts: [mint], ...route };
      },
      log: (line) => logs.push(line),
      now: () => clock.now,
      ...overrides,
      ...more,
    });
    await service.start();
    return { service, books, registry };
  };

  const first = await boot();
  /** Lets `ms` of time pass, running every turn that falls due. */
  const pass = async (service: Service, ms: number) => {
    const end = clock.now + ms;
    while (clock.now < end) {
      const wait = await service.turn();
      clock.now += Math.max(1, Math.min(wait, end - clock.now));
    }
  };
  const token = (service: Service, mint: string) => service.summary().tokens.find((entry) => entry.mint === mint)!;
  const errorOf = async (service: Service, mint: string) => {
    const result = await service.add(mint);
    return result.ok ? "" : result.error;
  };
  return { ...first, world, chain, routes, unreadable, untradable, logs, clock, boot, pass, token, errorOf, dir };
}

test("a token is only taken on when all its creator fees reach the wallet, for good", async () => {
  const { service, routes, errorOf } = await setup();
  assert.deepEqual(await service.add("not an address"), { ok: false, status: 400, error: "That is not a token address." });

  routes.set(A, { route: "none", shareBps: 0, locked: null });
  assert.match(await errorOf(service, A), /not routed to the bot's wallet/);

  routes.set(A, { shareBps: 5_000 });
  assert.match(await errorOf(service, A), /Only 50% of that token's creator fees/);

  routes.set(A, { route: "creator" });
  assert.match(await errorOf(service, A), /created by the bot's own wallet/);

  // Everything routed, but the split can still be pointed elsewhere tomorrow.
  routes.set(A, { locked: false });
  assert.match(await errorOf(service, A), /fee split can still be changed/);
  routes.set(A, { locked: null });
  assert.match(await errorOf(service, A), /fee split can still be changed/);
  assert.equal(service.summary().tokens.length, 0, "nothing was listed along the way");

  routes.set(A, {});
  assert.deepEqual(await service.add(A), { ok: true, mint: A, already: false });
  assert.deepEqual(await service.add(A), { ok: true, mint: A, already: true });
});

test("the creator is told why a token cannot be traded; what broke inside is kept for the operator", async () => {
  const { service, unreadable, untradable, logs } = await setup();
  untradable.set(A, "That address was not launched on pump.fun.");
  assert.deepEqual(await service.add(A), { ok: false, status: 422, error: "That address was not launched on pump.fun." });

  unreadable.add(B);
  const broken = await service.add(B);
  assert.deepEqual(broken, { ok: false, status: 503, error: "The bot could not read that token right now. Try again in a moment." });
  assert.match(logs.join("\n"), /could not be read to connect it: the node did not answer/, "the operator's log has the detail");
  assert.equal(service.summary().tokens.length, 0);
});

test("the service takes a set number of tokens, a few more for creators who routed at the same moment, and nobody is ever put out", async () => {
  const E = mintOf("E");
  const F = mintOf("F");
  const { boot, errorOf, clock } = await setup();
  const { service } = await boot({ home: A, maxTokens: 2 });
  assert.equal(service.summary().tokens[0]!.mint, A, "the home token is taken on at start");
  assert.equal(service.summary().max, 2, "the limit the site goes by");
  assert.equal(room(2), 4);
  assert.equal(room(20), 25);

  // The site stops offering the wallet at two. Creators who had already routed are still taken on, up to four.
  for (const mint of [B, C, D, E]) assert.equal((await service.add(mint)).ok, true, mint);
  assert.match(await errorOf(service, F), /full: it trades 2 tokens at most/);

  // However long a token sits there without a fee or a trade, its place is its own: its fees are locked on this wallet.
  clock.now += 30 * 24 * HOUR;
  assert.match(await errorOf(service, F), /full/);
  assert.deepEqual(
    service.summary().tokens.map((entry) => entry.mint),
    [A, B, C, D, E],
  );
});

test("the operator's own token has its place even when the service filled up before it existed", async () => {
  const other = await setup({ maxTokens: 1 });
  for (const mint of [B, C, D]) assert.equal((await other.service.add(mint)).ok, true);
  assert.equal((await other.service.add(mintOf("E"))).ok, false);
  await other.service.stop();
  const later = await other.boot({ home: A, maxTokens: 1 });
  assert.deepEqual(
    later.service.summary().tokens.map((entry) => entry.mint).sort(),
    [A, B, C, D].sort(),
  );
});

test("one wallet, two tokens: each one's fees end up on its own books and nowhere else", async () => {
  const { service, books, world, chain, pass, token } = await setup();
  await service.add(A);
  await service.add(B);
  chain(A).waiting = 0.5 * SOL;
  await pass(service, 20_000);

  assert.equal(token(service, A).treasurySol, (0.5 * SOL - FEE) / SOL);
  assert.equal(token(service, A).feesClaimedSol, (0.5 * SOL - FEE) / SOL);
  assert.equal(token(service, B).treasurySol, 0);
  assert.equal(token(service, B).feesClaimedSol, 0);
  assert.equal(books!.balance(A), 0.5 * SOL - FEE);
  assert.equal(books!.balance(B), 0);
  assert.equal(books!.house, 0.13 * SOL, "the SOL that was in the wallet before is nobody's to trade");
  assert.equal(books!.gap(world.lamports), 0);
});

test("fees someone else had paid out are credited to their token as fees", async () => {
  const { service, world, pass, token } = await setup();
  await service.add(A);
  await service.add(B);
  await pass(service, 20_000);
  world.payout(B, 0.04 * SOL, ["a-stranger"]);
  await pass(service, 70_000);

  assert.equal(token(service, B).treasurySol, 0.04);
  assert.equal(token(service, B).feesClaimedSol, 0.04);
  assert.equal(token(service, A).treasurySol, 0);
});

test("one token cannot be handed another's fees, or a stranger's SOL, by a transaction that names it", async () => {
  const { service, world, pass, token, books, logs } = await setup();
  await service.add(A);
  await service.add(B);
  await pass(service, 20_000);

  // Token B's fees paid out in a transaction that lists token A, and a transfer dressed up the same way.
  world.payout(B, 0.2 * SOL, [A]);
  world.deposit(1 * SOL, [A]);
  await pass(service, 70_000);

  assert.equal(token(service, A).treasurySol, 0);
  assert.equal(token(service, A).feesClaimedSol, 0);
  assert.equal(token(service, B).treasurySol, 0.2);
  assert.equal(books!.house, 0.13 * SOL + 1 * SOL);
  assert.match(logs.join("\n"), /1\.0000 SOL arrived outside any token's trading .* Booked to the house/);
});

test("fees paid out before a token connected are waiting for it when it does, and for no other", async () => {
  const { service, world, pass, token, logs } = await setup();
  await service.add(A);
  world.payout(C, 0.07 * SOL, ["a-stranger"]);
  await pass(service, 30_000);
  assert.equal(token(service, A).treasurySol, 0);
  assert.match(logs.join("\n"), /0\.0700 SOL of creator fees arrived for CCCC…pump, which is not connected/);

  await service.add(B);
  await pass(service, 20_000);
  assert.equal(token(service, B).treasurySol, 0, "a token that connects first does not get them");

  await service.add(C);
  await pass(service, 20_000);
  assert.equal(token(service, C).treasurySol, 0.07);
  assert.equal(token(service, C).feesClaimedSol, 0.07);
  assert.match(logs.join("\n"), /connected, with 0\.0700 SOL of fees already paid out to the wallet/);
});

test("the home token is read at every poll, the tokens that can trade take turns, and one with nothing to trade takes fewer", async () => {
  const { service, chain, pass } = await setup({ home: A, maxTokens: 4 });
  for (const mint of [B, C, D]) await service.add(mint);
  // B and C collect fees at their first reading and have SOL to trade from then on. D has none.
  chain(B).waiting = 0.5 * SOL;
  chain(C).waiting = 0.5 * SOL;
  await pass(service, 120_000);
  for (const mint of [A, B, C, D]) chain(mint).reads = 0;
  await pass(service, 120_000);

  const perMinute = (mint: string) => chain(mint).reads / 2;
  assert.ok(perMinute(A) >= 11 && perMinute(A) <= 13, `home token read ${perMinute(A)} times a minute`);
  for (const mint of [B, C]) assert.ok(perMinute(mint) >= 5 && perMinute(mint) <= 7, `a token that can trade read ${perMinute(mint)} times a minute`);
  assert.ok(perMinute(D) >= 0.5 && perMinute(D) <= 1.5, `a token with nothing to trade read ${perMinute(D)} times a minute`);
  assert.equal(service.runtime(), service.runtime(A), "with no token named, the home token answers");
  assert.equal(service.runtime(D) !== service.runtime(A), true);
  assert.equal(service.runtime(mintOf("Z")), undefined);
});

test("a token with nothing to trade is read at once when fees reach it, and at the trading pace from then on", async () => {
  const { service, world, chain, pass, token } = await setup({ maxTokens: 8 });
  for (const mint of [A, B, C, D]) await service.add(mint);
  await pass(service, 240_000);

  // Four idle tokens share one reading every twenty seconds. A stranger has D's fees paid out.
  world.payout(D, 0.3 * SOL, ["a-stranger"]);
  await pass(service, 30_000);
  assert.equal(token(service, D).treasurySol, 0.3, "found at the next reading of any token");
  chain(D).reads = 0;
  await pass(service, 60_000);
  assert.ok(chain(D).reads >= 11, `read ${chain(D).reads} times in the minute after: it is the only one that can trade`);
});

test("the service keeps its cut of a connected token's fees, at the rate the token was taken on at", async () => {
  const { service, books, world, chain, pass, token, boot } = await setup({ cutBps: 200 });
  await service.add(A);
  chain(A).waiting = 0.5 * SOL;
  await pass(service, 20_000);

  const arrived = 0.5 * SOL - FEE;
  const cut = Math.floor((arrived * 200) / 10_000);
  assert.equal(service.summary().cut, 2, "what a token connected now would pay, in percent");
  assert.equal(token(service, A).cutPct, 2);
  assert.equal(Math.round(token(service, A).cutSol * SOL), cut);
  assert.equal(Math.round(token(service, A).treasurySol * SOL), arrived - cut, "the token trades what it keeps");
  assert.equal(Math.round(token(service, A).feesClaimedSol * SOL), arrived - cut);
  assert.equal(books!.balance(A), arrived - cut);
  assert.equal(books!.house, 0.13 * SOL + cut, "the cut is the house's, never another token's");
  assert.equal(books!.gap(world.lamports), 0);

  // A payout someone else triggers pays the same cut.
  world.payout(A, 0.1 * SOL, ["a-stranger"]);
  await pass(service, 20_000);
  assert.equal(books!.balance(A), arrived - cut + 0.098 * SOL);
  assert.equal(books!.house, 0.13 * SOL + cut + 0.002 * SOL);
  await service.stop();

  // The operator raises the rate. A keeps the rate it was taken on at; a token connected now pays the new one.
  const later = await boot({ cutBps: 500 });
  assert.equal(later.service.summary().cut, 5);
  await later.service.add(B);
  assert.equal(token(later.service, A).cutPct, 2);
  assert.equal(token(later.service, B).cutPct, 5);
  world.payout(A, 0.1 * SOL, ["a-stranger"]);
  world.payout(B, 0.1 * SOL, ["a-stranger"]);
  await pass(later.service, 70_000);
  assert.equal(later.books!.balance(A), arrived - cut + 0.098 * SOL + 0.098 * SOL);
  assert.equal(later.books!.balance(B), 0.095 * SOL);
  assert.equal(later.books!.gap(world.lamports), 0);
});

test("the operator's own token pays no cut, and fees that waited for a token pay the cut when it connects", async () => {
  const { service, books, world, chain, pass, token } = await setup({ cutBps: 200, home: A });
  chain(A).waiting = 0.5 * SOL;
  world.payout(C, 0.07 * SOL, ["a-stranger"]);
  await pass(service, 20_000);
  assert.equal(token(service, A).cutPct, 0);
  assert.equal(books!.balance(A), 0.5 * SOL - FEE, "all of the home token's fees are its own");

  await service.add(C);
  await pass(service, 20_000);
  assert.equal(books!.balance(C), 0.0686 * SOL);
  assert.equal(token(service, C).treasurySol, 0.0686);
  assert.equal(token(service, C).cutSol, 0.0014);
  assert.equal(books!.house, 0.13 * SOL + 0.0014 * SOL);
  assert.equal(books!.gap(world.lamports), 0);
});

test("with no token of the operator's own, no board answers unless a token is named", async () => {
  const { service, pass } = await setup();
  await service.add(A);
  await pass(service, 10_000);
  assert.ok(service.runtime(A), "the token's own board answers by its address");
  assert.equal(service.runtime(), undefined, "a lone connected token does not stand in for the operator's");
  assert.equal(service.runtime(null), undefined);
});

test("a restart serves the same tokens with the same books", async () => {
  const { service, chain, pass, boot, token } = await setup();
  await service.add(A);
  await service.add(B);
  chain(A).waiting = 0.5 * SOL;
  await pass(service, 20_000);
  await service.stop();

  const again = await boot();
  assert.deepEqual(
    again.service.summary().tokens.map((entry) => entry.mint),
    [A, B],
  );
  await pass(again.service, 20_000);
  assert.equal(token(again.service, A).treasurySol, (0.5 * SOL - FEE) / SOL);
  assert.equal(token(again.service, A).feesClaimedSol, (0.5 * SOL - FEE) / SOL, "what it collected before the restart is remembered, and not counted again");
  assert.equal(again.books!.balance(A), 0.5 * SOL - FEE);
});

test("a stop waits for the order in flight, so what is saved matches what the wallet did", async () => {
  const { service, chain, boot, token, clock } = await setup();
  await service.add(A);
  chain(A).waiting = 0.5 * SOL;
  let release = () => {};
  chain(A).hold = new Promise((done) => (release = done));

  const turn = service.turn();
  await new Promise((done) => setTimeout(done, 20));
  assert.deepEqual(chain(A).calls.at(-1), "claim:send", "a fee collection has been sent and is not confirmed yet");
  let stopped = false;
  const stop = service.stop().then(() => (stopped = true));
  await new Promise((done) => setTimeout(done, 20));
  assert.equal(stopped, false, "the fee collection is still on its way: the stop waits");
  // A token asking to connect meanwhile waits its turn, and is told to come back.
  const late = service.add(B);

  release();
  await turn;
  await stop;
  assert.equal(stopped, true);
  assert.deepEqual(await late, { ok: false, status: 503, error: "The bot is restarting. Try again in a moment." });
  chain(A).hold = null;
  chain(A).reads = 0;
  clock.now += 60_000;
  await service.turn();
  assert.equal(chain(A).reads, 0, "and no turn is taken after it");

  const again = await boot();
  assert.equal(token(again.service, A).feesClaimedSol, (0.5 * SOL - FEE) / SOL, "the collection that was in flight is in the saved state");
  assert.equal(again.books!.balance(A), 0.5 * SOL - FEE);
});

test("a token that cannot be read does not hold the others up, and comes back when it can", async () => {
  const { service, unreadable, boot, pass, token, chain } = await setup();
  await service.add(A);
  await service.add(B);
  await service.stop();

  unreadable.add(B);
  const again = await boot();
  assert.equal(token(again.service, B).status, null);
  assert.equal(token(again.service, B).problem, "cannot be read right now", "the public list does not repeat what broke inside");
  chain(A).reads = 0;
  await pass(again.service, 20_000);
  assert.ok(chain(A).reads > 0, "the readable token is traded meanwhile");

  unreadable.clear();
  await pass(again.service, 6 * 60_000);
  assert.equal(token(again.service, B).problem, null);
  assert.equal(token(again.service, B).status, "PERCHED");
});

test("at every start a listed token is held to the rule again, and one that no longer meets it is not traded", async () => {
  const { service, routes, boot, pass, token, chain, world } = await setup();
  await service.add(A);
  await service.add(B);
  await service.stop();

  // The list on disk says B is connected; the chain says its fees no longer reach the wallet.
  routes.set(B, { route: "none", shareBps: 0, locked: null });
  const again = await boot();
  assert.equal(token(again.service, B).status, null);
  assert.match(token(again.service, B).problem!, /not routed to the bot's wallet/);
  chain(B).reads = 0;
  chain(B).waiting = 0.5 * SOL;
  await pass(again.service, 60_000);
  assert.equal(chain(B).reads, 0, "it is not read, let alone traded");
  assert.deepEqual(chain(B).calls, []);
  assert.equal(world.lamports, 0.13 * SOL);
  assert.equal(token(again.service, A).status, "PERCHED", "the others carry on");
});

test("a rehearsal trades pretend money, and only a rehearsal may follow a token whose fees go elsewhere", async () => {
  const { boot, routes, pass, token, world } = await setup();
  routes.set(C, { route: "none", shareBps: 0, locked: null });

  const rehearsal = await boot({ send: false, allowUnrouted: true, rehearsalSeedSol: 2 });
  assert.equal((await rehearsal.service.add(C)).ok, true);
  await pass(rehearsal.service, 10_000);
  assert.equal(token(rehearsal.service, C).mode, "paper");
  assert.equal(token(rehearsal.service, C).treasurySol, 2);
  assert.equal(world.lamports, 0.13 * SOL, "the wallet is untouched");
  await rehearsal.service.stop();

  const strict = await boot({ send: false, allowUnrouted: false });
  assert.match(token(strict.service, C).problem!, /not routed/, "without the allowance, the same rehearsal list is held to the rule");
  assert.equal((await strict.service.add(D)).ok, true, "a routed token is fine");
  routes.set(mintOf("E"), { route: "none", shareBps: 0, locked: null });
  assert.equal((await strict.service.add(mintOf("E"))).ok, false);
});

test("sending never follows a token whose fees go elsewhere, whatever the settings or a rehearsal's list say", async () => {
  const { boot, routes } = await setup();
  routes.set(C, { route: "none", shareBps: 0, locked: null });
  const rehearsal = await boot({ send: false, allowUnrouted: true });
  assert.equal((await rehearsal.service.add(C)).ok, true);
  await rehearsal.service.stop();

  const live = await boot({ send: true, allowUnrouted: true });
  assert.equal(live.service.summary().tokens.length, 0, "the token followed for practice is not on the live list");
  assert.equal((await live.service.add(C)).ok, false);
  assert.throws(() => new Service({ ...({} as ServiceOptions), send: true, books: null }), /needs the books/);
});

test("a connected token cannot show the operator's own name or ticker", async () => {
  const names = new Map<string, { name?: string; ticker?: string }>([
    [A, { name: "talon", ticker: "$talon" }],
    [B, { name: "Talon ", ticker: "TALON" }],
    [C, { name: "Kestrel", ticker: "$KES" }],
    [D, { name: "Official Hawk", ticker: "$hawk" }],
  ]);
  const { boot, token } = await setup();
  const { service } = await boot({ home: A, maxTokens: 4, reservedNames: ["hawk"], describe: async (mint) => names.get(mint) ?? null });
  for (const mint of [B, C, D]) await service.add(mint);
  await new Promise((done) => setTimeout(done, 10));

  assert.deepEqual([token(service, A).name, token(service, A).ticker], ["talon", "$talon"]);
  assert.deepEqual([token(service, B).name, token(service, B).ticker], [null, null], "the same name in another case is not shown");
  assert.deepEqual([token(service, C).name, token(service, C).ticker], ["Kestrel", "$KES"]);
  assert.deepEqual([token(service, D).name, token(service, D).ticker], [null, null], "nor a ticker the operator set aside");
});

test("a name that could not be had when a token connected is asked for again, the operator's own included", async () => {
  const listed = new Map<string, { name?: string; ticker?: string }>();
  const { boot, token, pass, clock } = await setup();
  const { service } = await boot({ home: A, maxTokens: 4, describe: async (mint) => listed.get(mint) ?? null });
  await service.add(B);
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(token(service, A).name, null, "nobody lists the home token yet");

  // Both get listed later, the other token under the home token's name.
  listed.set(A, { name: "talon", ticker: "$talon" });
  listed.set(B, { name: "talon", ticker: "$TALON" });
  await pass(service, 30_000);
  await new Promise((done) => setTimeout(done, 10));
  assert.equal(token(service, A).name, null, "not asked again within the hour");

  clock.now += HOUR;
  await pass(service, 30_000);
  await new Promise((done) => setTimeout(done, 10));
  assert.deepEqual([token(service, A).name, token(service, A).ticker], ["talon", "$talon"]);
  assert.deepEqual([token(service, B).name, token(service, B).ticker], [null, null], "and the look-alike is shown by its address only");
});
