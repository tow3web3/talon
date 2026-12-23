// The part of "add your token" that runs in the visitor's browser: read a pump.fun token's
// fee routing, and hand its creator one transaction to sign in their own wallet. Built into
// web/route.js by `npm run build:route`. No key ever reaches this code: the wallet signs.
import { ComputeBudgetProgram, Connection, LAMPORTS_PER_SOL, PublicKey, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { RouteError, checkDestination, factsOf, planRoute, readToken, routeAccounts, type TokenFacts } from "./live/route";
import { PUMP_LOOKUP_TABLE, explain, fitTransaction } from "./live/transaction";

export type { TokenFacts };

const MAX_UNITS = 1_400_000;
const PRIORITY_MICROLAMPORTS = 100_000;
const CONFIRM_TIMEOUT_MS = 120_000;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/* ---------- reading the chain ---------- */

let endpoints: string[] = [];

/** The RPC endpoints to read from, tried in order. */
export function configure(options: { rpcUrls: string[] }): void {
  endpoints = options.rpcUrls.filter(Boolean);
}

/** Runs a read against the first endpoint that answers. */
async function read<T>(job: (connection: Connection) => Promise<T>): Promise<T> {
  let last: unknown = new Error("no RPC endpoint is configured");
  for (const url of endpoints) {
    try {
      return await job(new Connection(url, { commitment: "confirmed" }));
    } catch (error) {
      if (error instanceof RouteError) throw error;
      last = error;
    }
  }
  throw new RouteError(`Could not read the Solana network (${last instanceof Error ? last.message.slice(0, 120) : String(last)}). Try again in a moment.`);
}

function address(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value.trim());
  } catch {
    throw new RouteError(`${what} is not a valid Solana address.`);
  }
}

/** What the chain says about a token's creator fees. */
export async function inspect(mint: string): Promise<TokenFacts> {
  const key = address(mint, "The token address");
  return read(async (connection) => factsOf(readToken(key, await connection.getMultipleAccountsInfo(routeAccounts(key), "confirmed"))));
}

export interface Review {
  status: "ready" | "done" | "blocked";
  facts: TokenFacts;
  /** ready: what the transaction does, in order. */
  steps: string[];
  /** done or blocked: why there is nothing to sign. */
  message: string;
  /** done: whether the split can still change. */
  locked: boolean;
  /** A doubt about the receiving wallet, to show before anything is signed. */
  warning: string | null;
  /** ready: what the network says the transaction would cost the signer, in SOL. */
  costSol: number;
}

interface Built {
  review: Review;
  transaction: VersionedTransaction | null;
  lastValidBlockHeight: number;
}

async function build(mint: string, signer: string, to: string): Promise<Built> {
  const mintKey = address(mint, "The token address");
  const signerKey = address(signer, "The connected wallet");
  const toKey = address(to, "The receiving wallet");

  return read(async (connection) => {
    const infos = await connection.getMultipleAccountsInfo([...routeAccounts(mintKey), toKey, signerKey], "confirmed");
    const state = readToken(mintKey, infos);
    const facts = factsOf(state);
    const warning = checkDestination(toKey, infos[4] ?? null, state);
    const plan = await planRoute(state, signerKey, toKey);
    const review: Review = { status: plan.status, facts, steps: [], message: "", locked: false, warning, costSol: 0 };
    if (plan.status === "blocked") return { review: { ...review, message: plan.reason }, transaction: null, lastValidBlockHeight: 0 };
    if (plan.status === "done") return { review: { ...review, message: plan.note, locked: plan.locked }, transaction: null, lastValidBlockHeight: 0 };

    const held = infos[5]?.lamports ?? 0;
    if (held === 0) return { review: { ...review, status: "blocked", message: "The wallet that has to sign holds no SOL. It needs about 0.004 SOL to pay for this transaction." }, transaction: null, lastValidBlockHeight: 0 };

    const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
    const message = (units: number) =>
      new TransactionMessage({
        payerKey: signerKey,
        recentBlockhash: blockhash,
        instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS }), ...plan.instructions],
      });
    // It fits as it is unless the split being replaced lists many wallets.
    const table = fitTransaction(message(MAX_UNITS), null) ? null : (await connection.getAddressLookupTable(PUMP_LOOKUP_TABLE)).value;
    const draft = fitTransaction(message(MAX_UNITS), table);
    if (!draft) return { review: { ...review, status: "blocked", message: "This token's current split lists too many wallets to replace in one transaction." }, transaction: null, lastValidBlockHeight: 0 };

    // Ask the network what the transaction would do before the wallet is asked to sign it.
    const simulation = await connection.simulateTransaction(draft, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [signerKey.toBase58()] } });
    const { err, logs, unitsConsumed, accounts } = simulation.value;
    if (err) return { review: { ...review, status: "blocked", message: `The network would refuse this transaction: ${explain(err, logs)}` }, transaction: null, lastValidBlockHeight: 0 };

    const units = Math.min(MAX_UNITS, Math.ceil((unitsConsumed ?? 250_000) * 1.3) + 20_000);
    const transaction = fitTransaction(message(units), table)!;
    // The simulation paid for the largest budget; the real one pays for what it uses.
    const overpaid = ((MAX_UNITS - units) * PRIORITY_MICROLAMPORTS) / 1e6;
    const costSol = Math.max(0, held - (accounts?.[0]?.lamports ?? held) - overpaid) / LAMPORTS_PER_SOL;
    return { review: { ...review, steps: plan.steps, costSol }, transaction, lastValidBlockHeight };
  });
}

/** What routing would do, checked against the network. Nothing is signed. */
export async function review(input: { mint: string; signer: string; to: string }): Promise<Review> {
  return (await build(input.mint, input.signer, input.to)).review;
}

/* ---------- wallets ---------- */

interface StandardAccount {
  address: string;
  chains: readonly string[];
}
interface StandardWallet {
  name: string;
  icon: string;
  chains: readonly string[];
  accounts: readonly StandardAccount[];
  features: Record<string, unknown>;
}
interface LegacyProvider {
  publicKey?: { toString(): string } | null;
  connect(): Promise<unknown>;
  signAndSendTransaction(transaction: VersionedTransaction): Promise<{ signature: string } | string>;
}

interface Handle {
  id: string;
  name: string;
  icon: string;
  connect(): Promise<string>;
  /** Signs and sends. Returns the signature, base58. */
  send(transaction: VersionedTransaction): Promise<string>;
}

const MAINNET = "solana:mainnet";
const CONNECT = "standard:connect";
const SIGN_AND_SEND = "solana:signAndSendTransaction";
const standard: StandardWallet[] = [];
let listening = false;

/** Wallet Standard discovery: wallets announce themselves whichever of the page and the wallet loads first. */
function listen(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  const api = Object.freeze({
    register: (...wallets: StandardWallet[]) => {
      for (const wallet of wallets) if (!standard.includes(wallet)) standard.push(wallet);
      return () => {};
    },
  });
  window.addEventListener("wallet-standard:register-wallet", (event) => {
    const callback = (event as CustomEvent<(api: unknown) => void>).detail;
    if (typeof callback === "function") callback(api);
  });
  window.dispatchEvent(new CustomEvent("wallet-standard:app-ready", { detail: api }));
}

function fromStandard(wallet: StandardWallet): Handle {
  let account: StandardAccount | null = null;
  return {
    id: `standard:${wallet.name}`,
    name: wallet.name,
    icon: wallet.icon,
    async connect() {
      const feature = wallet.features[CONNECT] as { connect(): Promise<{ accounts: readonly StandardAccount[] }> };
      const { accounts } = await feature.connect();
      account = accounts.find((entry) => entry.chains.includes(MAINNET)) ?? accounts[0] ?? wallet.accounts[0] ?? null;
      if (!account) throw new RouteError("The wallet did not share an account.");
      return account.address;
    },
    async send(transaction) {
      if (!account) throw new RouteError("Connect the wallet first.");
      const feature = wallet.features[SIGN_AND_SEND] as { signAndSendTransaction(input: unknown): Promise<readonly { signature: Uint8Array }[]> };
      const [output] = await feature.signAndSendTransaction({ account, chain: MAINNET, transaction: transaction.serialize() });
      if (!output) throw new RouteError("The wallet returned no signature.");
      return bs58.encode(Buffer.from(output.signature));
    },
  };
}

function fromLegacy(name: string, provider: LegacyProvider): Handle {
  return {
    id: `injected:${name}`,
    name,
    icon: "",
    async connect() {
      const answer = (await provider.connect()) as { publicKey?: { toString(): string } } | undefined;
      const key = answer?.publicKey ?? provider.publicKey;
      if (!key) throw new RouteError("The wallet did not share an account.");
      return key.toString();
    },
    async send(transaction) {
      const answer = await provider.signAndSendTransaction(transaction);
      return typeof answer === "string" ? answer : answer.signature;
    },
  };
}

function handles(): Handle[] {
  listen();
  const list = standard.filter((wallet) => wallet.chains.includes(MAINNET) && CONNECT in wallet.features && SIGN_AND_SEND in wallet.features).map(fromStandard);
  // Older builds of the two most common wallets only inject themselves.
  const page = window as unknown as { phantom?: { solana?: LegacyProvider & { isPhantom?: boolean } }; solflare?: LegacyProvider & { isSolflare?: boolean } };
  const known = (name: string) => list.some((handle) => handle.name.toLowerCase() === name.toLowerCase());
  if (page.phantom?.solana?.isPhantom && !known("Phantom")) list.push(fromLegacy("Phantom", page.phantom.solana));
  if (page.solflare?.isSolflare && !known("Solflare")) list.push(fromLegacy("Solflare", page.solflare));
  return list;
}

let connected: { handle: Handle; address: string } | null = null;

/** The Solana wallets this browser has, by name. */
export function wallets(): { id: string; name: string; icon: string }[] {
  return handles().map(({ id, name, icon }) => ({ id, name, icon }));
}

/** Asks the wallet for its address. The wallet shows its own approval window. */
export async function connect(id: string): Promise<string> {
  const handle = handles().find((entry) => entry.id === id);
  if (!handle) throw new RouteError("That wallet is not available in this browser.");
  const walletAddress = address(await handle.connect(), "The wallet's address").toBase58();
  connected = { handle, address: walletAddress };
  return walletAddress;
}

/* ---------- signing ---------- */

export interface Outcome {
  signature: string;
  /** The token's routing as read back from the chain after the transaction. */
  facts: TokenFacts;
  /** True when 100% of the fees now go to the wallet asked for and the split is locked. */
  routed: boolean;
}

/**
 * Builds the transaction afresh, has the network check it, asks the connected wallet to sign
 * and send it, waits for it to confirm, and reads the result back. `onStage` is told where it is.
 */
export async function route(input: { mint: string; to: string }, onStage: (stage: "checking" | "signing" | "confirming") => void = () => {}): Promise<Outcome> {
  if (!connected) throw new RouteError("Connect the wallet first.");
  onStage("checking");
  const built = await build(input.mint, connected.address, input.to);
  if (!built.transaction) throw new RouteError(built.review.message);

  onStage("signing");
  let signature: string;
  try {
    signature = await connected.handle.send(built.transaction);
  } catch (error) {
    if (error instanceof RouteError) throw error;
    throw new RouteError(`The wallet did not sign: ${error instanceof Error ? error.message : "the request was closed"}. Nothing was sent.`);
  }

  onStage("confirming");
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  for (;;) {
    await sleep(1500);
    const status = await read(async (connection) => {
      const found = (await connection.getSignatureStatuses([signature])).value[0];
      if (found || (await connection.getBlockHeight("confirmed")) <= built.lastValidBlockHeight) return found;
      // Past its last valid block: one look through history before calling it dropped.
      return (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0] ?? "expired";
    }).catch(() => null);
    if (status === "expired") throw new RouteError(`The network did not include the transaction in time, so nothing changed (${signature}). You can try again.`);
    if (status?.err) throw new RouteError(`The transaction failed on the network, so nothing changed (${signature}).`);
    if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") break;
    if (Date.now() > deadline) throw new RouteError(`The transaction was sent but its result could not be read (${signature}). Look it up before trying again.`);
  }

  // It is confirmed. Reading the result back can only fail on the connection, so it gets a few tries.
  let facts: TokenFacts | null = null;
  for (let attempt = 0; attempt < 4 && !facts; attempt++) {
    await sleep(1500);
    facts = await inspect(input.mint).catch(() => null);
  }
  if (!facts) throw new RouteError(`The transaction is confirmed (${signature}), but its result could not be read back. Check the token again in step 1.`);
  const shares = facts.sharing?.shares ?? [];
  const routed = facts.sharing?.locked === true && shares.length === 1 && shares[0]!.address === address(input.to, "The receiving wallet").toBase58() && shares[0]!.bps === 10_000;
  return { signature, facts, routed };
}

/** True for a problem worth showing as it is. Anything else is a bug or a dropped connection. */
export function isRouteError(error: unknown): error is RouteError {
  return error instanceof RouteError;
}
