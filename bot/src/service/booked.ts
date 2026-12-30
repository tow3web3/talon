import { LAMPORTS_PER_SOL } from "@solana/web3.js";
import { UnknownOutcomeError, type Attempt, type Chain, type FeeRoute, type MarketState, type Run } from "../live/chain";
import type { WalletBooks } from "./books";

/** With the wallet and the books apart and nothing new to read, the history is asked again at most this often. */
const RESYNC_EVERY_MS = 10_000;
/** A transaction just confirmed can take a moment to show in the wallet's history. */
const OWN_READ_TRIES = 12;
const OWN_READ_WAIT_MS = 750;
/** What a buy can cost on top of its size: the network fee and, the first time, the deposits for the token's accounts. */
const BUY_OVERHEAD_LAMPORTS = 5_000_000;

/**
 * One token's view of a wallet it shares with other tokens. The market, the orders and
 * the fee collection are the real chain's. The SOL it reports is the token's own share
 * of the wallet, from the books, and a buy is refused here, whatever asked for it, when
 * it is larger than that share or when the books are not known to be up to date.
 */
export class BookedChain implements Chain {
  /**
   * True while the books cannot be trusted: the history was not read to its end, an order
   * the bot sent is not in them yet, or the wallet holds less than they add up to. Nobody
   * buys until that is settled.
   */
  behind = true;
  private lastSyncAt = Number.NEGATIVE_INFINITY;
  /** What the wallet held when the history was last read because of a difference. */
  private lastSyncLamports = -1;

  constructor(
    private readonly inner: Chain,
    private readonly mint: string,
    private readonly books: WalletBooks,
    private readonly now: () => number = Date.now,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((done) => setTimeout(done, ms)),
  ) {}

  get wallet(): string {
    return this.inner.wallet;
  }

  get feeRoute(): FeeRoute {
    return this.inner.feeRoute;
  }

  async observe(): Promise<MarketState | null> {
    let state = await this.inner.observe();
    if (!state) return null;
    const lamportsOf = (reading: MarketState) => Math.round(reading.walletSol * LAMPORTS_PER_SOL);
    let held = lamportsOf(state);

    // The wallet's real balance comes with every reading. When it is not exactly what the
    // books add up to, something happened that they have not read (a payout someone else
    // triggered, a deposit, an order of the bot's own): the history is read before this
    // token's share is reported. A balance that moved is read at once; one that stays
    // apart from the books is not asked about at every reading.
    let readable = true;
    if (!(this.books.current && this.books.gap(held) === 0) && (held !== this.lastSyncLamports || this.now() - this.lastSyncAt >= RESYNC_EVERY_MS)) {
      this.lastSyncLamports = held;
      await this.sync();
      // The balance is looked at again after the history, so that it is never the older of
      // the two: what it then shows on top of the books can only have arrived since.
      const again = await this.inner.observe().catch(() => null);
      if (again) {
        state = again;
        held = lamportsOf(again);
      } else {
        readable = false;
      }
    }
    // Level: the whole history is read, every order sent is in it, and the wallet holds at
    // least what the books add up to. SOL that arrived after the last reading is no token's
    // yet and holds nothing back; a wallet that holds less than the books say stops every buy.
    this.behind = !(readable && this.books.current && this.books.gap(held) >= 0);
    return { ...state, walletSol: this.sol() };
  }

  async buy(sol: number, run: Run): Promise<Attempt> {
    if (run === "send") {
      if (this.behind || !this.books.current) return refused("the books are not level with the wallet yet, so no buy is sent until they are");
      if (this.books.spare < 0) return refused("the wallet holds less than the tokens are owed between them, so no buy is sent until SOL is added to it");
      if (Math.ceil(sol * LAMPORTS_PER_SOL) + BUY_OVERHEAD_LAMPORTS > this.books.balance(this.mint)) return refused("the order is larger than this token's own SOL in the wallet");
    }
    return this.booked(run, () => this.inner.buy(sol, run));
  }

  sell(tokens: number, run: Run): Promise<Attempt> {
    return this.booked(run, () => this.inner.sell(tokens, run));
  }

  claimable(): Promise<number> {
    return this.inner.claimable();
  }

  async claim(run: Run): Promise<Attempt> {
    const attempt = await this.booked(run, () => this.inner.claim(run));
    // The operator's cut of what was collected went to the house: the token is told what it kept.
    const cut = attempt.change?.signature ? this.books.cutIn(attempt.change.signature) : 0;
    return cut && attempt.change ? { ...attempt, change: { ...attempt.change, sol: attempt.change.sol - cut / LAMPORTS_PER_SOL } } : attempt;
  }

  /** This token's own SOL in the wallet. Never negative: a token cannot spend what it owes. */
  private sol(): number {
    return Math.max(0, this.books.balance(this.mint)) / LAMPORTS_PER_SOL;
  }

  /** Runs an order and, when it was really sent, reads it into the books before anything else happens. */
  private async booked(run: Run, order: () => Promise<Attempt>): Promise<Attempt> {
    if (run !== "send") return order();
    let signature: string | undefined;
    try {
      const attempt = await order();
      signature = attempt.change?.signature;
      return attempt;
    } catch (error) {
      // Sent, and never heard of again. If it does reach the chain, it is this token's.
      if (error instanceof UnknownOutcomeError) this.books.maybe(error.signature, this.mint);
      throw error;
    } finally {
      // Until the history shows this order, every balance in the books may be stale: the
      // books say so themselves, and no token buys in the meantime.
      if (signature) this.books.expect(signature, this.mint);
      // Sent or failed, it may have cost a fee: the chain's record of it is what gets booked.
      await this.sync();
      for (let tries = 1; signature && !this.books.hasRead(signature) && tries < OWN_READ_TRIES; tries++) {
        await this.sleep(OWN_READ_WAIT_MS);
        await this.sync();
      }
      // An order that is in the books leaves them as level as they were. Anything else (it
      // failed and may have cost a fee, or the history does not show it yet) puts them behind.
      // Only a reading of the wallet's real balance, in `observe`, can say they are level again.
      if (!(signature !== undefined && this.books.current && this.books.hasRead(signature))) this.behind = true;
    }
  }

  private async sync(): Promise<void> {
    this.lastSyncAt = this.now();
    try {
      await this.books.sync();
    } catch {
      // The history could not be read right now. The books know they are not current, and with that the caution above holds.
    }
  }
}

function refused(error: string): Attempt {
  return { quote: { sol: 0, tokens: 0 }, change: null, error };
}
