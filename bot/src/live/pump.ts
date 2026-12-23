import {
  OnlinePumpSdk,
  PUMP_SDK,
  bondingCurvePda,
  canonicalPumpPoolPda,
  getBuyTokenAmountFromSolAmount,
  getSellSolAmountFromTokenAmount,
  hasCoinCreatorMigratedToSharingConfig,
  isSharingConfigEditable,
  isSolLikeQuoteMint,
  type BondingCurve,
  type FeeConfig,
  type Global,
} from "@pump-fun/pump-sdk";
import { OnlinePumpAmmSdk, PUMP_AMM_SDK, buyQuoteInput, sellBaseInput, type Pool } from "@pump-fun/pump-sdk/swap";
import { AccountLayout, TOKEN_2022_PROGRAM_ID, TOKEN_PROGRAM_ID, getAssociatedTokenAddressSync, unpackAccount, unpackMint } from "@solana/spl-token";
import {
  ComputeBudgetProgram,
  LAMPORTS_PER_SOL,
  PublicKey,
  TransactionMessage,
  VersionedTransaction,
  type AddressLookupTableAccount,
  type Connection,
  type Keypair,
  type TransactionInstruction,
} from "@solana/web3.js";
import BN from "bn.js";
import bs58 from "bs58";
import type { Execution } from "../core/types";
import { UnknownOutcomeError, type Attempt, type Chain, type FeeRoute, type MarketState, type Run, type WalletChange } from "./chain";

export interface PumpOptions {
  connection: Connection;
  /** The token. */
  mint: PublicKey;
  /** The bot's wallet. */
  owner: PublicKey;
  /** The wallet's key. Only needed to send: a rehearsal runs without it. */
  signer?: Keypair;
  /** How far the price may move against an order before it is refused, in percent. */
  slippagePct: number;
  /** Priority fee, in micro-lamports per compute unit. */
  priorityMicroLamports: number;
}

const CONFIG_TTL_MS = 5 * 60_000;
const MAX_UNITS = 1_400_000;
const CONFIRM_TIMEOUT_MS = 150_000;
/** pump.fun's address lookup table: the accounts its orders name most, at one byte each instead of 32. */
export const PUMP_LOOKUP_TABLE = new PublicKey("7mFD2mUtRS65XstiSAvCJuYmdesZoQwCwRJhq1p3eRMe");
/** The network refuses any transaction longer than this many bytes. */
export const MAX_TRANSACTION_BYTES = 1232;
const TOO_LONG = "the transaction names too many accounts to fit in one, even with pump.fun's address table";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const asNumber = (value: BN | bigint) => Number(value.toString());

/**
 * pump.fun on Solana, through pump.fun's own SDK: the bonding curve before the token
 * graduates, its PumpSwap pool after. Every amount an order may cost is capped up front,
 * and every transaction is simulated before it is signed.
 */
export class PumpChain implements Chain {
  readonly wallet: string;
  feeRoute: FeeRoute = "none";
  /** The wallet's share of the creator fees under a sharing config, in basis points. */
  shareBps = 0;
  /** The token's fee-sharing setup, when it has one. pump.fun accepts one change to a split, then locks it. */
  sharing: { locked: boolean } | null = null;
  phase: MarketState["phase"] | "migrating" = "curve";
  creator = "";

  private readonly connection: Connection;
  private readonly mint: PublicKey;
  private readonly owner: PublicKey;
  private readonly signer?: Keypair;
  private readonly slippagePct: number;
  private readonly priorityMicroLamports: number;
  private readonly pump: OnlinePumpSdk;
  private readonly amm: OnlinePumpAmmSdk;
  private readonly curveKey: PublicKey;
  private readonly poolKey: PublicKey;

  private tokenProgram: PublicKey = TOKEN_PROGRAM_ID;
  private tokenAccount!: PublicKey;
  private scale = 1e6;
  private supply: BN | null = null;
  private curve: BondingCurve | null = null;
  private pool: Pool | null = null;
  private vaults: { base: PublicKey; quote: PublicKey } | null = null;
  private config: { global: Global; feeConfig: FeeConfig; at: number } | null = null;
  private table: AddressLookupTableAccount | null = null;
  /** Readings must be at least as recent as the bot's own last transaction. */
  private minSlot = 0;

  private constructor(options: PumpOptions) {
    this.connection = options.connection;
    this.mint = options.mint;
    this.owner = options.owner;
    this.signer = options.signer;
    this.slippagePct = options.slippagePct;
    this.priorityMicroLamports = options.priorityMicroLamports;
    this.wallet = options.owner.toBase58();
    this.pump = new OnlinePumpSdk(options.connection);
    this.amm = new OnlinePumpAmmSdk(options.connection);
    this.curveKey = bondingCurvePda(options.mint);
    this.poolKey = canonicalPumpPoolPda(options.mint);
  }

  /** Reads the token once and refuses anything this bot cannot trade safely. */
  static async open(options: PumpOptions): Promise<PumpChain> {
    if (options.signer && !options.signer.publicKey.equals(options.owner)) throw new Error("The key file does not belong to the wallet address given.");
    const chain = new PumpChain(options);
    const { connection, mint, owner } = options;

    const [mintInfo, curveInfo, poolInfo] = await connection.getMultipleAccountsInfo([mint, chain.curveKey, chain.poolKey], "confirmed");
    if (!mintInfo) throw new Error(`No token with the address ${mint.toBase58()} on this network.`);
    if (!mintInfo.owner.equals(TOKEN_PROGRAM_ID) && !mintInfo.owner.equals(TOKEN_2022_PROGRAM_ID)) throw new Error("That address is not a token.");
    chain.tokenProgram = mintInfo.owner;
    chain.scale = 10 ** unpackMint(mint, mintInfo, mintInfo.owner).decimals;
    chain.tokenAccount = getAssociatedTokenAddressSync(mint, owner, true, mintInfo.owner);

    const curve = curveInfo ? PUMP_SDK.decodeBondingCurveNullable(curveInfo) : null;
    if (!curve) throw new Error("That token was not launched on pump.fun: it has no bonding curve.");
    if (!isSolLikeQuoteMint(curve.quoteMint)) throw new Error("That token is priced in something other than SOL. Only SOL-priced tokens are supported.");

    // Fees follow the pool's own creator once the token has graduated.
    const pool = curve.complete && poolInfo ? PUMP_AMM_SDK.decodePool(poolInfo) : null;
    const creator = pool ? pool.coinCreator : curve.creator;
    chain.creator = creator.toBase58();
    if (creator.equals(owner)) {
      chain.feeRoute = "creator";
    } else if (hasCoinCreatorMigratedToSharingConfig({ mint, creator })) {
      const sharingInfo = await connection.getAccountInfo(creator, "confirmed");
      const sharingConfig = sharingInfo ? PUMP_SDK.decodeSharingConfig(sharingInfo) : null;
      if (sharingConfig) chain.sharing = { locked: !isSharingConfigEditable({ sharingConfig }) };
      const share = sharingConfig?.shareholders.find((holder) => holder.address.equals(owner));
      if (share) {
        chain.feeRoute = "shared";
        chain.shareBps = share.shareBps;
      }
    }
    return chain;
  }

  async observe(): Promise<MarketState | null> {
    const keys = [this.curveKey, this.poolKey, this.owner, this.tokenAccount, this.mint];
    if (this.vaults) keys.push(this.vaults.base, this.vaults.quote);
    const { context, value } = await this.connection.getMultipleAccountsInfoAndContext(keys, {
      commitment: "confirmed",
      minContextSlot: this.minSlot || undefined,
    });
    const [curveInfo, poolInfo, ownerInfo, tokenInfo, mintInfo] = value;
    let [baseInfo, quoteInfo] = value.slice(5);

    if (mintInfo) this.supply = new BN(unpackMint(this.mint, mintInfo, this.tokenProgram).supply.toString());
    const held = {
      slot: context.slot,
      walletSol: (ownerInfo?.lamports ?? 0) / LAMPORTS_PER_SOL,
      walletTokens: tokenInfo ? asNumber(unpackAccount(this.tokenAccount, tokenInfo, this.tokenProgram).amount) / this.scale : 0,
    };

    this.curve = curveInfo ? PUMP_SDK.decodeBondingCurveNullable(curveInfo) : null;
    if (this.curve && !this.curve.complete) {
      if (this.curve.virtualTokenReserves.isZero()) return null;
      this.phase = "curve";
      const solReserve = asNumber(this.curve.virtualQuoteReserves) / LAMPORTS_PER_SOL;
      const tokenReserve = asNumber(this.curve.virtualTokenReserves) / this.scale;
      return { phase: "curve", ...held, price: solReserve / tokenReserve, solReserve, tokenReserve };
    }

    // Graduated. Until pump.fun has opened the pool there is nothing to trade on.
    this.pool = poolInfo ? PUMP_AMM_SDK.decodePool(poolInfo) : null;
    if (!this.pool) {
      this.phase = "migrating";
      return null;
    }
    if (!this.vaults) {
      this.vaults = { base: this.pool.poolBaseTokenAccount, quote: this.pool.poolQuoteTokenAccount };
      [baseInfo, quoteInfo] = await this.connection.getMultipleAccountsInfo([this.vaults.base, this.vaults.quote], "confirmed");
    }
    if (!baseInfo || !quoteInfo) return null;
    const base = unpackAccount(this.vaults.base, baseInfo, baseInfo.owner).amount;
    const quote = unpackAccount(this.vaults.quote, quoteInfo, quoteInfo.owner).amount;
    if (base === 0n) return null;

    this.phase = "pool";
    // The pool prices off its SOL vault plus a virtual reserve, exactly as pump.fun's own quotes do.
    const solReserve = (asNumber(quote) + asNumber(this.pool.virtualQuoteReserves)) / LAMPORTS_PER_SOL;
    const tokenReserve = asNumber(base) / this.scale;
    return { phase: "pool", ...held, price: solReserve / tokenReserve, solReserve, tokenReserve };
  }

  async buy(sol: number, run: Run): Promise<Attempt> {
    const order = await this.buildBuy(sol);
    if (!(order.quote.tokens > 0)) return { quote: order.quote, change: null, error: "the order is too small to buy anything" };
    return this.execute(order.quote, order.instructions, run);
  }

  async sell(tokens: number, run: Run): Promise<Attempt> {
    const order = await this.buildSell(tokens);
    if (!(order.quote.sol > 0)) return { quote: order.quote, change: null, error: "the order is too small to sell" };
    return this.execute(order.quote, order.instructions, run);
  }

  /**
   * A buy and the matching sell in one transaction, simulated only. It shows that both
   * kinds of order are accepted by the network for this wallet before it holds any token.
   * `change.sol` is what the round trip would cost.
   */
  async roundTrip(sol: number): Promise<Attempt> {
    const buy = await this.buildBuy(sol);
    const sell = await this.buildSell(buy.quote.tokens);
    return this.execute(buy.quote, [...buy.instructions, ...sell.instructions], "simulate");
  }

  private async buildBuy(sol: number): Promise<{ quote: Execution; instructions: TransactionInstruction[] }> {
    // Shrink the order by the slippage allowance, so the most it can cost is the budget itself.
    const tenths = Math.floor(this.slippagePct * 10);
    const spend = new BN(Math.floor(sol * LAMPORTS_PER_SOL)).muln(1000).divn(1000 + tenths);

    let tokens: BN;
    let instructions: TransactionInstruction[];
    if (this.phase === "pool") {
      const state = await this.amm.swapSolanaState(this.poolKey, this.owner);
      tokens = buyQuoteInput({ quote: spend, slippage: this.slippagePct, ...poolPricing(state) }).base;
      instructions = await PUMP_AMM_SDK.buyQuoteInput(state, spend, this.slippagePct);
    } else {
      const { global, feeConfig } = await this.protocol();
      const state = await this.pump.fetchBuyState(this.mint, this.owner, this.tokenProgram);
      tokens = getBuyTokenAmountFromSolAmount({
        global,
        feeConfig,
        mintSupply: this.supply ?? state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount: spend,
        quoteMint: state.quoteMint,
      });
      instructions = await PUMP_SDK.buyInstructions({
        global,
        bondingCurveAccountInfo: state.bondingCurveAccountInfo,
        bondingCurve: state.bondingCurve,
        associatedUserAccountInfo: state.associatedUserAccountInfo,
        mint: this.mint,
        user: this.owner,
        amount: tokens,
        solAmount: spend,
        slippage: this.slippagePct,
        tokenProgram: this.tokenProgram,
      });
    }

    return { quote: { sol: asNumber(spend) / LAMPORTS_PER_SOL, tokens: asNumber(tokens) / this.scale }, instructions };
  }

  private async buildSell(tokens: number): Promise<{ quote: Execution; instructions: TransactionInstruction[] }> {
    const amount = new BN(Math.floor(tokens * this.scale));

    let lamports: BN;
    let instructions: TransactionInstruction[];
    if (this.phase === "pool") {
      const state = await this.amm.swapSolanaState(this.poolKey, this.owner);
      const pricing = { ...poolPricing(state), feeBucketsTotal: state.pool.protocolFees.add(state.pool.creatorFees) };
      lamports = sellBaseInput({ base: amount, slippage: this.slippagePct, ...pricing }).uiQuote;
      instructions = await PUMP_AMM_SDK.sellBaseInput(state, amount, this.slippagePct);
    } else {
      const { global, feeConfig } = await this.protocol();
      // The buy-side read carries everything a sell needs, and unlike the sell-side one it
      // does not require the wallet to hold the token yet (a rehearsal sells pretend tokens).
      const state = await this.pump.fetchBuyState(this.mint, this.owner, this.tokenProgram);
      lamports = getSellSolAmountFromTokenAmount({
        global,
        feeConfig,
        mintSupply: this.supply ?? state.bondingCurve.tokenTotalSupply,
        bondingCurve: state.bondingCurve,
        amount,
      });
      instructions = await PUMP_SDK.sellInstructions({
        global,
        bondingCurveAccountInfo: state.bondingCurveAccountInfo,
        bondingCurve: state.bondingCurve,
        mint: this.mint,
        user: this.owner,
        amount,
        solAmount: lamports,
        slippage: this.slippagePct,
        tokenProgram: this.tokenProgram,
        mayhemMode: state.bondingCurve.isMayhemMode,
        cashback: state.bondingCurve.isCashbackCoin,
      });
    }

    return { quote: { sol: asNumber(lamports) / LAMPORTS_PER_SOL, tokens: asNumber(amount) / this.scale }, instructions };
  }

  async claimable(): Promise<number> {
    if (this.feeRoute === "creator") {
      const collected = await this.pump.getCreatorVaultBalanceBothPrograms(this.owner);
      return asNumber(collected.add(this.unsweptCurve()).add(this.unsweptPool())) / LAMPORTS_PER_SOL;
    }
    if (this.feeRoute === "shared") {
      const fees = await this.pump.getMinimumDistributableFee(this.mint);
      return fees.canDistribute ? ((asNumber(fees.distributableFees) / LAMPORTS_PER_SOL) * this.shareBps) / 10_000 : 0;
    }
    return 0;
  }

  async claim(run: Run): Promise<Attempt> {
    const quote = { sol: await this.claimable(), tokens: 0 };
    let instructions: TransactionInstruction[];
    if (this.feeRoute === "creator") {
      instructions = [];
      // Fees left on the curve or in the pool by other traders only reach the vault once swept.
      if (this.curve && this.unsweptCurve().gtn(0)) {
        instructions.push(await PUMP_SDK.sweepCreatorFeeInstruction({ payer: this.owner, mint: this.mint, creator: this.curve.creator, quoteMint: this.curve.quoteMint }));
      }
      if (this.unsweptPool().gtn(0)) instructions.push(await this.amm.sweepCreatorFeeInstruction(this.poolKey, this.owner));
      instructions.push(...(await this.pump.collectCoinCreatorFeeInstructions(this.owner)));
    } else if (this.feeRoute === "shared") {
      instructions = (await this.pump.buildDistributeCreatorFeesInstructions(this.mint, { payer: this.owner })).instructions;
    } else {
      return { quote, change: null, error: "this wallet is not entitled to the token's creator fees" };
    }
    return this.execute(quote, instructions, run);
  }

  private unsweptCurve(): BN {
    return this.curve && this.curve.creator.equals(this.owner) ? this.curve.creatorFee : new BN(0);
  }

  private unsweptPool(): BN {
    return this.pool && this.pool.coinCreator.equals(this.owner) ? this.pool.creatorFees : new BN(0);
  }

  /** pump.fun's global settings and fee schedule change rarely: read them every few minutes. */
  private async protocol(): Promise<{ global: Global; feeConfig: FeeConfig }> {
    if (!this.config || Date.now() - this.config.at > CONFIG_TTL_MS) {
      const [global, feeConfig] = await Promise.all([this.pump.fetchGlobal(), this.pump.fetchFeeConfig()]);
      this.config = { global, feeConfig, at: Date.now() };
    }
    return this.config;
  }

  private async holdings(minContextSlot?: number): Promise<{ lamports: number; tokens: number }> {
    const { value } = await this.connection.getMultipleAccountsInfoAndContext([this.owner, this.tokenAccount], { commitment: "confirmed", minContextSlot });
    return {
      lamports: value[0]?.lamports ?? 0,
      tokens: value[1] ? asNumber(unpackAccount(this.tokenAccount, value[1], this.tokenProgram).amount) : 0,
    };
  }

  private change(before: { lamports: number; tokens: number }, after: { lamports: number; tokens: number }, signature?: string): WalletChange {
    return { sol: (after.lamports - before.lamports) / LAMPORTS_PER_SOL, tokens: (after.tokens - before.tokens) / this.scale, signature };
  }

  /** Simulates, then (for `send`) signs, sends and waits. Nothing is signed unless the simulation passed. */
  private async execute(quote: Execution, instructions: TransactionInstruction[], run: Run): Promise<Attempt> {
    if (run === "build") return { quote, change: null };

    const before = await this.holdings(this.minSlot || undefined);
    const { blockhash, lastValidBlockHeight } = await this.connection.getLatestBlockhash("confirmed");
    const message = (units: number) =>
      new TransactionMessage({
        payerKey: this.owner,
        recentBlockhash: blockhash,
        instructions: [
          ComputeBudgetProgram.setComputeUnitLimit({ units }),
          ComputeBudgetProgram.setComputeUnitPrice({ microLamports: this.priorityMicroLamports }),
          ...instructions,
        ],
      });
    // An order on its own fits as it is. The address table is only read for one that does not.
    const table = fitTransaction(message(MAX_UNITS), null) ? null : await this.addressTable();
    const draft = fitTransaction(message(MAX_UNITS), table);
    if (!draft) return { quote, change: null, error: TOO_LONG };

    const simulation = await this.connection.simulateTransaction(draft, {
      sigVerify: false,
      replaceRecentBlockhash: true,
      commitment: "confirmed",
      accounts: { encoding: "base64", addresses: [this.owner.toBase58(), this.tokenAccount.toBase58()] },
    });
    const { err, logs, accounts, unitsConsumed } = simulation.value;
    if (err) return { quote, change: null, error: explain(err, logs) };

    const [walletAfter, tokensAfter] = accounts ?? [];
    const simulated = {
      lamports: walletAfter?.lamports ?? before.lamports,
      tokens: tokensAfter ? asNumber(AccountLayout.decode(Buffer.from(tokensAfter.data[0]!, "base64").subarray(0, AccountLayout.span)).amount) : before.tokens,
    };
    if (run === "simulate") return { quote, change: this.change(before, simulated) };

    if (!this.signer) throw new Error("Sending needs the wallet's key file.");
    const transaction = fitTransaction(message(Math.min(MAX_UNITS, Math.ceil((unitsConsumed ?? 200_000) * 1.3) + 20_000)), table);
    if (!transaction) return { quote, change: null, error: TOO_LONG };
    transaction.sign([this.signer]);
    // The signature is known before anything is sent, so the transaction can always be traced.
    const signature = bs58.encode(Buffer.from(transaction.signatures[0]!));
    const landed = await sendAndConfirm(this.connection, signature, transaction.serialize(), lastValidBlockHeight);
    if (landed.error) return { quote, change: null, error: landed.error };

    this.minSlot = Math.max(this.minSlot, landed.slot);
    const exact = await this.changeFrom(signature);
    if (exact) return { quote, change: exact };
    // The node could not return the transaction's details: fall back on the wallet itself.
    for (let tries = 0; tries < 5; tries++) {
      try {
        return { quote, change: this.change(before, await this.holdings(landed.slot), signature) };
      } catch {
        await sleep(1000);
      }
    }
    throw new UnknownOutcomeError(signature, "It went through, but what it did to the wallet could not be read");
  }

  /** pump.fun's address table, read once. Null when the node cannot return it. */
  private async addressTable(): Promise<AddressLookupTableAccount | null> {
    this.table ??= await this.connection.getAddressLookupTable(PUMP_LOOKUP_TABLE).then(
      (result) => result.value,
      () => null,
    );
    return this.table;
  }

  /** The wallet's exact change from a confirmed transaction's own record. */
  private async changeFrom(signature: string): Promise<WalletChange | null> {
    for (let tries = 0; tries < 12; tries++) {
      const record = await this.connection.getTransaction(signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0 }).catch(() => null);
      const meta = record?.meta;
      if (meta) {
        const mint = this.mint.toBase58();
        const held = (balances: typeof meta.preTokenBalances) => Number(balances?.find((entry) => entry.mint === mint && entry.owner === this.wallet)?.uiTokenAmount.amount ?? 0);
        // The wallet pays the fee, so it is always the first account.
        return this.change({ lamports: meta.preBalances[0]!, tokens: held(meta.preTokenBalances) }, { lamports: meta.postBalances[0]!, tokens: held(meta.postTokenBalances) }, signature);
      }
      await sleep(500);
    }
    return null;
  }
}

/** The pool figures pump.fun's own quote functions need, taken from its swap state as the SDK does. */
function poolPricing(state: Awaited<ReturnType<OnlinePumpAmmSdk["swapSolanaState"]>>) {
  const { pool } = state;
  return {
    baseReserve: state.poolBaseAmount,
    quoteReserve: state.poolQuoteAmount,
    virtualQuoteReserves: pool.virtualQuoteReserves,
    globalConfig: state.globalConfig,
    baseMintAccount: state.baseMintAccount,
    baseMint: state.baseMint,
    coinCreator: pool.coinCreator,
    creator: pool.creator,
    feeConfig: state.feeConfig,
    quoteMint: pool.quoteMint,
    isMayhemMode: pool.isMayhemMode,
    creatorFeeBps: pool.creatorFeeBps,
    quoteTransferFee: state.quoteTransferFee,
  };
}

/**
 * Compiles a transaction that fits the network's size limit. Most orders fit as they are;
 * one that names too many accounts is shortened with the address table, when there is one.
 * Null when it cannot be made to fit.
 */
export function fitTransaction(message: TransactionMessage, table: AddressLookupTableAccount | null): VersionedTransaction | null {
  for (const tables of table ? [[], [table]] : [[]]) {
    try {
      const transaction = new VersionedTransaction(message.compileToV0Message(tables));
      if (transaction.serialize().length <= MAX_TRANSACTION_BYTES) return transaction;
    } catch {
      // Too long to be written out at all.
    }
  }
  return null;
}

/**
 * Sends and waits until the transaction is confirmed, has failed, or can no longer be
 * included. Throws `UnknownOutcomeError` only if none of the three could be established.
 */
export async function sendAndConfirm(connection: Connection, signature: string, raw: Uint8Array, lastValidBlockHeight: number): Promise<{ slot: number; error?: string }> {
  // A send that errors proves nothing: the node may have taken the transaction anyway. Only the chain can say.
  const send = () => connection.sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 }).catch(() => {});
  await send();
  const deadline = Date.now() + CONFIRM_TIMEOUT_MS;
  let resentAt = Date.now();

  while (Date.now() < deadline) {
    await sleep(700);
    try {
      let status = (await connection.getSignatureStatuses([signature])).value[0];
      if (!status && (await connection.getBlockHeight("confirmed")) > lastValidBlockHeight) {
        // Past its last valid block. One look through history in case it landed in the final blocks.
        status = (await connection.getSignatureStatuses([signature], { searchTransactionHistory: true })).value[0];
        if (!status) return { slot: 0, error: "the network did not include the transaction in time (nothing was spent)" };
      }
      if (status?.err) return { slot: status.slot, error: `the transaction failed on-chain: ${JSON.stringify(status.err)}` };
      if (status?.confirmationStatus === "confirmed" || status?.confirmationStatus === "finalized") return { slot: status.slot };
      if (Date.now() - resentAt > 2000) {
        resentAt = Date.now();
        await send();
      }
    } catch {
      // A dropped request says nothing about the transaction: keep asking.
    }
  }
  throw new UnknownOutcomeError(signature);
}

/** Turns a simulation failure into one readable line. */
export function explain(err: unknown, logs: string[] | null | undefined): string {
  const lines = logs ?? [];
  const telling = [...lines].reverse().find((line) => /error|insufficient|exceed|failed/i.test(line) && !line.includes("consumed"));
  return `${typeof err === "string" ? err : JSON.stringify(err)}${telling ? ` (${telling.replace(/^Program log: /, "")})` : ""}`;
}
