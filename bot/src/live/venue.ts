import type { Execution, Tick, Venue } from "../core/types";
import { UnknownOutcomeError, type Attempt, type Chain, type MarketState, type Run } from "./chain";

export interface LiveOptions {
  chain: Chain;
  /**
   * False (the default everywhere): a rehearsal. Orders are priced on-chain and the
   * transactions are built and simulated, but nothing is signed or sent and the treasury
   * is pretend money. True: real transactions from the real wallet.
   */
  send: boolean;
  /** Refuses any single buy above this many SOL, whatever asked for it. */
  maxOrderSol: number;
  /** Creator fees are left to build up until at least this much is waiting. */
  minClaimSol: number;
  /** Operator's stop switch. While it returns true nothing is sent. */
  halted?: () => boolean;
  /** SOL traded by everyone since the previous call, from an outside source. Optional. */
  volume?: () => Promise<number>;
  log?: (message: string) => void;
}

/**
 * Trading on pump.fun for real. Prices and reserves come straight from the chain; the
 * flow of other traders is the change in the pool's SOL reserve between two readings,
 * less whatever the bot itself put in or took out.
 */
export class LiveVenue implements Venue {
  private readonly chain: Chain;
  private readonly send: boolean;
  private readonly options: LiveOptions;
  private readonly log: (message: string) => void;

  private state: MarketState | null = null;
  /** SOL the bot's own trades added to the pool since the last reading. */
  private ownFlowSol = 0;
  /** Fees already credited in a rehearsal, where nothing is really collected. */
  private creditedFeesSol = 0;
  private stopped: string | null = null;
  private wasHalted = false;
  private wasPhase: MarketState["phase"] | null = null;

  constructor(options: LiveOptions) {
    this.options = options;
    this.chain = options.chain;
    this.send = options.send;
    this.log = options.log ?? (() => {});
  }

  async nextTick(): Promise<Tick | null> {
    const state = await this.chain.observe();
    if (!state) {
      this.state = null;
      return null;
    }

    const previous = this.state;
    // The curve and the pool hold different reserves, so the first reading after graduation says nothing about flow.
    const comparable = previous !== null && previous.phase === state.phase;
    const netFlowSol = comparable ? state.solReserve - previous.solReserve - this.ownFlowSol : 0;
    this.ownFlowSol = 0;
    this.state = state;

    if (this.wasPhase && this.wasPhase !== state.phase) this.log("the token has graduated: now trading on its PumpSwap pool");
    this.wasPhase = state.phase;

    let reported = 0;
    if (this.options.volume) {
      try {
        reported = await this.options.volume();
      } catch {
        // Volume is for display and for the strategist's context. Trading does not depend on it.
      }
    }

    return {
      t: Date.now(),
      price: state.price,
      solReserve: state.solReserve,
      tokenReserve: state.tokenReserve,
      netFlowSol,
      // Net flow is the least that can have traded; an outside feed, when there is one, knows the rest.
      volumeSol: Math.max(Math.abs(netFlowSol), reported),
    };
  }

  balances(): { sol: number; tokens: number } | null {
    return this.send && this.state ? { sol: this.state.walletSol, tokens: this.state.walletTokens } : null;
  }

  async buy(sol: number): Promise<Execution | null> {
    if (!this.mayTrade()) return null;
    if (!(sol > 0) || sol > this.options.maxOrderSol * 1.0001) {
      this.log(`buy of ${sol.toFixed(4)} SOL refused: above the ${this.options.maxOrderSol} SOL order limit`);
      return null;
    }
    const attempt = await this.attempt("buy", (run) => this.chain.buy(sol, run), sol);
    if (!attempt) return null;

    if (!this.send) return attempt.quote;
    const change = attempt.change!;
    // A first buy also opens accounts, and their deposits leave the wallet with it. They are
    // not what the tokens cost: the lot is booked without them, and the books take them up
    // with the wallet's balance at the next reading.
    const spent = -change.sol;
    const deposit = change.deposit ?? 0;
    const execution = { sol: deposit > 0 && deposit < spent ? spent - deposit : spent, tokens: change.tokens, signature: change.signature };
    this.noteOwnFlow(execution.tokens, "buy");
    return execution;
  }

  async sell(tokens: number): Promise<Execution | null> {
    if (!this.mayTrade()) return null;
    if (!(tokens > 0)) return null;
    // Never try to sell more than the wallet holds.
    const available = this.send && this.state ? Math.min(tokens, this.state.walletTokens) : tokens;
    if (!(available > 0)) return null;
    // A rehearsal's tokens are pretend ones: the sale can be simulated only if the real wallet holds them too.
    const held = this.state !== null && this.state.walletTokens >= available;
    const attempt = await this.attempt("sell", (run) => this.chain.sell(available, run), 0, held);
    if (!attempt) return null;

    if (!this.send) return attempt.quote;
    const change = attempt.change!;
    const execution = { sol: change.sol, tokens: -change.tokens, signature: change.signature };
    this.noteOwnFlow(execution.tokens, "sell");
    return execution;
  }

  async claimFees(): Promise<number> {
    if (this.chain.feeRoute === "none" || this.stopped || this.isHalted()) return 0;
    const waiting = await this.chain.claimable();

    if (!this.send) {
      // Nothing is collected in a rehearsal: count what has newly built up since the last look.
      if (waiting < this.creditedFeesSol) this.creditedFeesSol = waiting;
      const gained = waiting - this.creditedFeesSol;
      this.creditedFeesSol = waiting;
      return gained;
    }

    if (waiting < this.options.minClaimSol) return 0;
    const attempt = await this.attempt("claim", (run) => this.chain.claim(run), 0);
    return attempt?.change ? Math.max(0, attempt.change.sol) : 0;
  }

  /** Runs one order as far as this venue is allowed to take it. Null when it did not go through. */
  private async attempt(what: string, run: (run: Run) => Promise<Attempt>, needsSol: number, holdsWhatItSells = true): Promise<Attempt | null> {
    // A rehearsal simulates when the real wallet could carry the order out, and only builds it otherwise.
    const funded = holdsWhatItSells && this.state !== null && this.state.walletSol > needsSol + 0.01;
    const mode: Run = this.send ? "send" : funded ? "simulate" : "build";
    let attempt: Attempt;
    try {
      attempt = await run(mode);
    } catch (error) {
      if (error instanceof UnknownOutcomeError) {
        this.stopped = `${error.message}. Trading is stopped: check the wallet, then restart the bot.`;
        this.log(this.stopped);
        return null;
      }
      throw error;
    }

    if (mode === "build") return attempt;
    if (attempt.error || !attempt.change) {
      this.log(`${what} ${mode === "send" ? "did not go through" : "would fail"}: ${attempt.error ?? "no result"}`);
      // A rehearsal still books the quoted fill: the simulation is a check on the transaction, not on pretend money.
      return this.send ? null : attempt;
    }
    if (mode === "simulate") this.log(`${what} simulated on-chain: ok`);
    return attempt;
  }

  /** The SOL a trade of ours moved into (buy) or out of (sell) the pool, from the reserves it traded against. */
  private noteOwnFlow(tokens: number, side: "buy" | "sell"): void {
    const pool = this.state;
    if (!pool || !(tokens > 0)) return;
    if (side === "buy") {
      if (tokens < pool.tokenReserve) this.ownFlowSol += (pool.solReserve * tokens) / (pool.tokenReserve - tokens);
    } else {
      this.ownFlowSol -= (pool.solReserve * tokens) / (pool.tokenReserve + tokens);
    }
  }

  private isHalted(): boolean {
    const halted = this.options.halted?.() ?? false;
    if (halted !== this.wasHalted) {
      this.wasHalted = halted;
      this.log(halted ? "stop switch is on: no orders will be sent" : "stop switch is off: trading again");
    }
    return halted;
  }

  private mayTrade(): boolean {
    return !this.stopped && !this.isHalted() && this.state !== null;
  }
}
