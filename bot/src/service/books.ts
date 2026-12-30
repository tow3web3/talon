import { existsSync, readFileSync } from "node:fs";
import { writeSafely } from "./files";

/** Creator fees pump.fun paid to the wallet for one token, as pump.fun's own program reported it. */
export interface Payout {
  mint: string;
  lamports: number;
}

/** What one transaction did to the wallet, read from the chain's own record of it. */
export interface WalletRecord {
  signature: string;
  /** Lamports the wallet gained. Negative when it paid, network fee included. */
  lamports: number;
  /** True when the wallet signed the transaction: only the bot could have built it. */
  signed: boolean;
  /** Every address the transaction touched. */
  accounts: string[];
  /** The creator-fee payouts pump.fun made to the wallet in this transaction, token by token. */
  payouts: Payout[];
}

/** The wallet's transaction history, as the chain keeps it. */
export interface WalletHistory {
  /**
   * The wallet's most recent transaction and what the wallet held right after it.
   * A wallet with no history: no signature, and what it holds now.
   */
  newest(): Promise<{ signature: string | null; lamports: number }>;
  /**
   * Its transactions after `cursor`, oldest first. Null reads the whole history.
   * Throws when the history does not reach back to `cursor`: nothing may be read twice.
   */
  since(cursor: string | null): Promise<string[]>;
  /** Null while the node cannot return the transaction yet. */
  record(signature: string): Promise<WalletRecord | null>;
}

/** One change to the books. `mint` is null when the SOL belongs to no token (the house). */
export interface Movement {
  mint: string | null;
  lamports: number;
  signature: string;
  /** True for a transaction the wallet signed. */
  own: boolean;
  /** For SOL booked to the house: the token it was paid for, when that token is not connected yet. */
  heldFor?: string;
  /** For SOL booked to the house: pump.fun reported paying out more than arrived, so no token was credited. */
  unexplained?: boolean;
  /** For SOL booked to the house: the token whose creator fees it is the operator's cut of. */
  cutFrom?: string;
}

interface BooksFile {
  version: 2;
  wallet: string;
  /** The wallet's latest transaction when the books were opened. Nothing up to it is ever booked. Null: the wallet had none. */
  opening: string | null;
  /** The last transaction booked, or `opening` while none was. */
  cursor: string | null;
  house: number;
  tokens: Record<string, number>;
  /** Creator fees paid to the wallet for tokens that were not connected at the time, by token. They sit in the house until the token connects. */
  unclaimed: Record<string, number>;
  /** The last transactions booked, oldest first: none of them is ever booked again, whatever a node lists. */
  recent: string[];
  /** The operator's cut of each token's creator fees so far, by token. It is part of the house. */
  cut?: Record<string, number>;
}

/** How many tokens can have fees waiting for them. Past that, the smallest amount is given up to the house. */
const MAX_UNCLAIMED = 2_000;
const MAX_REMEMBERED = 500;
/** The operator's cut of a token's fees can never be all of them. */
const MAX_CUT_BPS = 5_000;
/** One reading books this many transactions at most, so a wallet flooded with them does not hold everything else up. */
const MAX_PER_READ = 200;
/**
 * Two nodes can list the transactions of one block in a different order. The node is
 * therefore asked to list from this many transactions before the last one booked, and
 * what was already booked is skipped: nothing is missed or read twice on that account.
 */
const OVERLAP = 20;

function remember(set: Set<string> | Map<string, string>, signature: string, value = ""): void {
  if (set instanceof Map) set.set(signature, value);
  else set.add(signature);
  if (set.size > MAX_REMEMBERED) set.delete(set.keys().next().value!);
}

/**
 * One wallet, many tokens: who owns which SOL.
 *
 * The wallet trades several tokens, and one token's creator fees must never pay for
 * another token's buys. Each token therefore has its own balance here, and that balance
 * is nothing more than the sum of what the wallet's own history did to it. Every
 * transaction is read from the chain and its exact SOL change is booked:
 *
 *   - A transaction the wallet signed is the bot's own. The bot builds one order for one
 *     token, so the whole change, network fee included, goes to the token whose accounts
 *     the transaction touches.
 *   - Anybody else's transaction can only add SOL, and what it names proves nothing: a
 *     stranger can list any account. Such SOL is a token's only when pump.fun's own
 *     program reported paying that token's creator fees to the wallet, and only for the
 *     amount it reported. Everything else belongs to the house.
 *
 * The house fronts network fees and is never spent on a buy.
 *
 * The operator may keep a cut of a token's creator fees: a rate set per token when it is
 * taken on. It is taken as the fees are booked, moves from the token to the house, and is
 * counted token by token.
 */
export class WalletBooks {
  /** Called for every change booked, in order. */
  onMovement?: (movement: Movement) => void;

  private readonly tracked = new Map<string, Set<string>>();
  /** The operator's cut of each tracked token's creator fees, in basis points. */
  private readonly rates = new Map<string, number>();
  /** The cut taken in each of the last transactions booked. */
  private readonly cuts = new Map<string, number>();
  private readonly seen: Set<string>;
  /** Orders the bot sent that the history has not shown yet, and the token each was sent for. */
  private readonly awaited = new Map<string, string>();
  /** Orders whose outcome the bot never learned, and the token each was sent for. They may never show. */
  private readonly unsure = new Map<string, string>();
  /** True when the last read went through to the wallet's newest transaction. */
  private complete = false;
  private syncing: Promise<Movement[]> | null = null;

  private constructor(
    readonly path: string,
    private readonly history: WalletHistory,
    private file: BooksFile,
  ) {
    this.seen = new Set(file.recent);
  }

  /**
   * Opens the books, or starts them. A wallet seen for the first time starts with all it
   * holds booked to the house, as of its latest transaction. With `mustExist`, missing
   * books are an error: tokens that already trade cannot be handed a fresh, empty account.
   */
  static async open(options: { path: string; wallet: string; history: WalletHistory; mustExist?: boolean }): Promise<WalletBooks> {
    const { path, wallet, history } = options;
    if (existsSync(path)) {
      let file: BooksFile;
      try {
        file = JSON.parse(readFileSync(path, "utf8")) as BooksFile;
      } catch {
        throw new Error(`${path} cannot be read. It says which token owns which SOL in the wallet: restore it from a copy, do not start without it.`);
      }
      if (file.version !== 2 || typeof file.house !== "number" || !file.tokens || !file.unclaimed || !Array.isArray(file.recent) || file.opening === undefined) throw new Error(`${path} is not a books file this version understands.`);
      if (file.wallet !== wallet) throw new Error(`${path} was kept for a different wallet (${file.wallet}).`);
      return new WalletBooks(path, history, file);
    }
    if (options.mustExist) {
      throw new Error(`${path} is missing, and it says which token owns which SOL in the wallet. Restore it from a copy. Starting without it would book everything the wallet holds to no token.`);
    }
    // The balance is taken from the same transaction the reading starts after, so nothing falls between the two.
    const start = await history.newest();
    const held = Math.round(start.lamports);
    const books = new WalletBooks(path, history, { version: 2, wallet, opening: start.signature, cursor: start.signature, house: held, tokens: {}, unclaimed: {}, recent: [] });
    books.save();
    return books;
  }

  /** A token's own SOL, in lamports. Slightly negative when a failed order's fee is all it has booked. */
  balance(mint: string): number {
    return this.file.tokens[mint] ?? 0;
  }

  /** SOL in the wallet that belongs to no token. */
  get house(): number {
    return this.file.house;
  }

  /** What the wallet should hold if the books are complete. */
  total(): number {
    return Object.values(this.file.tokens).reduce((sum, lamports) => sum + lamports, this.file.house);
  }

  /** How far the wallet is from the books, in lamports. Negative: the wallet holds less than the books say. */
  gap(walletLamports: number): number {
    return walletLamports - this.total();
  }

  /**
   * True when the books have read the wallet's history to its end and every order the
   * bot sent is in them. While false, a token's balance may be out of date.
   */
  get current(): boolean {
    return this.complete && this.awaited.size === 0;
  }

  /**
   * What is left of the house once the fees held for tokens that are not connected are set
   * aside and the connected tokens' debts are fronted. Negative: the wallet holds less than
   * the tokens are owed between them, and one token's buy would be paid with another's SOL.
   */
  get spare(): number {
    let spare = this.file.house;
    for (const lamports of Object.values(this.file.unclaimed)) spare -= lamports;
    for (const lamports of Object.values(this.file.tokens)) if (lamports < 0) spare += lamports;
    return spare;
  }

  /**
   * Starts booking a token. `accounts` are the addresses only that token's orders touch:
   * they tell the bot's own transactions apart. `cutBps` is the operator's cut of the
   * token's creator fees, in basis points. Creator fees pump.fun paid to the wallet for
   * this token before it was known move from the house to the token, less that cut.
   * Returns how much moved.
   */
  track(mint: string, accounts: string[], cutBps = 0): number {
    this.tracked.set(mint, new Set(accounts.filter((account) => account && account !== this.file.wallet)));
    this.rates.set(mint, Number.isFinite(cutBps) ? Math.min(MAX_CUT_BPS, Math.max(0, Math.floor(cutBps))) : 0);
    this.file.tokens[mint] ??= 0;
    const waiting = this.file.unclaimed[mint] ?? 0;
    let moved = 0;
    if (waiting) {
      delete this.file.unclaimed[mint];
      moved = waiting - this.cut(mint, waiting);
      this.file.house -= moved;
      this.file.tokens[mint]! += moved;
    }
    this.save();
    return moved;
  }

  /** The operator's cut of a token's creator fees so far, in lamports. */
  cutTaken(mint: string): number {
    return this.file.cut?.[mint] ?? 0;
  }

  /** The cut taken in one transaction, among the last ones booked. */
  cutIn(signature: string): number {
    return this.cuts.get(signature) ?? 0;
  }

  /**
   * An order the bot just sent for `mint`. Until the history shows it, the books are behind
   * the wallet; when it does, its whole change is that token's, whatever accounts it touched.
   */
  expect(signature: string, mint: string): void {
    if (!this.seen.has(signature)) this.awaited.set(signature, mint);
  }

  /**
   * An order sent for `mint` whose outcome the bot never learned. It may never reach the
   * chain, so nothing waits for it; if it does show, its change is that token's.
   */
  maybe(signature: string, mint: string): void {
    if (!this.seen.has(signature)) remember(this.unsure, signature, mint);
  }

  /** True once a transaction has been read into the books (since this process started). */
  hasRead(signature: string): boolean {
    return this.seen.has(signature);
  }

  /**
   * The operator's last resort when the wallet and the books stay apart with the whole
   * history read: the difference is booked to the house, so no token gains or loses by it.
   * Refused while the books are not current, and when the house cannot cover a shortfall.
   * Returns what was booked.
   */
  settle(walletLamports: number): number {
    if (!this.current) throw new Error("the wallet's history has not been read to its end, so the difference cannot be measured yet");
    const held = Math.round(walletLamports);
    const gap = this.gap(held);
    if (!gap) return 0;
    // Fees held for a token that is not connected yet are not the house's to lose.
    if (this.spare + gap < 0) throw new Error(`the wallet holds ${-gap} lamports less than the books say, more than the ${Math.max(0, this.spare)} that belong to no token. Some token's SOL is missing: find out where it went before trading again.`);
    this.file.house += gap;
    this.save();
    return gap;
  }

  /** Reads the wallet's new transactions and books each one. Returns what changed. Throws when the history cannot be read. */
  sync(): Promise<Movement[]> {
    this.syncing ??= this.read().finally(() => {
      this.syncing = null;
    });
    return this.syncing;
  }

  private async read(): Promise<Movement[]> {
    const movements: Movement[] = [];
    const before = this.file.cursor;
    let complete = false;
    let failure: unknown;
    try {
      const booked = [...this.seen];
      const from = booked.length > OVERLAP ? booked[booked.length - 1 - OVERLAP]! : this.file.opening;
      const signatures = await this.history.since(from);
      let reachedTheEnd = true;
      let read = 0;
      for (const signature of signatures) {
        // Never twice, whatever the history returns: two nodes can list the transactions of
        // one block in a different order, and the place the reading resumes from stays put.
        if (this.seen.has(signature)) continue;
        if (read >= MAX_PER_READ) {
          reachedTheEnd = false;
          break;
        }
        const record = await this.history.record(signature);
        // Not readable yet: stop here, and take it up again from this transaction next time.
        if (!record) {
          reachedTheEnd = false;
          break;
        }
        read++;
        movements.push(...this.book(record));
        remember(this.seen, signature);
        this.file.cursor = signature;
        this.awaited.delete(signature);
        this.unsure.delete(signature);
      }
      complete = reachedTheEnd;
    } catch (error) {
      failure = error;
    }
    // What was read before a failure is booked and stays booked: it is saved and reported first.
    this.complete = complete;
    if (this.file.cursor !== before) this.save();
    for (const movement of movements) this.onMovement?.(movement);
    if (failure) throw failure;
    return movements;
  }

  private book(record: WalletRecord): Movement[] {
    const lamports = Math.round(record.lamports);
    if (!lamports) return [];
    const { signature } = record;

    if (record.signed) {
      // The token that sent the order says so itself. Only an order whose result never came
      // back (it failed, or the bot stopped before hearing of it) is told by what it touched.
      const owners = this.owners(record.accounts);
      const mint = this.awaited.get(signature) ?? this.unsure.get(signature) ?? (owners.length === 1 ? owners[0] : undefined);
      if (mint !== undefined) {
        // A fee collection the bot sent itself: the cut is on what it brought in, network fee paid.
        const fees = record.payouts.reduce((sum, payout) => (payout.mint === mint && payout.lamports > 0 ? sum + Math.round(payout.lamports) : sum), 0);
        const cut = this.cut(mint, Math.min(fees, lamports), signature);
        this.file.tokens[mint] = this.balance(mint) + lamports - cut;
        if (!cut) return [{ mint, lamports, signature, own: true }];
        this.file.house += cut;
        return [
          { mint, lamports: lamports - cut, signature, own: true },
          { mint: null, lamports: cut, signature, own: true, cutFrom: mint },
        ];
      }
      // No token, or more than one: a transfer made by hand from the wallet.
      this.file.house += lamports;
      return [{ mint: null, lamports, signature, own: true }];
    }

    const movements: Movement[] = [];
    const due = new Map<string, number>();
    let reported = 0;
    for (const payout of record.payouts) {
      const amount = Math.round(payout.lamports);
      if (amount <= 0) continue;
      due.set(payout.mint, (due.get(payout.mint) ?? 0) + amount);
      reported += amount;
    }
    // A payout in SOL reaches the wallet in full, so the wallet gained at least what was
    // reported. When it gained less, the reports are not what this code takes them for:
    // no token is credited on a guess.
    if (reported > lamports) {
      this.file.house += lamports;
      return [{ mint: null, lamports, signature, own: false, unexplained: true }];
    }
    let rest = lamports;
    for (const [mint, amount] of due) {
      rest -= amount;
      if (this.tracked.has(mint)) {
        const cut = this.cut(mint, amount, signature);
        this.file.tokens[mint] = this.balance(mint) + amount - cut;
        movements.push({ mint, lamports: amount - cut, signature, own: false });
        if (cut) {
          this.file.house += cut;
          movements.push({ mint: null, lamports: cut, signature, own: false, cutFrom: mint });
        }
      } else {
        this.file.house += amount;
        this.keep(mint, amount);
        movements.push({ mint: null, lamports: amount, signature, own: false, heldFor: mint });
      }
    }
    if (rest) {
      this.file.house += rest;
      movements.push({ mint: null, lamports: rest, signature, own: false });
    }
    return movements;
  }

  /**
   * The operator's cut of `fees` lamports of a token's creator fees, rounded down, and
   * counted for that token. The caller moves it to the house.
   */
  private cut(mint: string, fees: number, signature?: string): number {
    const cut = Math.floor((Math.max(0, fees) * (this.rates.get(mint) ?? 0)) / 10_000);
    if (!cut) return 0;
    const taken = (this.file.cut ??= {});
    taken[mint] = (taken[mint] ?? 0) + cut;
    if (signature) {
      this.cuts.set(signature, (this.cuts.get(signature) ?? 0) + cut);
      if (this.cuts.size > MAX_REMEMBERED) this.cuts.delete(this.cuts.keys().next().value!);
    }
    return cut;
  }

  /** Sets fees aside, inside the house, for a token that is not connected. */
  private keep(mint: string, lamports: number): void {
    const unclaimed = this.file.unclaimed;
    unclaimed[mint] = (unclaimed[mint] ?? 0) + lamports;
    const mints = Object.keys(unclaimed);
    if (mints.length <= MAX_UNCLAIMED) return;
    // Too many to remember: the smallest goes, so filling the list costs more than it is worth.
    delete unclaimed[mints.reduce((least, candidate) => (unclaimed[candidate]! < unclaimed[least]! ? candidate : least))];
  }

  /** The tracked tokens whose accounts appear among these. */
  private owners(accounts: string[]): string[] {
    const found: string[] = [];
    for (const [mint, keys] of this.tracked) {
      if (accounts.some((account) => keys.has(account))) found.push(mint);
    }
    return found;
  }

  private save(): void {
    this.file.recent = [...this.seen];
    writeSafely(this.path, JSON.stringify(this.file));
  }
}
