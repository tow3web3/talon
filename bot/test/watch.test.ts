import assert from "node:assert/strict";
import { test } from "node:test";
import { firstFound, type Seen, type WatchSource } from "../src/live/watch";

/**
 * A wallet's history played back one look at a time. `looks[0]` is what the history holds
 * when the watch begins, each later entry what has been added by that look. `answers`
 * says what each transaction gives: a value, null, or an error for the first few asks.
 */
function wallet(looks: Seen[][], answers: Record<string, string | null | { failsFor: number; then: string | null }>) {
  const history: Seen[] = [];
  const asked: string[] = [];
  const failures = new Map<string, number>();
  let look = 0;
  const source: WatchSource<string> = {
    async newer(after) {
      // Newest first, as a node lists them.
      history.unshift(...[...(looks[look++] ?? [])].reverse());
      const until = after === undefined ? -1 : history.findIndex((seen) => seen.signature === after);
      return until === -1 ? [...history] : history.slice(0, until);
    },
    async find(signature) {
      asked.push(signature);
      const answer = answers[signature] ?? null;
      if (answer === null || typeof answer === "string") return answer;
      const failed = failures.get(signature) ?? 0;
      if (failed < answer.failsFor) {
        failures.set(signature, failed + 1);
        throw new Error("the node does not have it yet");
      }
      return answer.then;
    },
    async sleep() {
      if (look > looks.length + 20) throw new Error("the watch never returned");
    },
  };
  return { source, asked };
}

const ok = (signature: string): Seen => ({ signature, failed: false });

test("watch: what the wallet did before the watch began is never acted on", async () => {
  const { source, asked } = wallet([[ok("old-token")], [], [ok("new-token")]], { "old-token": "OLD", "new-token": "NEW" });
  assert.equal(await firstFound(source), "NEW");
  assert.deepEqual(asked, ["new-token"]);
});

test("watch: a wallet with no history yet is watched from its first transaction", async () => {
  const { source, asked } = wallet([[], [ok("funding")], [ok("creation")]], { creation: "MINT" });
  assert.equal(await firstFound(source), "MINT");
  assert.deepEqual(asked, ["funding", "creation"]);
});

test("watch: transactions are taken oldest first and the first answer wins", async () => {
  const { source, asked } = wallet([[ok("before")], [ok("a-buy"), ok("first"), ok("second")]], { first: "FIRST", second: "SECOND" });
  assert.equal(await firstFound(source), "FIRST");
  assert.deepEqual(asked, ["a-buy", "first"]);
});

test("watch: a transaction that failed on chain is passed over without being read", async () => {
  const { source, asked } = wallet([[], [{ signature: "failed-creation", failed: true }], [ok("creation")]], { "failed-creation": "WRONG", creation: "MINT" });
  assert.equal(await firstFound(source), "MINT");
  assert.deepEqual(asked, ["creation"]);
});

test("watch: a transaction the node cannot describe yet is asked for again, not skipped", async () => {
  const { source, asked } = wallet([[], [ok("creation"), ok("later")]], { creation: { failsFor: 2, then: "MINT" }, later: "LATER" });
  assert.equal(await firstFound(source), "MINT");
  // Nothing after it was looked at while it was unanswered.
  assert.deepEqual(asked, ["creation", "creation", "creation"]);
});

test("watch: a transaction no node can ever describe is passed over after its tries", async () => {
  const { source, asked } = wallet([[], [ok("broken"), ok("creation")]], { broken: { failsFor: 99, then: null }, creation: "MINT" });
  assert.equal(await firstFound(source, { tries: 3 }), "MINT");
  assert.deepEqual(asked, ["broken", "broken", "broken", "creation"]);
});

test("watch: a look that fails is simply made again", async () => {
  const { source } = wallet([[], [ok("creation")]], { creation: "MINT" });
  const newer = source.newer.bind(source);
  let calls = 0;
  source.newer = async (after) => {
    if (++calls === 2) throw new Error("the endpoint did not answer");
    return newer(after);
  };
  assert.equal(await firstFound(source), "MINT");
});
