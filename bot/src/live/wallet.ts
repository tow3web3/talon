import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Keypair } from "@solana/web3.js";

/**
 * Reads a wallet key file: the JSON array of 64 numbers that `solana-keygen` and this
 * project's `npm run keygen` both write. The key never leaves this process.
 */
export function loadKeypair(path: string): Keypair {
  if (!existsSync(path)) throw new Error(`No key file at ${path}. Create one with: npm run keygen`);
  // Anyone who can read this file can empty the wallet, so it must be private to its owner.
  if (process.platform !== "win32" && (statSync(path).mode & 0o077) !== 0) {
    throw new Error(`${path} can be read by other users of this machine. Fix it with: chmod 600 "${path}"`);
  }
  let bytes: unknown;
  try {
    bytes = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not a key file (expected a JSON array of 64 numbers).`);
  }
  if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((byte) => Number.isInteger(byte) && byte >= 0 && byte <= 255)) {
    throw new Error(`${path} is not a key file (expected a JSON array of 64 numbers).`);
  }
  return Keypair.fromSecretKey(Uint8Array.from(bytes as number[]));
}

/** Writes a key file readable only by its owner. Never overwrites one. */
export function saveKeypair(path: string, keypair: Keypair): void {
  if (existsSync(path)) throw new Error(`${path} already exists. It was left untouched.`);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, JSON.stringify(Array.from(keypair.secretKey)), { mode: 0o600, flag: "wx" });
  chmodSync(path, 0o600);
}

/** Creates a new wallet key file. Returns the public address. */
export function createKeypair(path: string): string {
  const keypair = Keypair.generate();
  saveKeypair(path, keypair);
  return keypair.publicKey.toBase58();
}
