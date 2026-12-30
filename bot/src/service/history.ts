import { PUMP_PROGRAM_ID, pumpIdl } from "@pump-fun/pump-sdk";
import bs58 from "bs58";
import type { RpcCall } from "../live/rpc";
import type { Payout, WalletHistory, WalletRecord } from "./books";

const PAGE = 1000;
/** Most readings find nothing new or a transaction or two: the first look is a short one. */
const FIRST_PAGE = 50;
/**
 * Transactions come in numbered formats and a node refuses to return one newer than the
 * caller says it can read. Only the account list, the balances and the instructions run
 * inside are read here, and those are laid out the same way in every format so far, so no
 * format is turned away.
 */
const ANY_VERSION = 255;
const PUMP = PUMP_PROGRAM_ID.toBase58();
/**
 * How pump.fun writes "paid in SOL" in a payout: no currency at all on the tokens it has
 * always priced in SOL, or wrapped SOL. A payout in any other currency reaches a token
 * account, not the wallet's SOL, and its amount is not in lamports.
 */
const PAID_IN_SOL = [Buffer.alloc(32), Buffer.from(bs58.decode("So11111111111111111111111111111111111111112"))];

/** How Anchor marks an instruction a program sends to itself to record an event. Only the program can send it. */
const EVENT_TAG = Buffer.from("e445a52e51cb9a1d", "hex");
const PAYOUT_EVENT_NAME = "DistributeCreatorFeesEvent";
/** The fields of pump.fun's payout event, in the order they are written. `readPayout` below reads exactly these. */
const PAYOUT_FIELDS = ["timestamp", "mint", "bonding_curve", "sharing_config", "admin", "shareholders", "distributed", "quote_mint"];

interface IdlShape {
  events?: { name: string; discriminator: number[] }[];
  types?: { name: string; type: { fields?: { name: string }[] } }[];
}

/** The eight bytes that open a payout event, from pump.fun's own description of its program. */
function payoutMarker(): Buffer {
  const idl = pumpIdl as unknown as IdlShape;
  const event = idl.events?.find((entry) => entry.name === PAYOUT_EVENT_NAME);
  const fields = idl.types?.find((entry) => entry.name === PAYOUT_EVENT_NAME)?.type.fields?.map((field) => field.name);
  if (!event || event.discriminator.length !== 8 || fields?.join() !== PAYOUT_FIELDS.join()) {
    throw new Error("pump.fun's SDK describes its fee payouts in a way this version cannot read. Several tokens cannot share a wallet safely until the bot is updated.");
  }
  return Buffer.from(event.discriminator);
}

/** A payout event read, one that could not be, or (null) not a payout event at all. */
type PayoutReading = { payout: Payout } | { unreadable: true } | null;

/**
 * Reads what pump.fun reported paying `wallet`, in SOL, in one payout of a token's creator
 * fees. The event names the token, lists who is paid in what share, and gives the total
 * paid out and its currency. A payout in another currency is worth no lamports here. A
 * length or a set of shares that does not fit is reported as unreadable, never guessed at.
 */
export function readPayout(data: Buffer, wallet: string, marker: Buffer): PayoutReading {
  if (data.length < 16 || !data.subarray(0, 8).equals(EVENT_TAG) || !data.subarray(8, 16).equals(marker)) return null;
  // marker (16), time (8), then the token and three more addresses (4 x 32), then how many are paid.
  const mintAt = 24;
  const countAt = mintAt + 32 * 4;
  if (data.length < countAt + 4) return { unreadable: true };
  const count = data.readUInt32LE(countAt);
  const sharesAt = countAt + 4;
  // Each share is an address and its basis points; after them, the total paid out and the currency.
  const totalAt = sharesAt + count * 34;
  if (data.length !== totalAt + 8 + 32) return { unreadable: true };

  let mine = 0;
  let all = 0;
  for (let at = sharesAt; at < totalAt; at += 34) {
    const share = data.readUInt16LE(at + 32);
    all += share;
    if (bs58.encode(data.subarray(at, at + 32)) === wallet) mine += share;
  }
  if (all !== 10_000) return { unreadable: true };
  const mint = bs58.encode(data.subarray(mintAt, mintAt + 32));
  const currency = data.subarray(totalAt + 8, totalAt + 40);
  if (!PAID_IN_SOL.some((sol) => sol.equals(currency))) return { payout: { mint, lamports: 0 } };
  const distributed = data.readBigUInt64LE(totalAt);
  return { payout: { mint, lamports: Number((distributed * BigInt(mine)) / 10_000n) } };
}

interface SignatureEntry {
  signature: string;
}

interface InnerInstruction {
  programIdIndex: number;
  data: string;
}

interface TransactionJson {
  transaction: { message: { accountKeys: string[]; header?: { numRequiredSignatures?: number } } };
  meta: {
    err: unknown;
    preBalances: number[];
    postBalances: number[];
    loadedAddresses?: { writable?: string[]; readonly?: string[] };
    innerInstructions?: { instructions?: InnerInstruction[] }[] | null;
  } | null;
}

/** The wallet's history as a Solana node returns it. */
export class ChainHistory implements WalletHistory {
  private readonly marker = payoutMarker();

  constructor(
    private readonly call: RpcCall,
    private readonly wallet: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  async newest(): Promise<{ signature: string | null; lamports: number }> {
    const newest = async () => ((await this.call("getSignaturesForAddress", [this.wallet, { limit: 1, commitment: "confirmed" }])) as SignatureEntry[])[0];
    let latest = await newest();
    if (!latest) {
      const balance = (await this.call("getBalance", [this.wallet, { commitment: "confirmed" }])) as { value: number };
      // A first transaction may have landed between the two questions: asked again, so it is not counted twice.
      latest = await newest();
      if (!latest) return { signature: null, lamports: balance.value };
    }
    const read = await this.read(latest.signature);
    if (!read || read.after === null) throw new Error("the wallet's latest transaction cannot be read yet. Try again in a moment.");
    return { signature: latest.signature, lamports: read.after };
  }

  async since(cursor: string | null): Promise<string[]> {
    // The node lists newest first, a page at a time. The pages are walked back until the last
    // transaction booked is met: a node that has never heard of it must not be believed.
    const newestFirst: string[] = [];
    let before: string | undefined;
    for (let limit = cursor ? FIRST_PAGE : PAGE; ; limit = PAGE) {
      const page = (await this.call("getSignaturesForAddress", [this.wallet, { limit, commitment: "confirmed", ...(before ? { before } : {}) }])) as SignatureEntry[];
      for (const entry of page) {
        if (entry.signature === cursor) return newestFirst.reverse();
        newestFirst.push(entry.signature);
      }
      if (page.length < limit) break;
      before = page[page.length - 1]!.signature;
    }
    if (cursor) throw new Error("the node's history of the wallet does not reach back to the last transaction booked");
    return newestFirst.reverse();
  }

  async record(signature: string): Promise<WalletRecord | null> {
    return (await this.read(signature))?.record ?? null;
  }

  /** One transaction: what it did to the wallet, and what the wallet held after it (null if the wallet was not part of it). */
  private async read(signature: string): Promise<{ record: WalletRecord; after: number | null } | null> {
    const transaction = (await this.call("getTransaction", [signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: ANY_VERSION }])) as TransactionJson | null;
    const meta = transaction?.meta;
    const keys = transaction?.transaction?.message?.accountKeys;
    const signers = transaction?.transaction?.message?.header?.numRequiredSignatures;
    if (!meta || !Array.isArray(keys) || typeof signers !== "number" || !Array.isArray(meta.preBalances) || !Array.isArray(meta.postBalances)) return null;

    // Balances follow the order of the accounts: those written in the transaction, then those it loaded from address tables.
    const accounts = [...keys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
    // A list of another length would mean a layout this code does not know: better to wait than to book a wrong amount.
    if (meta.preBalances.length !== accounts.length || meta.postBalances.length !== accounts.length) return null;
    const index = accounts.indexOf(this.wallet);
    const lamports = index < 0 ? 0 : meta.postBalances[index]! - meta.preBalances[index]!;
    // The signers come first in the list.
    const signed = index >= 0 && index < signers;
    const after = index < 0 ? null : meta.postBalances[index]!;

    // Someone else's transaction: whose SOL it is has to be read from what pump.fun recorded in it.
    // The bot's own is its token's either way; what it recorded says how much of it was creator fees.
    let payouts: Payout[] = [];
    if (lamports > 0 && !meta.err) {
      if (Array.isArray(meta.innerInstructions)) payouts = this.payouts(signature, accounts, meta.innerInstructions, signed);
      // A node that did not keep what ran inside the transaction cannot say whether it was a payout: wait for one that can.
      else if (!signed) return null;
    }
    return { record: { signature, lamports, signed, accounts, payouts }, after };
  }

  /** The creator-fee payouts pump.fun's program recorded in this transaction, for the part due to the wallet. */
  private payouts(signature: string, accounts: string[], groups: { instructions?: InnerInstruction[] }[], own = false): Payout[] {
    const found: Payout[] = [];
    for (const group of groups) {
      for (const instruction of group.instructions ?? []) {
        // Only pump.fun's program can record its events: anything else carrying the same bytes is ignored.
        if (accounts[instruction.programIdIndex] !== PUMP || typeof instruction.data !== "string") continue;
        let data: Buffer;
        try {
          data = Buffer.from(bs58.decode(instruction.data));
        } catch {
          continue;
        }
        const reading = readPayout(data, this.wallet, this.marker);
        if (!reading) continue;
        if ("unreadable" in reading) {
          // One payout in an unknown layout makes the whole transaction's split unknown: its SOL goes to no token.
          this.log(
            own
              ? `a pump.fun fee payout in ${signature}, the bot's own collection, is written in a layout this version does not know. Its token keeps all of it: update the bot.`
              : `a pump.fun fee payout in ${signature} is written in a layout this version does not know. What it paid the wallet is booked to no token: update the bot.`,
          );
          return [];
        }
        if (reading.payout.lamports > 0) found.push(reading.payout);
      }
    }
    return found;
  }
}
