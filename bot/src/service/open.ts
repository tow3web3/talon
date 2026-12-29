import { bondingCurvePda, canonicalPumpPoolPda } from "@pump-fun/pump-sdk";
import { PublicKey, type Connection } from "@solana/web3.js";
import { UntradableError } from "../live/chain";
import { PumpChain } from "../live/pump";
import type { WalletSettings } from "../live/setup";
import type { OpenedToken } from "./service";

/** Reads a pump.fun token from the chain for the service. Throws `UntradableError`, in plain words, when it cannot be traded. */
export function pumpOpener(connection: Connection, settings: WalletSettings): (mint: string) => Promise<OpenedToken> {
  return async (mint) => {
    let key: PublicKey;
    try {
      key = new PublicKey(mint);
    } catch {
      throw new UntradableError("That is not a token address.");
    }
    const chain = await PumpChain.open({
      connection,
      mint: key,
      owner: settings.owner,
      signer: settings.signer,
      slippagePct: settings.slippagePct,
      priorityMicroLamports: settings.priorityMicroLamports,
    });
    // What tells this token's transactions apart in the wallet's history: the token itself,
    // its bonding curve, its pool, and the fee-sharing account its creator fees are paid from.
    const accounts = [mint, bondingCurvePda(key).toBase58(), canonicalPumpPoolPda(key).toBase58()];
    if (chain.feeRoute === "shared") accounts.push(chain.creator);
    return {
      chain,
      accounts,
      route: chain.feeRoute,
      shareBps: chain.feeRoute === "creator" ? 10_000 : chain.shareBps,
      locked: chain.sharing?.locked ?? null,
    };
  };
}

interface DexPair {
  chainId: string;
  baseToken?: { address?: string; name?: string; symbol?: string };
}

/** A token's name and ticker from DexScreener's public API, for display. Null when it has none to give. */
export async function describeToken(mint: string, request: typeof fetch = fetch): Promise<{ name?: string; ticker?: string } | null> {
  const response = await request(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) return null;
  const body = (await response.json()) as { pairs?: DexPair[] | null };
  const pair = (body.pairs ?? []).find((entry) => entry.chainId === "solana" && entry.baseToken?.address === mint);
  if (!pair?.baseToken) return null;
  return { name: pair.baseToken.name, ticker: pair.baseToken.symbol ? `$${pair.baseToken.symbol.replace(/^\$+/, "")}` : undefined };
}
