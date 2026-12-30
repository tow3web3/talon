import { resolve } from "node:path";
import { PublicKey, type Connection, type Keypair } from "@solana/web3.js";
import type { MarketState } from "./chain";
import { PumpChain } from "./pump";
import { backupUrls, connect } from "./rpc";
import { loadKeypair } from "./wallet";

/** Everything live trading needs that does not depend on which token is traded. */
export interface WalletSettings {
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

export interface LiveSettings extends WalletSettings {
  mint: PublicKey;
}

/** One wallet trading several tokens. */
export interface ServiceSettings extends WalletSettings {
  /** The operator's own token, when it exists yet. */
  home: PublicKey | null;
  maxTokens: number;
  /** The share of a token's creator fees that must reach the wallet, in basis points. */
  minShareBps: number;
  /** Seconds between two readings of tokens other than the home one, which take turns. */
  turnSec: number;
  /** Seconds between strategist reviews of a token other than the home one. */
  reviewSec: number;
  /** SOL a connected token must hold, treasury and position together, before the paid model reviews it. */
  reviewMinSol: number;
  /** The operator's cut of the creator fees of tokens taken on from now, in basis points. */
  cutBps: number;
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

/** A ceiling in SOL. "none" means there is none: the engine's own rules then size every order. */
function ceiling(env: Env, name: string, fallback: number): number {
  return ["none", "off", "unlimited"].includes((env[name] ?? "").trim().toLowerCase()) ? Infinity : positive(env, name, fallback);
}

/** A ceiling as the start-up lines print it. */
export function ceilingText(sol: number): string {
  return Number.isFinite(sol) ? `${sol} SOL` : "no ceiling";
}

function readWalletSettings(env: Env, mode: string): WalletSettings {
  if (!env.RPC_URL) throw new Error(`MODE=${mode} needs RPC_URL, the address of a Solana mainnet RPC endpoint.`);

  const send = env.LIVE_SEND === "1";
  const signer = env.KEYPAIR_PATH ? loadKeypair(resolve(env.KEYPAIR_PATH)) : undefined;
  if (send && !signer) throw new Error("LIVE_SEND=1 needs KEYPAIR_PATH, the wallet's key file.");
  if (!signer && !env.WALLET_ADDRESS) throw new Error("Set KEYPAIR_PATH (the wallet's key file) or, for a rehearsal, WALLET_ADDRESS (its public address).");
  const owner = signer?.publicKey ?? address(env.WALLET_ADDRESS!, "WALLET_ADDRESS");
  if (signer && env.WALLET_ADDRESS && env.WALLET_ADDRESS !== owner.toBase58()) throw new Error("WALLET_ADDRESS does not match the key file in KEYPAIR_PATH.");

  const stateDir = resolve(env.STATE_DIR ?? "data");
  return {
    rpcUrl: env.RPC_URL,
    rpcBackupUrls: backupUrls(env.RPC_BACKUP_URL),
    send,
    owner,
    signer,
    maxOrderSol: ceiling(env, "MAX_ORDER_SOL", 0.5),
    maxDailyBuySol: ceiling(env, "MAX_DAILY_BUY_SOL", 5),
    slippagePct: positive(env, "SLIPPAGE_PCT", 2),
    priorityMicroLamports: positive(env, "PRIORITY_MICROLAMPORTS", 100_000),
    minClaimSol: positive(env, "MIN_CLAIM_SOL", 0.02),
    stateDir,
    stopFile: resolve(env.STOP_FILE ?? `${stateDir}/STOP`),
    pollSec: positive(env, "POLL_SEC", 5),
  };
}

/** Reads the live settings from the environment. Throws with a plain message on anything missing or malformed. */
export function readLiveSettings(env: Env): LiveSettings {
  if (!env.TOKEN_MINT) throw new Error("MODE=live needs TOKEN_MINT, the mint address of the token.");
  return { ...readWalletSettings(env, "live"), mint: address(env.TOKEN_MINT, "TOKEN_MINT") };
}

/** Reads the settings for one wallet trading several tokens. `TOKEN_MINT`, when set, is the operator's own token. */
export function readServiceSettings(env: Env): ServiceSettings {
  const share = positive(env, "MIN_FEE_SHARE_PCT", 100);
  if (share > 100) throw new Error(`MIN_FEE_SHARE_PCT is a percentage, at most 100 (got "${env.MIN_FEE_SHARE_PCT}").`);
  const cut = env.SERVICE_CUT_PCT === undefined || env.SERVICE_CUT_PCT === "" ? 0 : Number(env.SERVICE_CUT_PCT);
  if (!Number.isFinite(cut) || cut < 0 || cut > 50) throw new Error(`SERVICE_CUT_PCT is the share of a connected token's creator fees you keep, a percentage from 0 to 50 (got "${env.SERVICE_CUT_PCT}").`);
  return {
    ...readWalletSettings(env, "service"),
    home: env.TOKEN_MINT ? address(env.TOKEN_MINT, "TOKEN_MINT") : null,
    maxTokens: Math.floor(positive(env, "MAX_TOKENS", 20)),
    minShareBps: Math.round(share * 100),
    turnSec: positive(env, "TURN_SEC", 5),
    reviewSec: positive(env, "SERVICE_REVIEW_SEC", 1800),
    reviewMinSol: positive(env, "SERVICE_REVIEW_MIN_SOL", 0.05),
    cutBps: Math.round(cut * 100),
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
    `limits        ${ceilingText(settings.maxOrderSol)} per order, ${ceilingText(settings.maxDailyBuySol)} of buys per 24h, ${settings.slippagePct}% slippage`,
  ];
}
