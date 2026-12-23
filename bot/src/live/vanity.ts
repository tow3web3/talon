import { generateKeyPairSync } from "node:crypto";
import { Keypair } from "@solana/web3.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** Each extra character multiplies the search by 58: four take minutes, six would take weeks. */
export const MAX_SUFFIX = 5;

/** Throws with a plain message if no address can end with `suffix`. */
export function checkSuffix(suffix: string): void {
  if (suffix.length > MAX_SUFFIX) throw new Error(`An address ending of ${suffix.length} characters would take far too long to find. Use ${MAX_SUFFIX} or fewer.`);
  const bad = [...suffix].find((char) => !ALPHABET.includes(char));
  if (bad) throw new Error(`Addresses never contain "${bad}" (no 0, O, I or l). Pick another ending.`);
}

/** How many addresses have to be tried, on average, before one ends with `suffix`. */
export function expectedTries(suffix: string): number {
  return 58 ** suffix.length;
}

/**
 * Makes new keys until one's address ends with `suffix`, the way pump.fun gives its tokens
 * addresses ending in "pump". Blocks while it searches; `onProgress` is called now and then
 * with the number of addresses tried.
 */
export function grindKeypair(suffix: string, onProgress?: (tried: number) => void): Keypair {
  checkSuffix(suffix);
  if (suffix === "") return Keypair.generate();

  // An address is its 32-byte key written in base 58, so its last characters are the key's
  // remainder modulo 58^length. Checking that is far cheaper than encoding every candidate.
  const modulus = 58 ** suffix.length;
  let target = 0;
  for (const char of suffix) target = target * 58 + ALPHABET.indexOf(char);

  for (let tried = 1; ; tried++) {
    const pair = generateKeyPairSync("ed25519");
    const publicKey = pair.publicKey.export({ format: "der", type: "spki" });
    let remainder = 0;
    for (let i = publicKey.length - 32; i < publicKey.length; i++) remainder = (remainder * 256 + publicKey[i]!) % modulus;
    if (remainder === target) {
      const seed = pair.privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
      const keypair = Keypair.fromSeed(seed);
      if (!keypair.publicKey.toBase58().endsWith(suffix)) throw new Error("The address search produced a key that does not match. This is a bug.");
      return keypair;
    }
    if (onProgress && tried % 100_000 === 0) onProgress(tried);
  }
}
