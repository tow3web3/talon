import { resolve } from "node:path";
import { PublicKey, type Connection, type Keypair } from "@solana/web3.js";
import type { MarketState } from "./chain";
import { PumpChain } from "./pump";
import { backupUrls, connect } from "./rpc";
import { loadKeypair } from "./wallet";

export interface LiveSettings {
  mint: PublicKey;
  rpcUrl: string;
  /** Endpoints that stand in when the main one refuses or cannot be reached. */
  rpcBackupUrls: string[];
  /** True only when the operator asked for real transactions. */
  send: boolean;
  owner: PublicKey;
  signer?: Keypair;
  maxOrderSol: number;
  maxDailyBuySol: number;
  slippagePct: number;
  priorityMicroLamports: number;
  minClaimSol: number;
  stateDir: string;
  stopFile: string;
  pollSec: number;
}

type Env = Record<string, string | undefined>;

function address(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value);
  } catch {
    throw new Error(`${what} is not a valid Solana address: ${value}`);
  }
}

function positive(env: Env, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) throw new Error(`${name} must be a number above zero (got "${raw}").`);
  return value;
}

/** Reads the live settings from the environment. Throws with a plain message on anything missing or malformed. */
export function readLiveSettings(env: Env): LiveSettings {
  if (!env.TOKEN_MINT) throw new Error("MODE=live needs TOKEN_MINT, the mint address of the token.");
  if (!env.RPC_URL) throw new Error("MODE=live needs RPC_URL, the address of a Solana mainnet RPC endpoint.");

  const send = env.LIVE_SEND === "1";
  const signer = env.KEYPAIR_PATH ? loadKeypair(resolve(env.KEYPAIR_PATH)) : undefined;
  if (send && !signer) throw new Error("LIVE_SEND=1 needs KEYPAIR_PATH, the wallet's key file.");
  if (!signer && !env.WALLET_ADDRESS) throw new Error("Set KEYPAIR_PATH (the wallet's key file) or, for a rehearsal, WALLET_ADDRESS (its public address).");
  const owner = signer?.publicKey ?? address(env.WALLET_ADDRESS!, "WALLET_ADDRESS");
  if (signer && env.WALLET_ADDRESS && env.WALLET_ADDRESS !== owner.toBase58()) throw new Error("WALLET_ADDRESS does not match the key file in KEYPAIR_PATH.");

  const stateDir = resolve(env.STATE_DIR ?? "data");
  return {
    mint: address(env.TOKEN_MINT, "TOKEN_MINT"),
    rpcUrl: env.RPC_URL,
    rpcBackupUrls: backupUrls(env.RPC_BACKUP_URL),
    send,
    owner,
    signer,
    maxOrderSol: positive(env, "MAX_ORDER_SOL", 0.5),
    maxDailyBuySol: positive(env, "MAX_DAILY_BUY_SOL", 5),
    slippagePct: positive(env, "SLIPPAGE_PCT", 2),
    priorityMicroLamports: positive(env, "PRIORITY_MICROLAMPORTS", 100_000),
    minClaimSol: positive(env, "MIN_CLAIM_SOL", 0.02),
    stateDir,
    stopFile: resolve(env.STOP_FILE ?? `${stateDir}/STOP`),
    pollSec: positive(env, "POLL_SEC", 5),
  };
}

export async function openChain(settings: LiveSettings, log?: (line: string) => void): Promise<{ connection: Connection; chain: PumpChain; first: MarketState | null }> {
  const connection = connect([settings.rpcUrl, ...settings.rpcBackupUrls], log);
  const chain = await PumpChain.open({
    connection,
    mint: settings.mint,
    owner: settings.owner,
    signer: settings.signer,
    slippagePct: settings.slippagePct,
    priorityMicroLamports: settings.priorityMicroLamports,
  });
  return { connection, chain, first: await chain.observe() };
}

/** Who receives the token's creator fees, seen from the bot's wallet. */
export function feeLine(chain: Pick<PumpChain, "feeRoute" | "shareBps" | "sharing" | "creator">): string {
  if (chain.feeRoute === "creator") return "this wallet is the token's creator and collects them";
  // pump.fun accepts one change to a fee split and then locks it.
  const split = chain.sharing?.locked ? "The split is locked: the token's creator can no longer change it." : "The token's creator can still change the split, once.";
  if (chain.feeRoute === "shared") return `${chain.shareBps / 100}% reach this wallet through the token's fee-sharing setup. ${split}`;
  if (chain.sharing) return `NOT routed to this wallet: the token's fee-sharing setup does not list it. ${split} The bot can only trade SOL sent to its wallet.`;
  return `NOT routed to this wallet (they go to ${chain.creator}). The bot can only trade SOL sent to its wallet.`;
}

/** The facts an operator should read before anything runs, one per line. */
export function describe(settings: LiveSettings, chain: PumpChain, first: MarketState | null): string[] {
  const fees = feeLine(chain);
  const market = first
    ? `${first.phase === "curve" ? "on its bonding curve" : "graduated, on its PumpSwap pool"}, ${first.price.toExponential(4)} SOL per token, ${first.solReserve.toFixed(2)} SOL in reserve`
    : "no market right now (graduated, pool not open yet)";
  return [
    `token         ${settings.mint.toBase58()}`,
    `market        ${market}`,
    `wallet        ${chain.wallet}`,
    `holds         ${first ? `${first.walletSol.toFixed(4)} SOL and ${Math.round(first.walletTokens).toLocaleString("en-US")} tokens` : "unknown"}`,
    `creator fees  ${fees}`,
    `limits        ${settings.maxOrderSol} SOL per order, ${settings.maxDailyBuySol} SOL of buys per 24h, ${settings.slippagePct}% slippage`,
  ];
}
