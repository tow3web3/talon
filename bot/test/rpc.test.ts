import assert from "node:assert/strict";
import { test } from "node:test";
import { REST_MS, backupUrls, fetchAcross, hostOf } from "../src/live/rpc";
import { readLiveSettings } from "../src/live/setup";

const MAIN = "https://main.example/?api-key=SECRET-KEY";
const BACKUP = "https://backup.example";
const OK = '{"jsonrpc":"2.0","id":1,"result":"ok"}';

type Reply = { status: number; body?: string } | Error;

/** Endpoints that answer as scripted, and a record of who was asked. */
function scripted(replies: Record<string, Reply>) {
  const asked: string[] = [];
  const logs: string[] = [];
  let t = 1_000_000;
  const fetcher = fetchAcross([MAIN, BACKUP], {
    now: () => t,
    log: (line) => logs.push(line),
    fetch: (async (input: unknown) => {
      const url = String(input);
      asked.push(hostOf(url));
      const reply = replies[url]!;
      if (reply instanceof Error) throw reply;
      return new Response(reply.body ?? OK, { status: reply.status });
    }) as typeof fetch,
  });
  return {
    asked,
    logs,
    replies,
    wait: (ms: number) => {
      t += ms;
    },
    call: () => fetcher(MAIN, { method: "POST", body: "{}" }),
  };
}

test("the main endpoint answers: the backup is never asked", async () => {
  const rpc = scripted({ [MAIN]: { status: 200 }, [BACKUP]: { status: 200 } });
  assert.equal((await rpc.call()).status, 200);
  assert.equal((await rpc.call()).status, 200);
  assert.deepEqual(rpc.asked, ["main.example", "main.example"]);
  assert.deepEqual(rpc.logs, []);
});

test("a spent plan on the main endpoint moves the bot to the backup, and the key stays out of the log", async () => {
  const rpc = scripted({ [MAIN]: { status: 429, body: "max usage reached" }, [BACKUP]: { status: 200 } });
  const response = await rpc.call();
  assert.equal(response.status, 200);
  assert.equal(await response.text(), OK);
  assert.deepEqual(rpc.asked, ["main.example", "backup.example"]);
  assert.equal(rpc.logs.length, 1);
  assert.match(rpc.logs[0]!, /main\.example is not answering \(HTTP 429\), using backup\.example/);
  assert.doesNotMatch(rpc.logs.join("\n"), /SECRET-KEY|api-key/);
});

test("an endpoint that refused rests for a minute, then gets the next request again", async () => {
  const rpc = scripted({ [MAIN]: { status: 429 }, [BACKUP]: { status: 200 } });
  await rpc.call();
  await rpc.call();
  await rpc.call();
  assert.deepEqual(rpc.asked, ["main.example", "backup.example", "backup.example", "backup.example"], "no request is wasted on a resting endpoint");

  rpc.replies[MAIN] = { status: 200 };
  rpc.wait(REST_MS - 1);
  await rpc.call();
  assert.equal(rpc.asked.at(-1), "backup.example", "still resting");
  rpc.wait(1);
  await rpc.call();
  assert.equal(rpc.asked.at(-1), "main.example");
  assert.match(rpc.logs.at(-1)!, /back on main\.example/);
  assert.equal(rpc.logs.length, 2, "one line when it moves, one when it comes back");
});

test("an endpoint that cannot be reached, a refused key and a server error all move to the backup", async () => {
  for (const reply of [new Error("fetch failed"), { status: 401 }, { status: 403 }, { status: 503 }] as Reply[]) {
    const rpc = scripted({ [MAIN]: reply, [BACKUP]: { status: 200 } });
    assert.equal((await rpc.call()).status, 200);
    assert.deepEqual(rpc.asked, ["main.example", "backup.example"]);
  }
});

test("an error reported by the network itself is an answer: the backup is not asked", async () => {
  const body = '{"jsonrpc":"2.0","id":1,"error":{"code":-32002,"message":"Transaction simulation failed"}}';
  const rpc = scripted({ [MAIN]: { status: 200, body }, [BACKUP]: { status: 200 } });
  assert.equal(await (await rpc.call()).text(), body);
  assert.deepEqual(rpc.asked, ["main.example"]);
});

test("when nobody answers the caller gets the last refusal, and every endpoint is tried again next time", async () => {
  const rpc = scripted({ [MAIN]: { status: 429 }, [BACKUP]: { status: 503 } });
  assert.equal((await rpc.call()).status, 503);
  assert.equal((await rpc.call()).status, 503);
  assert.deepEqual(rpc.asked, ["main.example", "backup.example", "main.example", "backup.example"]);

  const down = scripted({ [MAIN]: new Error("fetch failed"), [BACKUP]: new Error("socket hang up") });
  await assert.rejects(down.call(), /socket hang up/);
});

test("RPC_BACKUP_URL takes one address or several, and refuses anything else", () => {
  assert.deepEqual(backupUrls(undefined), []);
  assert.deepEqual(backupUrls(""), []);
  assert.deepEqual(backupUrls(" https://a.example , https://b.example/x?y=1 ,"), ["https://a.example", "https://b.example/x?y=1"]);
  assert.throws(() => backupUrls("not a url"), /RPC_BACKUP_URL/);
  assert.throws(() => backupUrls("ftp://a.example"), /RPC_BACKUP_URL/);

  const base = { TOKEN_MINT: "So11111111111111111111111111111111111111112", RPC_URL: MAIN, WALLET_ADDRESS: "So11111111111111111111111111111111111111112" };
  assert.deepEqual(readLiveSettings(base).rpcBackupUrls, []);
  assert.deepEqual(readLiveSettings({ ...base, RPC_BACKUP_URL: BACKUP }).rpcBackupUrls, [BACKUP]);
  assert.throws(() => readLiveSettings({ ...base, RPC_BACKUP_URL: "nope" }), /RPC_BACKUP_URL/);
});
