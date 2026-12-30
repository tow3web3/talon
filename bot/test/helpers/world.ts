import { UnknownOutcomeError, type Attempt, type Chain, type FeeRoute, type MarketState, type Run } from "../../src/live/chain";
import type { Payout, WalletHistory, WalletRecord } from "../../src/service/books";

export const WALLET = "BotWa11et";
export const SOL = 1_000_000_000;
export const FEE = 5_000;

/** One wallet on a pretend chain: its balance, its history, and the tokens trading from it. */
export class World implements WalletHistory {
  lamports = 0.13 * SOL;
  readonly records: (WalletRecord & { after: number })[] = [];
  /** How many more times the history hides its newest transaction (a node that lags). */
  lagging = 0;
  /** The node that serves the history cannot be reached. Orders still go through. */
  down = false;
  /** Called each time the history is asked for: lets something reach the wallet between two readings. */
  meanwhile: (() => void) | null = null;
  private n = 0;

  /** A transaction the wallet signed: an order of the bot's own. */
  move(lamports: number, accounts: string[], payouts: Payout[] = []): string {
    return this.write(lamports, { signed: true, accounts, payouts });
  }
  /** Someone else's transaction in which pump.fun pays the wallet a token's creator fees. It may name any account it likes. */
  payout(mint: string, lamports: number, naming: string[] = []): string {
    return this.write(lamports, { signed: false, accounts: naming, payouts: [{ mint, lamports }] });
  }
  /** Someone else's transfer to the wallet. It may name any account it likes. */
  deposit(lamports: number, naming: string[] = []): string {
    return this.write(lamports, { signed: false, accounts: naming, payouts: [] });
  }
  private write(lamports: number, rest: Pick<WalletRecord, "signed" | "accounts" | "payouts">): string {
    const signature = `sig-${++this.n}`;
    this.lamports += lamports;
    this.records.push({ signature, lamports, ...rest, accounts: [WALLET, ...rest.accounts], after: this.lamports });
    return signature;
  }

  async newest(): Promise<{ signature: string | null; lamports: number }> {
    const last = this.records.at(-1);
    return last ? { signature: last.signature, lamports: last.after } : { signature: null, lamports: this.lamports };
  }
  async since(cursor: string | null): Promise<string[]> {
    if (this.down) throw new Error("the node did not answer");
    this.meanwhile?.();
    const at = cursor === null ? -1 : this.records.findIndex((record) => record.signature === cursor);
    if (cursor !== null && at < 0) throw new Error("the node's history of the wallet does not reach back to the last transaction booked");
    const visible = this.lagging > 0 ? this.records.slice(0, -1) : this.records;
    if (this.lagging > 0) this.lagging--;
    return visible.slice(at + 1).map((record) => record.signature);
  }
  async record(signature: string): Promise<WalletRecord | null> {
    if (this.down) throw new Error("the node did not answer");
    return this.records.find((record) => record.signature === signature) ?? null;
  }
}

/** A token on that chain. Orders move the wallet exactly as a real one would. */
export class TokenChain implements Chain {
  readonly wallet = WALLET;
  feeRoute: FeeRoute = "shared";
  waiting = 0;
  tokens = 0;
  /** Makes the next order fail on-chain: the fee is paid, nothing else happens. */
  failNext = false;
  /** The next order is sent and its confirmation never comes back. `lands` says whether it reached the chain anyway. */
  loseNext: { lands: boolean } | null = null;
  calls: string[] = [];
  /** How many times the market was read. */
  reads = 0;
  /** An order being sent waits for this, like a transaction on its way to confirmation. */
  hold: Promise<void> | null = null;

  constructor(
    private readonly world: World,
    readonly mint: string,
  ) {}

  async observe(): Promise<MarketState | null> {
    this.reads++;
    return { phase: "curve", slot: 1, price: 0.001, solReserve: 100, tokenReserve: 100_000, walletSol: this.world.lamports / SOL, walletTokens: this.tokens };
  }
  async buy(sol: number, run: Run): Promise<Attempt> {
    return this.order("buy", run, { sol, tokens: sol / 0.001 }, -(sol * SOL + FEE), sol / 0.001);
  }
  async sell(tokens: number, run: Run): Promise<Attempt> {
    return this.order("sell", run, { sol: tokens * 0.001, tokens }, tokens * 0.001 * SOL - FEE, -tokens);
  }
  async claimable(): Promise<number> {
    return this.waiting / SOL;
  }
  async claim(run: Run): Promise<Attempt> {
    const waiting = this.waiting;
    // pump.fun records what it paid out, in the bot's own collection as in anyone's.
    const attempt = await this.order("claim", run, { sol: waiting / SOL, tokens: 0 }, waiting - FEE, 0, [{ mint: this.mint, lamports: waiting }]);
    if (run === "send" && attempt.change) this.waiting = 0;
    return attempt;
  }
  private async order(what: string, run: Run, quote: { sol: number; tokens: number }, lamports: number, tokens: number, payouts: Payout[] = []): Promise<Attempt> {
    this.calls.push(`${what}:${run}`);
    if (run === "build") return { quote, change: null };
    if (run === "simulate") return { quote, change: { sol: lamports / SOL, tokens } };
    if (this.hold) await this.hold;
    if (this.failNext) {
      this.failNext = false;
      this.world.move(-FEE, [this.mint]);
      return { quote, change: null, error: "the transaction failed on-chain" };
    }
    if (this.loseNext) {
      const { lands } = this.loseNext;
      this.loseNext = null;
      if (!lands) throw new UnknownOutcomeError("sig-never-landed");
      this.tokens += tokens;
      throw new UnknownOutcomeError(this.world.move(lamports, [this.mint], payouts));
    }
    const signature = this.world.move(lamports, [this.mint], payouts);
    this.tokens += tokens;
    return { quote, change: { sol: lamports / SOL, tokens, signature } };
  }
}
