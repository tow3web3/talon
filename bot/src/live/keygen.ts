import { resolve } from "node:path";
import { createKeypair, loadKeypair } from "./wallet";

// Creates the bot's wallet. Prints the public address only: the key itself stays in the file.
const path = resolve(process.argv[2] ?? "keys/talon.json");
try {
  const address = createKeypair(path);
  console.log(`New wallet created.\n\n  address   ${address}\n  key file  ${path}\n`);
  console.log("Back the key file up somewhere safe and offline. Whoever holds it controls the wallet,");
  console.log("and if it is lost so is everything in the wallet. Never paste it anywhere.");
} catch (error) {
  try {
    // Already there: show which wallet it is, so the address is easy to find again.
    console.log(`${path} already holds a wallet.\n\n  address   ${loadKeypair(path).publicKey.toBase58()}\n`);
  } catch {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
