import {
  PUMP_SDK,
  bondingCurvePda,
  canonicalPumpPoolPda,
  feeSharingConfigPda,
  isSharingConfigEditable,
  isSolLikeQuoteMint,
  type BondingCurve,
  type SharingConfig,
} from "@pump-fun/pump-sdk";
import { PUMP_AMM_SDK, type Pool } from "@pump-fun/pump-sdk/swap";
import { PublicKey, SystemProgram, type AccountInfo, type TransactionInstruction } from "@solana/web3.js";

/**
 * Pointing a pump.fun token's creator fees at a bot's wallet, as one transaction the token's
 * creator signs in their own wallet. Nothing here holds a key or talks to a network: it reads
 * account data it is handed and returns instructions.
 *
 * pump.fun accepts one change to a token's fee split and then locks it. Everything below is
 * written around that: say exactly what will happen, and refuse anything that would spend
 * the one change on a split nobody wants.
 */

/** Every share of a fee split adds up to this many basis points. */
const ALL = 10_000;

export interface Share {
  address: string;
  bps: number;
}

/** What the chain says about a token's creator fees, in plain values a page can show. */
export interface TokenFacts {
  mint: string;
  /** `migrating`: the curve is complete and pump.fun has not opened the pool yet. */
  phase: "curve" | "pool" | "migrating";
  /** Who the creator fees are paid to: a wallet, or the address of the token's fee-sharing setup. */
  creator: string;
  /** The token's fee-sharing setup, when its fees are paid through one. */
  sharing: { admin: string; locked: boolean; shares: Share[] } | null;
  /** True when the token used its one change of split and pump.fun has since paid its creator directly again. */
  spent: boolean;
}

/** The decoded accounts a plan is built from. */
export interface TokenState {
  mint: PublicKey;
  curve: Pick<BondingCurve, "creator" | "complete" | "quoteMint">;
  pool: Pick<Pool, "coinCreator"> | null;
  sharing: Pick<SharingConfig, "admin" | "adminRevoked" | "version" | "shareholders"> | null;
}

export type RoutePlan =
  /** The wallet can sign this now. `steps` says, in order, what the transaction does. */
  | { status: "ready"; steps: string[]; instructions: TransactionInstruction[] }
  /** The fees already reach the wallet asked for. `locked` says whether that can still change. */
  | { status: "done"; note: string; locked: boolean }
  /** It cannot be done, or not by this wallet. `reason` is one plain sentence. */
  | { status: "blocked"; reason: string };

/** A problem the person can fix or must know about, said in one sentence. */
export class RouteError extends Error {}

/** The accounts to read for a token, in the order `readToken` expects them. */
export function routeAccounts(mint: PublicKey): [PublicKey, PublicKey, PublicKey, PublicKey] {
  return [mint, bondingCurvePda(mint), canonicalPumpPoolPda(mint), feeSharingConfigPda(mint)];
}

type Info = AccountInfo<Buffer> | null;

/** Decodes the accounts of `routeAccounts`. Throws a `RouteError` for anything this cannot route. */
export function readToken(mint: PublicKey, [mintInfo, curveInfo, poolInfo, sharingInfo]: readonly Info[]): TokenState {
  if (!mintInfo) throw new RouteError("No token with that address on Solana.");
  const curve = curveInfo ? PUMP_SDK.decodeBondingCurveNullable(curveInfo) : null;
  if (!curve) throw new RouteError("That token was not launched on pump.fun, so it has no pump.fun creator fees to route.");
  if (!isSolLikeQuoteMint(curve.quoteMint)) throw new RouteError("That token is priced in something other than SOL. Only SOL-priced tokens are supported.");
  return {
    mint,
    curve,
    // Once the token has graduated, fees follow the pool's own creator.
    pool: curve.complete && poolInfo ? PUMP_AMM_SDK.decodePool(poolInfo) : null,
    sharing: sharingInfo ? PUMP_SDK.decodeSharingConfig(sharingInfo) : null,
  };
}

/** The setup only decides anything while the token's fees are paid to it. pump.fun can take a token back out of one. */
function inForce(state: TokenState): boolean {
  const paidTo = state.pool ? state.pool.coinCreator : state.curve.creator;
  return state.sharing !== null && paidTo.equals(feeSharingConfigPda(state.mint));
}

export function factsOf(state: TokenState): TokenFacts {
  const { curve, pool, sharing } = state;
  const active = inForce(state);
  const locked = sharing !== null && !isSharingConfigEditable({ sharingConfig: sharing as SharingConfig });
  return {
    mint: state.mint.toBase58(),
    phase: !curve.complete ? "curve" : pool ? "pool" : "migrating",
    creator: (pool ? pool.coinCreator : curve.creator).toBase58(),
    sharing: sharing && active ? { admin: sharing.admin.toBase58(), locked, shares: sharing.shareholders.map((holder) => ({ address: holder.address.toBase58(), bps: holder.shareBps })) } : null,
    spent: !active && locked,
  };
}

/**
 * Checks the wallet that is about to receive the fees for good. Returns a warning to show,
 * or null. Throws a `RouteError` for an address that can never be a bot's wallet.
 */
export function checkDestination(to: PublicKey, info: Info, state: TokenState): string | null {
  if (to.equals(state.mint)) throw new RouteError("That is the token's own address, not a wallet.");
  if (!PublicKey.isOnCurve(to.toBytes())) throw new RouteError("That address belongs to a program, not to a wallet: nobody could spend the fees sent to it.");
  if (info && !info.owner.equals(SystemProgram.programId)) throw new RouteError("That address is a token or program account, not a wallet.");
  if (!info) return "That wallet has never held any SOL. Make sure it is the right one: fees sent to a wrong address are lost for good.";
  return null;
}

/**
 * What `signer` would have to sign for 100% of the token's creator fees to reach `to`.
 * The one transaction creates the fee-sharing setup if the token has none, then sets the
 * split, which locks it.
 */
export async function planRoute(state: TokenState, signer: PublicKey, to: PublicKey): Promise<RoutePlan> {
  const { mint, curve, pool, sharing } = state;
  const facts = factsOf(state);
  const destination = to.toBase58();
  if (facts.phase === "migrating") return { status: "blocked", reason: "This token has just graduated and pump.fun has not opened its pool yet. Try again in a minute." };

  // Creator fees other traders left on the curve or in the pool must be paid out before the split can change.
  const sweeps = async (): Promise<TransactionInstruction[]> => {
    const list = [await PUMP_SDK.sweepCreatorFeeInstruction({ payer: signer, mint, creator: curve.creator, quoteMint: curve.quoteMint })];
    if (pool) list.push(await PUMP_SDK.sweepPoolCreatorFeeInstruction({ payer: signer, mint, coinCreator: pool.coinCreator, quoteMint: curve.quoteMint }));
    return list;
  };
  const setSplit = (current: PublicKey[]) =>
    PUMP_SDK.updateFeeShares({ authority: signer, mint, currentShareholders: current, newShareholders: [{ address: to, shareBps: ALL }], bondingCurveComplete: curve.complete });
  const lockStep = `Set the split to 100% for ${destination}. pump.fun then locks it: it can never be changed again.`;

  if (facts.sharing) {
    const { shares, locked, admin } = facts.sharing;
    const routed = shares.length === 1 && shares[0]!.address === destination && shares[0]!.bps === ALL;
    if (routed) {
      return locked
        ? { status: "done", locked: true, note: "100% of this token's creator fees already go to that wallet, and the split is locked." }
        : { status: "done", locked: false, note: "100% of this token's creator fees already go to that wallet. The split is not locked: its admin can still change it, once." };
    }
    if (locked) {
      const split = shares.map((share) => `${share.bps / 100}% to ${share.address}`).join(", ");
      return { status: "blocked", reason: `This token's fee split is locked (${split}). pump.fun accepts one change and it has been used: nobody can change it now.` };
    }
    if (admin !== signer.toBase58()) return { status: "blocked", reason: `Only the wallet that manages this token's fee split can change it: ${admin}. Connect that wallet.` };
    return { status: "ready", steps: [lockStep], instructions: [...(await sweeps()), await setSplit(sharing!.shareholders.map((holder) => holder.address))] };
  }

  // No fee-sharing setup in force: the fees go straight to the creator's wallet.
  if (facts.creator === destination) return { status: "done", locked: false, note: "That wallet is this token's creator: it already collects the creator fees itself. There is nothing to route." };
  // A setup that was used and then taken back by pump.fun stays spent: a new split would be refused.
  if (facts.spent) {
    return { status: "blocked", reason: `This token has already used its one change of fee split, and pump.fun has since handed the fees back to its creator (${facts.creator}). They cannot be routed again.` };
  }
  if (facts.creator !== signer.toBase58()) return { status: "blocked", reason: `Only the token's creator can route its fees: ${facts.creator}. Connect that wallet.` };
  return {
    status: "ready",
    steps: ["Create the token's fee-sharing setup on pump.fun (a one-time deposit of about 0.003 SOL).", lockStep],
    instructions: [
      ...(await sweeps()),
      await PUMP_SDK.createFeeSharingConfig({ creator: signer, mint, pool: pool ? canonicalPumpPoolPda(mint) : null }),
      // A new setup starts with everything going to the creator.
      await setSplit([signer]),
    ],
  };
}
