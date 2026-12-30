import type { Execution } from "../core/types";

/** What the chain says about the token's market and the bot's wallet, read in one go. */
export interface MarketState {
  /** `curve` while the token trades on its pump.fun bonding curve, `pool` once it has graduated. */
  phase: "curve" | "pool";
  /** Slot the reading was taken at. */
  slot: number;
  /** SOL per token. */
  price: number;
  /** The reserves that set the price, in SOL and whole tokens (virtual reserves included). */
  solReserve: number;
  tokenReserve: number;
  walletSol: number;
  walletTokens: number;
}

/**
 * How far an order goes:
 *   build     price it and build the transaction, nothing leaves this machine
 *   simulate  also ask the network what the transaction would do, without sending it
 *   send      sign it, send it, wait for it to confirm
 */
export type Run = "build" | "simulate" | "send";

/** The change a transaction made (or would make) to the wallet. Negative means spent. */
export interface WalletChange {
  sol: number;
  tokens: number;
  /**
   * The part of the SOL spent that went into accounts the transaction opened: deposits the
   * network asks for, not a price paid. Known only from a confirmed transaction's record.
   */
  deposit?: number;
  /** Present only when the transaction was really sent. */
  signature?: string;
}

export interface Attempt {
  /** What the on-chain pricing rules say the order should do, at the moment it was built. */
  quote: Execution;
  /** What it did (send) or would do (simulate). Null for `build`, and when it did not go through. */
  change: WalletChange | null;
  /** Why it did not go through. */
  error?: string;
}

/** Who can collect the token's creator fees, seen from the bot's wallet. */
export type FeeRoute =
  /** The wallet is the token's creator: it collects the fees itself. */
  | "creator"
  /** Fees are split by a pump.fun sharing config that lists the wallet. */
  | "shared"
  /** The fees go somewhere else. The bot can only trade what is sent to its wallet. */
  | "none";

/**
 * Everything the bot needs from the blockchain. One real implementation (pump.fun on
 * Solana) and a scripted one in the tests, so the venue's logic is checked without a network.
 */
export interface Chain {
  /** The bot's wallet address. */
  readonly wallet: string;
  readonly feeRoute: FeeRoute;
  /** Null while there is no market to trade on (between graduation and the pool opening). */
  observe(): Promise<MarketState | null>;
  /** Spends at most `sol`, slippage allowance included. */
  buy(sol: number, run: Run): Promise<Attempt>;
  sell(tokens: number, run: Run): Promise<Attempt>;
  /** Creator fees waiting to be collected for this wallet, in SOL. */
  claimable(): Promise<number>;
  /** Collects them. `change.sol` is what reached the wallet, net of the network fee. */
  claim(run: Run): Promise<Attempt>;
}

/**
 * Thrown when a transaction was sent and either its fate, or what it did to the wallet,
 * could not be established. The books can no longer be trusted, so trading must stop.
 */
/** A token this bot cannot trade, said in words fit for the token's creator. Anything else thrown while reading a token is a breakdown. */
export class UntradableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UntradableError";
  }
}

export class UnknownOutcomeError extends Error {
  constructor(
    readonly signature: string,
    what = "Could not establish whether it went through",
  ) {
    super(`Transaction ${signature}: ${what.charAt(0).toLowerCase()}${what.slice(1)}`);
    this.name = "UnknownOutcomeError";
  }
}
