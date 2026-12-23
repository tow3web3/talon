import { PublicKey, VersionedTransaction, type AddressLookupTableAccount, type TransactionMessage } from "@solana/web3.js";

/** pump.fun's address lookup table: the accounts its orders name most, at one byte each instead of 32. */
export const PUMP_LOOKUP_TABLE = new PublicKey("7mFD2mUtRS65XstiSAvCJuYmdesZoQwCwRJhq1p3eRMe");
/** The network refuses any transaction longer than this many bytes. */
export const MAX_TRANSACTION_BYTES = 1232;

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

/** Turns a simulation failure into one readable line. */
export function explain(err: unknown, logs: string[] | null | undefined): string {
  const lines = logs ?? [];
  const telling = [...lines].reverse().find((line) => /error|insufficient|exceed|failed/i.test(line) && !line.includes("consumed"));
  return `${typeof err === "string" ? err : JSON.stringify(err)}${telling ? ` (${telling.replace(/^Program log: /, "")})` : ""}`;
}
