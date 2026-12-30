import { PublicKey, type Connection } from "@solana/web3.js";
import { RouteError, factsOf, planRoute, readToken, routeAccounts } from "./route";
import type { RpcCall } from "./rpc";

/**
 * Solana has more than one transaction format, and a node refuses to return one newer than
 * the caller says it can read. pump.fun's own app creates tokens in more than one of them.
 * Only the token balances are read here, laid out the same way in each, so none is turned away.
 */
const ANY_VERSION = 255;

/** One transaction of the watched wallet, as its history lists it. */
export interface Seen {
  signature: string;
  /** True when the transaction failed on chain: it changed nothing. */
  failed: boolean;
}

/** What the watch reads through. Kept this small so the loop can be tested without a chain. */
export interface WatchSource<T> {
  /** The wallet's transactions newer than `after`, newest first. All of the recent ones when `after` is undefined. */
  newer(after: string | undefined): Promise<Seen[]>;
  /** What that transaction gives to act on, or null. Throws while the node cannot tell yet. */
  find(signature: string): Promise<T | null>;
  sleep(ms: number): Promise<void>;
}

export interface WatchOptions {
  /** Time between two looks at the wallet's history. */
  everyMs?: number;
  /** How many looks a transaction gets when the node cannot describe it, before it is passed over. */
  tries?: number;
}

/**
 * Waits for the first transaction of a wallet, sent after the watch began, that `find`
 * answers for, and returns that answer. Transactions are taken oldest first and none is
 * skipped because a node was slow: one it cannot describe yet is asked for again at the
 * next look.
 */
export async function firstFound<T>(source: WatchSource<T>, { everyMs = 1000, tries = 5 }: WatchOptions = {}): Promise<T> {
  // Whatever the wallet did before now is history, not what is being waited for.
  let newest = (await source.newer(undefined))[0]?.signature;
  const unanswered = new Map<string, number>();
  for (;;) {
    await source.sleep(everyMs);
    let fresh: Seen[];
    try {
      fresh = await source.newer(newest);
    } catch {
      continue;
    }
    for (const { signature, failed } of [...fresh].reverse()) {
      if (!failed) {
        try {
          const found = await source.find(signature);
          if (found !== null) return found;
        } catch {
          const asked = (unanswered.get(signature) ?? 0) + 1;
          unanswered.set(signature, asked);
          // Stop here so the next look starts again from this transaction.
          if (asked < tries) break;
        }
      }
      newest = signature;
    }
  }
}

/**
 * The pump.fun token created by `creator` that a transaction touched, if `creator` can
 * still route its fees to `to`. A token the wallet only bought, or one already routed,
 * is not it. Throws while the node does not have the transaction.
 */
export async function createdIn(connection: Connection, call: RpcCall, signature: string, creator: PublicKey, to: PublicKey): Promise<PublicKey | null> {
  const transaction = (await call("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: ANY_VERSION }])) as { meta?: { postTokenBalances?: { mint?: unknown }[] | null } | null } | null;
  if (!transaction) throw new Error("The node does not have this transaction yet.");
  const mints = new Set((transaction.meta?.postTokenBalances ?? []).map((balance) => balance.mint).filter((mint): mint is string => typeof mint === "string"));
  for (const mint of mints) {
    try {
      const address = new PublicKey(mint);
      const state = readToken(address, await connection.getMultipleAccountsInfo(routeAccounts(address), "confirmed"));
      if (factsOf(state).creator === creator.toBase58() && (await planRoute(state, creator, to)).status === "ready") return address;
    } catch (error) {
      // Not a pump.fun token: the wallet may hold and trade anything else.
      if (!(error instanceof RouteError)) throw error;
    }
  }
  return null;
}

/** Waits for `creator` to create a pump.fun token and returns its address. */
export function nextCreation(connection: Connection, call: RpcCall, creator: PublicKey, to: PublicKey, options: WatchOptions = {}): Promise<PublicKey> {
  return firstFound<PublicKey>(
    {
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      newer: async (after) => (await connection.getSignaturesForAddress(creator, { limit: 25, ...(after ? { until: after } : {}) }, "confirmed")).map((entry) => ({ signature: entry.signature, failed: entry.err !== null })),
      find: (signature) => createdIn(connection, call, signature, creator, to),
    },
    options,
  );
}
