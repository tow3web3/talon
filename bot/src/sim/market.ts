import type { Execution, Tick, Venue } from "../core/types";
import { gaussian, mulberry32, poisson, type Rand } from "./rng";

export interface MarketConfig {
  seed: number;
  startMs: number;
  /** Simulated seconds per tick. */
  stepSec: number;
  solReserve: number;
  tokenReserve: number;
  /** Fee split on every trade, in basis points of the SOL side. Set these to the token's real tier. */
  creatorFeeBps: number;
  lpFeeBps: number;
  protocolFeeBps: number;
  /** Other traders: arrival rate and size distribution. */
  tradesPerSec: number;
  medianTradeSol: number;
  tradeSizeSigma: number;
  /** Mood swings: how wide and how long-lived. */
  sentimentStd: number;
  sentimentHalfLifeMin: number;
  hypesPerDay: number;
  dumpsPerDay: number;
  /** How hard the crowd's mood jumps when a hype burst or a dump starts. */
  moodShock: number;
  /** Whale order size, as a share of the SOL in the pool. */
  whaleMinPoolFrac: number;
  whaleMaxPoolFrac: number;
  /** Share of a whale's price move that sticks for good, on average. The rest fades. */
  whaleInformedShare: number;
  /** How strongly traders chase recent moves. */
  momentumGain: number;
  /** How strongly price is pulled back toward what the crowd thinks the token is worth. */
  valuePull: number;
  fairValueVolPerDay: number;
}

export const DEFAULT_MARKET: MarketConfig = {
  seed: 7,
  startMs: Date.UTC(2026, 0, 1),
  stepSec: 5,
  solReserve: 300,
  tokenReserve: 600_000_000,
  // pump.fun's fee schedule for a graduated token whose pool holds about this much SOL,
  // as read from the chain on 23 December 2026: 0.75% to the creator, 0.20% to the pool,
  // 0.05% to pump.fun. The creator's share runs from 0.95% for the smallest tokens to 0.05%.
  creatorFeeBps: 75,
  lpFeeBps: 20,
  protocolFeeBps: 5,
  tradesPerSec: 0.08,
  medianTradeSol: 0.12,
  tradeSizeSigma: 1.1,
  sentimentStd: 0.15,
  sentimentHalfLifeMin: 40,
  hypesPerDay: 4,
  dumpsPerDay: 4,
  moodShock: 0.4,
  whaleMinPoolFrac: 0.02,
  whaleMaxPoolFrac: 0.06,
  whaleInformedShare: 0.5,
  momentumGain: 3,
  valuePull: 3,
  fairValueVolPerDay: 0.1,
};

const BPS = 10_000;

/**
 * A made-up market for testing the engine and for the website demo: one constant-product
 * pool, a crowd of random traders whose mood drifts, occasional hype bursts and whale dumps.
 * It is a toy. How the bot does here says nothing about how it does on a real token.
 */
export class SimMarket implements Venue {
  readonly config: MarketConfig;
  t: number;
  sol: number;
  tokens: number;
  claimableSol = 0;
  totalVolumeSol = 0;

  private rand: Rand;
  private sentiment = 0;
  private hype = 0;
  private fear = 0;
  private momentum = 0;
  private fairLog: number;
  /** A whale working an order over several steps: positive is buying, negative is dumping. */
  private whaleRemaining = 0;
  private whalePerStep = 0;
  /** Price at the end of the previous step, so the crowd also reacts to moves the bot caused. */
  private lastClose: number;

  constructor(config: Partial<MarketConfig> = {}) {
    this.config = { ...DEFAULT_MARKET, ...config };
    this.rand = mulberry32(this.config.seed);
    this.t = this.config.startMs;
    this.sol = this.config.solReserve;
    this.tokens = this.config.tokenReserve;
    this.fairLog = Math.log(this.price);
    this.lastClose = this.price;
  }

  get price(): number {
    return this.sol / this.tokens;
  }

  private get feeRate(): number {
    const c = this.config;
    return (c.creatorFeeBps + c.lpFeeBps + c.protocolFeeBps) / BPS;
  }

  /** Swaps SOL for tokens. The creator share of the fee accrues as claimable. */
  private swapIn(grossSol: number): number {
    const c = this.config;
    const net = grossSol * (1 - this.feeRate);
    const out = (this.tokens * net) / (this.sol + net);
    this.sol += net + (grossSol * c.lpFeeBps) / BPS;
    this.tokens -= out;
    this.claimableSol += (grossSol * c.creatorFeeBps) / BPS;
    return out;
  }

  /** Swaps tokens for SOL and returns what the seller receives after fees. */
  private swapOut(tokens: number): { received: number; gross: number } {
    const c = this.config;
    const gross = (this.sol * tokens) / (this.tokens + tokens);
    this.sol -= gross - (gross * c.lpFeeBps) / BPS;
    this.tokens += tokens;
    this.claimableSol += (gross * c.creatorFeeBps) / BPS;
    return { received: gross * (1 - this.feeRate), gross };
  }

  private whaleSize(): number {
    const c = this.config;
    return c.whaleMinPoolFrac + (c.whaleMaxPoolFrac - c.whaleMinPoolFrac) * this.rand();
  }

  /**
   * Queues a whale order (SOL value, negative to sell) to be worked over the next 5 to 25
   * minutes. Some whales know something: a random part of the move they cause is permanent,
   * so not every dip comes back.
   */
  private startWhale(solValue: number): void {
    this.whaleRemaining = solValue;
    this.whalePerStep = Math.abs(solValue) / Math.round((5 + 20 * this.rand()) * (60 / this.config.stepSec));
    const impact = 2 * Math.log(1 + Math.abs(solValue) / this.sol) * Math.sign(solValue);
    this.fairLog += impact * Math.min(1, 2 * this.config.whaleInformedShare * this.rand());
  }

  /** Advances the crowd by one step and reports what happened. */
  step(): Tick {
    const c = this.config;
    const dtSec = c.stepSec;
    const dtMin = dtSec / 60;
    const dtDay = dtSec / 86_400;
    const startPrice = this.price;

    const theta = Math.LN2 / c.sentimentHalfLifeMin;
    this.sentiment += -theta * this.sentiment * dtMin + c.sentimentStd * Math.sqrt(2 * theta * dtMin) * gaussian(this.rand);
    this.hype *= Math.exp(-dtMin / 25);
    this.fear *= Math.exp(-dtMin / 15);
    this.fairLog += c.fairValueVolPerDay * Math.sqrt(dtDay) * gaussian(this.rand);

    const whaleIdle = this.whaleRemaining === 0;
    if (this.rand() < c.hypesPerDay * dtDay && whaleIdle) {
      this.hype += c.moodShock * (0.4 + 0.6 * this.rand());
      this.startWhale(this.sol * this.whaleSize());
    } else if (this.rand() < c.dumpsPerDay * dtDay && whaleIdle) {
      this.fear += c.moodShock * (0.4 + 0.6 * this.rand());
      this.startWhale(-this.sol * this.whaleSize());
    }

    const chase = Math.max(-0.6, Math.min(0.6, c.momentumGain * this.momentum));
    const bias = this.sentiment + this.hype - this.fear + chase - c.valuePull * (Math.log(startPrice) - this.fairLog);
    const buyProbability = 1 / (1 + Math.exp(-bias));

    let netFlowSol = 0;
    let volumeSol = 0;
    const trades = poisson(this.rand, c.tradesPerSec * (1 + 1.2 * (this.hype + this.fear)) * dtSec);
    for (let i = 0; i < trades; i++) {
      const size = c.medianTradeSol * Math.exp(c.tradeSizeSigma * gaussian(this.rand));
      if (this.rand() < buyProbability) {
        this.swapIn(size);
        netFlowSol += size;
        volumeSol += size;
      } else {
        const { gross } = this.swapOut(size / this.price);
        netFlowSol -= gross;
        volumeSol += gross;
      }
    }

    if (this.whaleRemaining !== 0) {
      const chunk = Math.min(Math.abs(this.whaleRemaining), this.whalePerStep);
      if (this.whaleRemaining > 0) {
        this.swapIn(chunk);
        this.whaleRemaining -= chunk;
        netFlowSol += chunk;
        volumeSol += chunk;
      } else {
        const { gross } = this.swapOut(chunk / this.price);
        this.whaleRemaining += chunk;
        netFlowSol -= gross;
        volumeSol += gross;
      }
      if (Math.abs(this.whaleRemaining) < 1e-9) this.whaleRemaining = 0;
    }

    this.momentum = this.momentum * Math.exp(-dtMin / 5) + Math.log(this.price / this.lastClose);
    this.lastClose = this.price;
    this.totalVolumeSol += volumeSol;
    this.t += dtSec * 1000;

    return { t: this.t, price: this.price, solReserve: this.sol, tokenReserve: this.tokens, netFlowSol, volumeSol };
  }

  async nextTick(): Promise<Tick> {
    return this.step();
  }

  async buy(sol: number): Promise<Execution> {
    return { sol, tokens: this.swapIn(sol) };
  }

  async sell(tokens: number): Promise<Execution> {
    return { sol: this.swapOut(tokens).received, tokens };
  }

  async claimFees(): Promise<number> {
    const claimed = this.claimableSol;
    this.claimableSol = 0;
    return claimed;
  }
}
