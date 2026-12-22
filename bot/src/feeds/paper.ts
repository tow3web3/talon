import type { Execution, Tick, Venue } from "../core/types";

const BPS = 10_000;
const SOL_MINT = "So11111111111111111111111111111111111111112";

interface DexPair {
  chainId: string;
  quoteToken: { address: string };
  priceNative: string;
  priceUsd?: string;
  volume?: { m5?: number };
  liquidity?: { base?: number; quote?: number };
}

export interface PaperOptions {
  /** Token mint address to follow. */
  mint: string;
  /** All fees charged on a trade, in basis points. Set to the token's real tier. */
  totalFeeBps: number;
  /** The creator's share of that, in basis points. */
  creatorFeeBps: number;
  fetch?: typeof fetch;
}

/**
 * Paper trading: real prices and liquidity from DexScreener's public API, pretend money.
 * Fills are computed against the pool's real reserves but never sent anywhere, so the bot's
 * own impact on later prices is not reflected. Creator fees are estimated from reported
 * volume, since nothing is claimed on-chain.
 */
export class PaperVenue implements Venue {
  private readonly options: PaperOptions;
  private readonly fetch: typeof fetch;
  private pool: { sol: number; tokens: number } | null = null;
  private lastPrice = 0;
  private lastPollAt = 0;
  private claimableSol = 0;

  constructor(options: PaperOptions) {
    this.options = options;
    this.fetch = options.fetch ?? fetch;
  }

  async nextTick(): Promise<Tick | null> {
    const response = await this.fetch(`https://api.dexscreener.com/latest/dex/tokens/${this.options.mint}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) throw new Error(`DexScreener answered ${response.status}`);
    const body = (await response.json()) as { pairs?: DexPair[] | null };

    // Follow the deepest SOL pool for this token.
    const pair = (body.pairs ?? [])
      .filter((p) => p.chainId === "solana" && p.quoteToken.address === SOL_MINT && (p.liquidity?.quote ?? 0) > 0)
      .sort((a, b) => b.liquidity!.quote! - a.liquidity!.quote!)[0];
    if (!pair) return null;

    const price = Number(pair.priceNative);
    const sol = pair.liquidity!.quote!;
    const tokens = pair.liquidity!.base ?? sol / price;
    if (!(price > 0) || !(tokens > 0)) return null;

    const now = Date.now();
    const elapsedSec = this.lastPollAt ? (now - this.lastPollAt) / 1000 : 0;

    // In a constant-product pool the SOL reserve is sqrt(k * price), so a price move tells us the net flow.
    const k = sol * tokens;
    const netFlowSol = this.lastPrice > 0 ? Math.sqrt(k * price) - Math.sqrt(k * this.lastPrice) : 0;

    // Volume arrives as a rolling five-minute total in USD: spread it evenly over the window.
    const solUsd = Number(pair.priceUsd) / price;
    const volumeSol = solUsd > 0 ? ((pair.volume?.m5 ?? 0) / solUsd) * Math.min(1, elapsedSec / 300) : 0;
    this.claimableSol += (volumeSol * this.options.creatorFeeBps) / BPS;

    this.pool = { sol, tokens };
    this.lastPrice = price;
    this.lastPollAt = now;
    return { t: now, price, solReserve: sol, tokenReserve: tokens, netFlowSol, volumeSol };
  }

  async buy(sol: number): Promise<Execution | null> {
    if (!this.pool) return null;
    const net = sol * (1 - this.options.totalFeeBps / BPS);
    this.claimableSol += (sol * this.options.creatorFeeBps) / BPS;
    return { sol, tokens: (this.pool.tokens * net) / (this.pool.sol + net) };
  }

  async sell(tokens: number): Promise<Execution | null> {
    if (!this.pool) return null;
    const gross = (this.pool.sol * tokens) / (this.pool.tokens + tokens);
    this.claimableSol += (gross * this.options.creatorFeeBps) / BPS;
    return { sol: gross * (1 - this.options.totalFeeBps / BPS), tokens };
  }

  async claimFees(): Promise<number> {
    const claimed = this.claimableSol;
    this.claimableSol = 0;
    return claimed;
  }
}
