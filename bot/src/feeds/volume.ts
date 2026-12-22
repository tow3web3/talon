const SOL_MINT = "So11111111111111111111111111111111111111112";

interface DexPair {
  chainId: string;
  quoteToken: { address: string };
  priceNative: string;
  priceUsd?: string;
  volume?: { m5?: number };
  liquidity?: { quote?: number };
}

/**
 * Traded volume from DexScreener's public API, for display and for the strategist's
 * context. Returns the SOL traded since the previous call, from a rolling five-minute
 * total refreshed at most every `refreshMs`. Trading decisions never depend on it.
 */
export function dexVolumeFeed(mint: string, options: { fetch?: typeof fetch; refreshMs?: number } = {}): () => Promise<number> {
  const request = options.fetch ?? fetch;
  const refreshMs = options.refreshMs ?? 30_000;
  let solPerSecond = 0;
  let fetchedAt = 0;
  let calledAt = 0;

  return async () => {
    const now = Date.now();
    if (now - fetchedAt >= refreshMs) {
      fetchedAt = now;
      try {
        const response = await request(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        });
        if (!response.ok) throw new Error(`DexScreener answered ${response.status}`);
        const body = (await response.json()) as { pairs?: DexPair[] | null };
        const pairs = (body.pairs ?? []).filter((pair) => pair.chainId === "solana" && pair.quoteToken.address === SOL_MINT);
        // Every SOL pool of the token counts: the curve before graduation, the pool after.
        solPerSecond = pairs.reduce((sum, pair) => {
          const solUsd = Number(pair.priceUsd) / Number(pair.priceNative);
          return solUsd > 0 ? sum + (pair.volume?.m5 ?? 0) / solUsd / 300 : sum;
        }, 0);
      } catch {
        solPerSecond = 0;
      }
    }
    const elapsedSec = calledAt ? Math.min(300, (now - calledAt) / 1000) : 0;
    calledAt = now;
    return solPerSecond * elapsedSec;
  };
}
