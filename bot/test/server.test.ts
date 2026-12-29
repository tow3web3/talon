import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { connect, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { TalonEngine } from "../src/core/engine";
import { Runtime } from "../src/core/runtime";
import { startServer, type Hub, type ServerOptions } from "../src/server";
import { SimMarket } from "../src/sim/market";

const A = `${"A".repeat(40)}pump`;
const B = `${"B".repeat(40)}pump`;
const open: Server[] = [];

after(() => {
  for (const server of open) {
    server.closeAllConnections();
    server.close();
  }
});

async function runtimeAt(seed: number, steps = 3): Promise<Runtime> {
  const runtime = new Runtime({ mode: "sim", venue: new SimMarket({ seed }), engine: new TalonEngine() });
  for (let i = 0; i < steps; i++) await runtime.step();
  return runtime;
}

/** A server on a port the system picks, so two test runs never fight over one. */
async function serve(options: Omit<ServerOptions, "port">): Promise<string> {
  const server = startServer({ ...options, port: 0 });
  open.push(server);
  if (!server.listening) await new Promise((done) => server.once("listening", done));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function hubWith(overrides: Partial<Hub> = {}) {
  const runtimes = new Map([
    [A, await runtimeAt(1)],
    [B, await runtimeAt(2)],
  ]);
  const added: string[] = [];
  const hub: Hub = {
    runtime: (mint) => runtimes.get(mint ?? A),
    summary: () => ({ wallet: "BotWa11et", mode: "paper", max: 20, tokens: [...runtimes.keys()].map((mint) => ({ mint })) }),
    add: async (mint) => {
      added.push(mint);
      return { ok: true };
    },
    ...overrides,
  };
  return { hub, runtimes, added };
}

const post = (base: string, body: string, headers: Record<string, string> = {}) => fetch(`${base}/api/tokens`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body });

test("one token: the state is served as before, and nothing can be connected", async () => {
  const runtime = await runtimeAt(1);
  const base = await serve({ runtime });

  const state = await fetch(`${base}/api/state`);
  assert.equal(state.status, 200);
  assert.equal(state.headers.get("access-control-allow-origin"), "*");
  assert.deepEqual(await state.json(), JSON.parse(JSON.stringify(runtime.snapshot())));

  assert.equal((await fetch(`${base}/api/state?mint=${B}`)).status, 200, "a token named to a one-token bot gets that token");
  assert.equal((await fetch(`${base}/api/tokens`)).status, 404);
  assert.equal((await post(base, JSON.stringify({ mint: A }))).status, 405);
  assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true });
});

test("several tokens: each one's state is served under its address", async () => {
  const { hub, runtimes } = await hubWith();
  const base = await serve({ hub });

  const first = (await (await fetch(`${base}/api/state?mint=${A}`)).json()) as { price: number };
  const second = (await (await fetch(`${base}/api/state?mint=${B}`)).json()) as { price: number };
  assert.equal(first.price, runtimes.get(A)!.snapshot().price);
  assert.equal(second.price, runtimes.get(B)!.snapshot().price);
  assert.notEqual(first.price, second.price);

  const home = (await (await fetch(`${base}/api/state`)).json()) as { price: number };
  assert.equal(home.price, first.price, "no token named: the default one");

  const unknown = await fetch(`${base}/api/state?mint=${"C".repeat(44)}`);
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: "The bot does not trade that token." });
  assert.equal((await fetch(`${base}/api/stream?mint=${"C".repeat(44)}`)).status, 404);
});

test("several tokens: the list is served", async () => {
  const { hub } = await hubWith();
  const base = await serve({ hub });
  const list = await fetch(`${base}/api/tokens`);
  assert.equal(list.status, 200);
  assert.equal(list.headers.get("cache-control"), "no-store");
  assert.deepEqual(await list.json(), { wallet: "BotWa11et", mode: "paper", max: 20, tokens: [{ mint: A }, { mint: B }] });
});

test("connecting a token hands its address to the bot and passes the answer on", async () => {
  const { hub, added } = await hubWith();
  const base = await serve({ hub });
  const accepted = await post(base, JSON.stringify({ mint: `  ${A}\n` }));
  assert.equal(accepted.status, 200);
  assert.deepEqual(await accepted.json(), { ok: true });
  assert.deepEqual(added, [A], "the address is trimmed");

  const refusing = await hubWith({ add: async () => ({ ok: false, status: 422, error: "That token's creator fees are not routed to the bot's wallet. Route them first, then connect it." }) });
  const refused = await post(await serve({ hub: refusing.hub }), JSON.stringify({ mint: A }));
  assert.equal(refused.status, 422);
  assert.match(((await refused.json()) as { error: string }).error, /not routed to the bot's wallet/);

  const failing = await hubWith({
    add: async () => {
      throw new Error("ECONNRESET at 10.0.0.7:8899");
    },
  });
  const failed = await post(await serve({ hub: failing.hub }), JSON.stringify({ mint: A }));
  assert.equal(failed.status, 500);
  assert.doesNotMatch(await failed.text(), /ECONNRESET|10\.0\.0\.7/, "what broke inside stays inside");
});

test("a request that is not a token address in JSON, or is too large, is turned away before the bot sees it", async () => {
  const { hub, added } = await hubWith();
  const base = await serve({ hub });
  for (const body of ["", "not json", "[]", JSON.stringify({ mint: 7 }), JSON.stringify({ token: A }), JSON.stringify({ mint: "hello" }), JSON.stringify({ mint: `${A}0OIl` })]) {
    const answer = await post(base, body);
    assert.equal(answer.status, 400, body);
    assert.match(((await answer.json()) as { error: string }).error, /Send \{"mint"/);
  }
  const large = await post(base, JSON.stringify({ mint: A, padding: "x".repeat(3_000) }));
  assert.equal(large.status, 413);
  assert.deepEqual(added, []);
});

test("connecting is rate limited per caller and in all, by the address the proxy reports", async () => {
  const clock = { now: Date.UTC(2027, 0, 1) };
  const { hub, added } = await hubWith();
  const base = await serve({ hub, addLimits: { perCaller: 2, total: 5 }, now: () => clock.now });
  const from = (address: string) => post(base, JSON.stringify({ mint: A }), { "x-forwarded-for": address });

  assert.equal((await from("203.0.113.5")).status, 200);
  assert.equal((await from("203.0.113.5")).status, 200);
  const third = await from("203.0.113.5");
  assert.equal(third.status, 429);
  assert.match(((await third.json()) as { error: string }).error, /Too many requests/);

  // An address the caller writes in front of the proxy's does not make it someone else.
  assert.equal((await from("198.51.100.1, 203.0.113.5")).status, 429);
  assert.equal((await from("203.0.113.6")).status, 200, "another caller is not held back");
  assert.equal((await from("203.0.113.7")).status, 200);
  assert.equal((await from("203.0.113.8")).status, 200);
  assert.equal((await from("203.0.113.9")).status, 429, "five in all for the hour");
  assert.equal(added.length, 5, "a refused request never reaches the bot");

  clock.now += 3_600_001;
  assert.equal((await from("203.0.113.5")).status, 200, "an hour later it is open again");
});

test("requests that are not a token address use up nobody's turn", async () => {
  const { hub, added } = await hubWith();
  const base = await serve({ hub, addLimits: { perCaller: 2, total: 3 } });
  const from = (address: string, body: string) => post(base, body, { "x-forwarded-for": address });

  // Someone floods the endpoint with junk: neither their own turns nor everyone's are spent.
  for (let n = 0; n < 20; n++) assert.equal((await from("203.0.113.5", JSON.stringify({ mint: `junk-${n}` }))).status, 400);
  assert.equal((await from("203.0.113.5", JSON.stringify({ mint: A }))).status, 200);
  assert.equal((await from("203.0.113.6", JSON.stringify({ mint: B }))).status, 200, "and a creator who comes after is served");
  assert.deepEqual(added, [A, B]);
});

test("the operator, asking from the machine itself, is never rate limited", async () => {
  const { hub, added } = await hubWith();
  const base = await serve({ hub, addLimits: { perCaller: 1, total: 1 } });
  // The limit for everyone is used up by a caller that came through the proxy.
  assert.equal((await post(base, JSON.stringify({ mint: A }), { "x-forwarded-for": "203.0.113.5" })).status, 200);
  assert.equal((await post(base, JSON.stringify({ mint: A }), { "x-forwarded-for": "203.0.113.6" })).status, 429);
  // Straight to the bot, no proxy in between.
  for (let n = 0; n < 3; n++) assert.equal((await post(base, JSON.stringify({ mint: B }))).status, 200);
  assert.equal(added.length, 4);
});

test("the live stream follows the token it was opened for, and no other", async () => {
  const { hub, runtimes } = await hubWith();
  const base = await serve({ hub });
  const response = await fetch(`${base}/api/stream?mint=${B}`);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const until = async (pattern: RegExp) => {
    while (!pattern.test(text)) {
      const { value, done } = await reader.read();
      if (done) throw new Error(`the stream ended before ${pattern}`);
      text += decoder.decode(value, { stream: true });
    }
  };

  await until(/event: snapshot\ndata: .*\n\n/);
  const snapshot = JSON.parse(/event: snapshot\ndata: (.*)\n/.exec(text)![1]!) as { price: number };
  assert.equal(snapshot.price, runtimes.get(B)!.snapshot().price);

  text = "";
  await runtimes.get(A)!.step();
  runtimes.get(B)!.creditFees(0.25);
  await until(/event: fees\n/);
  assert.match(text, /event: fees\ndata: \{"type":"fees".*"sol":0\.25\}/);
  assert.doesNotMatch(text, /event: tick/, "the other token's readings are not sent here");
  await reader.cancel();
});

test("the browser's preflight is answered, and anything but reading or connecting is refused", async () => {
  const { hub } = await hubWith();
  const base = await serve({ hub });
  const preflight = await fetch(`${base}/api/tokens`, { method: "OPTIONS" });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-methods"), "GET, POST");
  assert.equal(preflight.headers.get("access-control-allow-headers"), "content-type");

  const removal = await fetch(`${base}/api/tokens`, { method: "DELETE" });
  assert.equal(removal.status, 405);
  assert.equal(removal.headers.get("allow"), "GET, HEAD, POST");
  assert.equal((await fetch(`${base}/api/state`, { method: "POST", body: "{}" })).status, 405);
});

test("a malformed address is refused, and the bot keeps answering", async () => {
  const { hub } = await hubWith();
  const base = await serve({ hub, webDir: mkdtempSync(join(tmpdir(), "talon-web-")) });
  const { port } = new URL(base);
  /** Sends a request line as written: fetch would tidy these up before sending. */
  const raw = (path: string) =>
    new Promise<string>((done, fail) => {
      const socket = connect(Number(port), "127.0.0.1", () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
      let text = "";
      socket.on("data", (chunk) => (text += chunk));
      socket.on("end", () => done(text));
      socket.on("error", fail);
    });

  for (const path of ["/%ff", "/%E0%A4%A", "//", "/api/state?mint=%ff", "http://[bad"]) {
    const answer = await raw(path);
    assert.match(answer, /^HTTP\/1\.1 (400|404) /, `${path} got: ${answer.slice(0, 40)}`);
  }
  assert.equal((await fetch(`${base}/api/health`)).status, 200, "still running");
});

test("each caller gets a few live connections, the operator as many as it likes", async () => {
  const { hub } = await hubWith();
  const base = await serve({ hub });
  const opened: Response[] = [];
  const stream = async (address?: string) => {
    const response = await fetch(`${base}/api/stream?mint=${A}`, address ? { headers: { "x-forwarded-for": address } } : {});
    opened.push(response);
    return response.status;
  };
  for (let n = 0; n < 20; n++) assert.equal(await stream("203.0.113.5"), 200);
  assert.equal(await stream("203.0.113.5"), 503, "the twenty-first from one address");
  assert.equal(await stream("203.0.113.6"), 200, "another caller is not held back");
  for (let n = 0; n < 25; n++) assert.equal(await stream(), 200);

  // A connection that closes gives its place back.
  await opened[0]!.body!.cancel();
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(await stream("203.0.113.5"), 200);
  for (const response of opened) await response.body?.cancel().catch(() => {});
});

test("site files are served from their folder and nothing outside it", async () => {
  const root = mkdtempSync(join(tmpdir(), "talon-web-"));
  const webDir = join(root, "site");
  writeFileSync(join(root, "secret.txt"), "outside");
  mkdirSync(webDir);
  writeFileSync(join(webDir, "index.html"), "<h1>talon</h1>");
  writeFileSync(join(webDir, ".env.local"), "TOKEN=not-for-anyone");
  mkdirSync(join(webDir, ".vercel"));
  writeFileSync(join(webDir, ".vercel", "project.json"), "{}");
  const base = await serve({ runtime: await runtimeAt(1), webDir });

  const home = await fetch(`${base}/`);
  assert.equal(home.status, 200);
  assert.equal(home.headers.get("content-type"), "text/html; charset=utf-8");
  assert.equal(await home.text(), "<h1>talon</h1>");

  assert.equal((await fetch(`${base}/missing.html`)).status, 404);
  for (const hidden of ["/.env.local", "/.vercel/project.json", "/%2eenv.local"]) {
    const answer = await fetch(`${base}${hidden}`);
    assert.equal(answer.status, 404, `${hidden}: settings files are never served`);
    assert.doesNotMatch(await answer.text(), /not-for-anyone/);
  }
  for (const escape of ["/..%2Fsecret.txt", "/%2e%2e/secret.txt", "/..%5Csecret.txt"]) {
    const answer = await fetch(`${base}${escape}`);
    assert.equal(answer.status, 404, escape);
    assert.notEqual(await answer.text(), "outside");
  }
});
