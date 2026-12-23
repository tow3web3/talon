import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, resolve } from "node:path";
import { PUMP_SDK, bondingCurvePda, getBuyTokenAmountFromSolAmount, type FeeConfig, type Global } from "@pump-fun/pump-sdk";
import { AccountLayout, NATIVE_MINT, TOKEN_2022_PROGRAM_ID, getAssociatedTokenAddressSync } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Connection,
  type Keypair,
  type TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import type { Execution } from "../core/types";
import { explain, sendAndConfirm } from "./pump";
import { checkSuffix } from "./vanity";

/** Everything that defines the token, as written in `launch.json`. */
export interface LaunchPlan {
  name: string;
  symbol: string;
  description: string;
  /** Full path of the token's picture. Empty when `metadataUri` is given. */
  image: string;
  website: string;
  twitter: string;
  telegram: string;
  /** A ready-made address for the token's description file. When set, nothing is uploaded. */
  metadataUri: string;
  /** SOL spent on a first buy in the same transaction as the creation. 0 for none. */
  firstBuySol: number;
  /** What the token's address should end with. Empty for any address. */
  addressEnding: string;
}

const IMAGE_TYPES: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" };
const MAX_IMAGE_BYTES = 5_000_000;
/** pump.fun tokens have six decimals. */
const TOKEN_SCALE = 1e6;
/** The SDK lets a first buy cost up to 1% more than quoted, so the order is shrunk to keep the total inside the budget. */
const FIRST_BUY_ALLOWANCE_PCT = 1;
/** What pump.fun's own app allows for the work of a creation and of a buy. */
const CREATE_UNITS = 270_000;
const BUY_UNITS = 120_000;
const MAX_UNITS = 1_400_000;
/** pump.fun's address lookup table. It keeps a creation with a first buy inside the transaction size limit. */
const PUMP_LOOKUP_TABLE = new PublicKey("7mFD2mUtRS65XstiSAvCJuYmdesZoQwCwRJhq1p3eRMe");
const PINATA_UPLOAD = "https://uploads.pinata.cloud/v3/files";

function text(source: Record<string, unknown>, key: string, required = false): string {
  const value = source[key];
  if (value === undefined || value === null || value === "") {
    if (required) throw new Error(`launch settings: "${key}" is missing.`);
    return "";
  }
  if (typeof value !== "string") throw new Error(`launch settings: "${key}" must be text.`);
  return value.trim();
}

function link(source: Record<string, unknown>, key: string): string {
  const value = text(source, key);
  if (value && !/^https:\/\/\S+$/.test(value)) throw new Error(`launch settings: "${key}" must be a full https:// address (got "${value}").`);
  return value;
}

/** Reads and checks the launch settings. `baseDir` is the folder the image path is relative to. */
export function readLaunchPlan(raw: unknown, baseDir: string): LaunchPlan {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("launch settings: expected a JSON object.");
  const source = raw as Record<string, unknown>;

  const name = text(source, "name", true);
  if (name.length > 32) throw new Error(`launch settings: "name" is ${name.length} characters long. The limit is 32.`);
  const symbol = text(source, "symbol", true);
  if (!/^[A-Za-z0-9]{1,10}$/.test(symbol)) throw new Error(`launch settings: "symbol" must be 1 to 10 letters or digits, without "$" or spaces (got "${symbol}").`);
  const description = text(source, "description", true);

  const metadataUri = link(source, "metadataUri");
  let image = text(source, "image", !metadataUri);
  if (image) {
    image = resolve(baseDir, image);
    if (!existsSync(image)) throw new Error(`launch settings: no image at ${image}.`);
    if (!IMAGE_TYPES[extname(image).toLowerCase()]) throw new Error(`launch settings: the image must be a PNG, JPEG, GIF or WebP file (got ${basename(image)}).`);
    const size = statSync(image).size;
    if (size > MAX_IMAGE_BYTES) throw new Error(`launch settings: the image is ${(size / 1e6).toFixed(1)} MB. The limit is ${MAX_IMAGE_BYTES / 1e6} MB.`);
  }

  const firstBuySol = source.firstBuySol === undefined ? 0 : Number(source.firstBuySol);
  if (typeof source.firstBuySol === "string" || !Number.isFinite(firstBuySol) || firstBuySol < 0) throw new Error(`launch settings: "firstBuySol" must be a number of SOL, 0 or more.`);

  const addressEnding = source.addressEnding === undefined ? "pump" : text(source, "addressEnding");
  checkSuffix(addressEnding);

  return { name, symbol, description, image, website: link(source, "website"), twitter: link(source, "twitter"), telegram: link(source, "telegram"), metadataUri, firstBuySol, addressEnding };
}

/** The token's description file, in the shape pump.fun's own app writes. */
export function metadataFor(plan: LaunchPlan, imageUri: string): Record<string, unknown> {
  return {
    name: plan.name,
    symbol: plan.symbol,
    description: plan.description,
    image: imageUri,
    showName: true,
    createdOn: "https://pump.fun",
    ...(plan.twitter && { twitter: plan.twitter }),
    ...(plan.telegram && { telegram: plan.telegram }),
    ...(plan.website && { website: plan.website }),
  };
}

/** Changes whenever anything that ends up in the description file changes, the picture included. */
export function fingerprint(plan: LaunchPlan): string {
  const hash = createHash("sha256").update(JSON.stringify(metadataFor(plan, "")));
  if (plan.image) hash.update(readFileSync(plan.image));
  return hash.digest("hex");
}

async function pin(file: File, jwt: string, fetcher: typeof fetch): Promise<string> {
  const form = new FormData();
  form.append("file", file);
  form.append("network", "public");
  const response = await fetcher(PINATA_UPLOAD, { method: "POST", headers: { authorization: `Bearer ${jwt}` }, body: form, signal: AbortSignal.timeout(60_000) });
  const body = (await response.json().catch(() => null)) as { data?: { cid?: unknown }; error?: unknown } | null;
  const cid = body?.data?.cid;
  if (!response.ok || typeof cid !== "string" || !cid) {
    const reason = body?.error ? `: ${typeof body.error === "string" ? body.error : JSON.stringify(body.error)}` : "";
    throw new Error(`Pinata did not accept ${file.name} (HTTP ${response.status}${reason}). Check PINATA_JWT.`);
  }
  return cid;
}

/**
 * Stores the picture, then the description file that points to it, on IPFS through Pinata:
 * the way pump.fun's own app does it. Returns the address to create the token with.
 */
export async function uploadMetadata(plan: LaunchPlan, jwt: string, fetcher: typeof fetch = fetch): Promise<{ imageUri: string; metadataUri: string }> {
  const type = IMAGE_TYPES[extname(plan.image).toLowerCase()]!;
  const imageCid = await pin(new File([readFileSync(plan.image)], `${plan.symbol}${extname(plan.image).toLowerCase()}`, { type }), jwt, fetcher);
  const imageUri = `https://ipfs.io/ipfs/${imageCid}`;
  const json = JSON.stringify(metadataFor(plan, imageUri));
  const metadataCid = await pin(new File([json], `${plan.symbol}.json`, { type: "application/json" }), jwt, fetcher);
  return { imageUri, metadataUri: `https://ipfs.io/ipfs/${metadataCid}` };
}

/**
 * Reads a description file back and lists what is wrong with it. A token's description can
 * never be changed after creation, so a broken one is checked for before, not after.
 */
export async function checkMetadata(uri: string, plan: Pick<LaunchPlan, "name" | "symbol">, fetcher: typeof fetch = fetch): Promise<string[]> {
  let body: unknown;
  try {
    const response = await fetcher(uri, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) return [`${uri} answered HTTP ${response.status}`];
    body = await response.json();
  } catch {
    return [`${uri} could not be read as a JSON file`];
  }
  if (!body || typeof body !== "object") return [`${uri} is not a description file`];
  const meta = body as Record<string, unknown>;
  const problems: string[] = [];
  if (meta.name !== plan.name) problems.push(`its name is "${String(meta.name)}", the launch settings say "${plan.name}"`);
  if (meta.symbol !== plan.symbol) problems.push(`its symbol is "${String(meta.symbol)}", the launch settings say "${plan.symbol}"`);
  if (typeof meta.image !== "string" || !meta.image.startsWith("https://")) {
    problems.push("it has no https address for the picture");
  } else {
    try {
      const image = await fetcher(meta.image, { signal: AbortSignal.timeout(20_000) });
      if (!image.ok) problems.push(`its picture answered HTTP ${image.status}`);
      else if (!(image.headers.get("content-type") ?? "").startsWith("image/")) problems.push("its picture address does not serve an image");
    } catch {
      problems.push("its picture could not be loaded");
    }
  }
  return problems;
}

/**
 * The instructions that create the token with `owner` as its creator, so `owner` collects
 * the creator fees. With a first buy, creation and buy are one transaction: nobody can buy
 * in between.
 */
export async function createInstructions(options: {
  mint: PublicKey;
  owner: PublicKey;
  name: string;
  symbol: string;
  uri: string;
  firstBuySol: number;
  /** pump.fun's global settings and fee schedule. Only read when there is a first buy. */
  protocol: () => Promise<{ global: Global; feeConfig: FeeConfig }>;
}): Promise<{ instructions: TransactionInstruction[]; firstBuy: Execution | null }> {
  const { mint, owner, name, symbol, uri } = options;
  if (options.firstBuySol <= 0) {
    return { instructions: [await PUMP_SDK.createV2Instruction({ mint, name, symbol, uri, creator: owner, user: owner, mayhemMode: false })], firstBuy: null };
  }

  const { global, feeConfig } = await options.protocol();
  const spend = new BN(Math.floor(options.firstBuySol * LAMPORTS_PER_SOL)).muln(100).divn(100 + FIRST_BUY_ALLOWANCE_PCT);
  const tokens = getBuyTokenAmountFromSolAmount({ global, feeConfig, mintSupply: null, bondingCurve: null, amount: spend, quoteMint: NATIVE_MINT });
  const instructions = await PUMP_SDK.createV2AndBuyInstructions({ global, mint, name, symbol, uri, creator: owner, user: owner, amount: tokens, solAmount: spend, mayhemMode: false });
  return { instructions, firstBuy: { sol: Number(spend.toString()) / LAMPORTS_PER_SOL, tokens: Number(tokens.toString()) / TOKEN_SCALE } };
}

export interface CreateAttempt {
  /** SOL that left (or would leave) the wallet, everything included. */
  cost: number;
  /** Tokens that reached (or would reach) the wallet from the first buy. */
  tokens: number;
  /** Present only when the transaction was really sent. */
  signature?: string;
  /** Why it did not go through. */
  error?: string;
}

/**
 * Simulates the creation on the network and, when both keys are given, signs and sends it.
 * Nothing is signed unless the simulation passed. May throw `UnknownOutcomeError` after sending.
 */
export async function runCreate(options: {
  connection: Connection;
  owner: PublicKey;
  mint: PublicKey;
  instructions: TransactionInstruction[];
  priorityMicroLamports: number;
  signers?: { wallet: Keypair; mint: Keypair };
}): Promise<CreateAttempt> {
  const { connection, owner, mint, instructions, signers } = options;
  if (signers && (!signers.wallet.publicKey.equals(owner) || !signers.mint.publicKey.equals(mint))) throw new Error("The keys given do not belong to this wallet and this token address.");

  const tokenAccount = getAssociatedTokenAddressSync(mint, owner, true, TOKEN_2022_PROGRAM_ID);
  const [before, table, { blockhash, lastValidBlockHeight }] = await Promise.all([
    connection.getBalance(owner, "confirmed"),
    connection.getAddressLookupTable(PUMP_LOOKUP_TABLE).then((result) => result.value, () => null),
    connection.getLatestBlockhash("confirmed"),
  ]);
  const tables: AddressLookupTableAccount[] = table ? [table] : [];
  const compile = (units: number) =>
    new VersionedTransaction(
      new TransactionMessage({
        payerKey: owner,
        recentBlockhash: blockhash,
        instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: options.priorityMicroLamports }), ...instructions],
      }).compileToV0Message(tables),
    );

  const simulation = await connection.simulateTransaction(compile(MAX_UNITS), {
    sigVerify: false,
    replaceRecentBlockhash: true,
    commitment: "confirmed",
    accounts: { encoding: "base64", addresses: [owner.toBase58(), tokenAccount.toBase58()] },
  });
  const { err, logs, accounts, unitsConsumed } = simulation.value;
  if (err) return { cost: 0, tokens: 0, error: explain(err, logs) };
  const [walletAfter, tokensAfter] = accounts ?? [];
  const simulated = {
    cost: (before - (walletAfter?.lamports ?? before)) / LAMPORTS_PER_SOL,
    tokens: tokensAfter ? Number(AccountLayout.decode(Buffer.from(tokensAfter.data[0]!, "base64").subarray(0, AccountLayout.span)).amount) / TOKEN_SCALE : 0,
  };
  if (!signers) return simulated;

  const transaction = compile(Math.min(MAX_UNITS, Math.ceil((unitsConsumed ?? CREATE_UNITS + BUY_UNITS) * 1.3) + 20_000));
  transaction.sign([signers.wallet, signers.mint]);
  // The signature is known before anything is sent, so the transaction can always be traced.
  const signature = bs58.encode(Buffer.from(transaction.signatures[0]!));
  const landed = await sendAndConfirm(connection, signature, transaction.serialize(), lastValidBlockHeight);
  if (landed.error) return { cost: 0, tokens: 0, error: landed.error };

  // The wallet pays the fee, so it is the first account of its own transaction.
  const record = await connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
  const cost = record?.meta ? (record.meta.preBalances[0]! - record.meta.postBalances[0]!) / LAMPORTS_PER_SOL : simulated.cost;
  return { cost, tokens: simulated.tokens, signature };
}

/** True once the token exists on pump.fun. */
export async function tokenExists(connection: Connection, mint: PublicKey): Promise<boolean> {
  return (await connection.getAccountInfo(bondingCurvePda(mint), "confirmed")) !== null;
}

/** Sets `KEY=value` in an env file: replaces the line if there is one (commented out or not), adds it otherwise. */
export function setEnvValue(path: string, key: string, value: string): void {
  const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n") : [];
  const line = `${key}=${value}`;
  const live = lines.findIndex((entry) => entry.startsWith(`${key}=`));
  const commented = lines.findIndex((entry) => new RegExp(`^#\\s*${key}=`).test(entry));
  if (live >= 0) lines[live] = line;
  else if (commented >= 0) lines[commented] = line;
  else {
    if (lines.length && lines[lines.length - 1] === "") lines.pop();
    lines.push(line, "");
  }
  writeFileSync(path, lines.join("\n"), { mode: 0o600 });
}
