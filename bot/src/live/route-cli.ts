import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { ComputeBudgetProgram, type Keypair, LAMPORTS_PER_SOL, PublicKey, SystemProgram, TransactionMessage, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import { sendAndConfirm } from "./pump";
import { RouteError, checkDestination, factsOf, planRoute, readToken, routeAccounts, type TokenFacts } from "./route";
import { backupUrls, caller, connect } from "./rpc";
import { PUMP_LOOKUP_TABLE, explain, fitTransaction } from "./transaction";
import { loadKeypair } from "./wallet";
import { nextCreation } from "./watch";

// Routes a pump.fun token's creator fees to a bot's wallet from the command line, signed
// with the key file of the wallet that created the token. It is the site's "add your
// token" page without a browser: the same plan, the same one transaction, which pump.fun
// then locks for good. Without --send this is a dry run: the chain is read and the
// transaction simulated, nothing is signed or sent.
//
//   npm run route -- <token address> [--key keys/creator.json] [--to <wallet address>] [--send]
//   npm run route -- --watch         [--key keys/creator.json] [--to <wallet address>] [--send]
//
// With --watch no address is given: the command waits for the signing wallet to create a
// pump.fun token and routes that one within seconds. Until a token is routed, the creator
// fees of its trades are paid to the wallet that created it.

const USAGE = "npm run route -- <token address> [--key keys/creator.json] [--to <wallet address>] [--send], or --watch in place of the address";
const MAX_UNITS = 1_400_000;
const PRIORITY_MICROLAMPORTS = 100_000;
const COUNTDOWN_SEC = 5;
const WATCH_MS = 1000;
/** How many times a token found by the watch is tried when nothing could be sent. */
const WATCH_TRIES = 3;

const say = (label: string, value: string) => console.log(`${label.padEnd(13)} ${value}`);
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

try {
  process.loadEnvFile();
} catch {
  // No .env file: configuration comes from the environment alone.
}

function address(value: string, what: string): PublicKey {
  try {
    return new PublicKey(value.trim());
  } catch {
    throw new Error(`${what} is not a Solana address (got "${value.slice(0, 12)}").`);
  }
}

/** The split as the chain states it, in words. */
function split(facts: TokenFacts): string {
  if (!facts.sharing) return `paid straight to its creator, ${facts.creator}`;
  const shares = facts.sharing.shares.map((share) => `${share.bps / 100}% to ${share.address}`).join(", ");
  return `${shares} (${facts.sharing.locked ? "locked" : "not locked"})`;
}

async function read(connection: Connection, mint: PublicKey, extra: PublicKey[]) {
  const infos = await connection.getMultipleAccountsInfo([...routeAccounts(mint), ...extra], "confirmed");
  return { infos, state: readToken(mint, infos) };
}

/** Set once a signed transaction has left: from then on nothing is tried again blindly. */
let sent = false;

/** Plans, simulates and, when `send` is set, signs and sends the routing of one token. */
async function route(connection: Connection, mint: PublicKey, signer: Keypair, to: PublicKey, send: boolean, countdownSec: number): Promise<void> {
  const { infos, state } = await read(connection, mint, [to, signer.publicKey]);
  const facts = factsOf(state);
  say("token", `${mint.toBase58()} (${facts.phase === "pool" ? "graduated, in its pool" : facts.phase === "curve" ? "on its bonding curve" : "graduating"})`);
  say("fees now", split(facts));
  say("signs", signer.publicKey.toBase58());
  say("receives", to.toBase58());

  const warning = checkDestination(to, infos[4] ?? null, state);
  if (warning) say("warning", warning);
  const plan = await planRoute(state, signer.publicKey, to);
  if (plan.status === "done") return say("nothing to do", plan.note);
  if (plan.status === "blocked") throw new Error(plan.reason);
  const held = infos[5]?.lamports ?? 0;
  if (held === 0) throw new Error("The wallet that has to sign holds no SOL. It needs about 0.004 SOL to pay for this transaction.");

  // Built the way the page builds it: the plan's instructions under a compute budget, shortened with pump.fun's address table when too long.
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const message = (units: number) =>
    new TransactionMessage({
      payerKey: signer.publicKey,
      recentBlockhash: blockhash,
      instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units }), ComputeBudgetProgram.setComputeUnitPrice({ microLamports: PRIORITY_MICROLAMPORTS }), ...plan.instructions],
    });
  const table = fitTransaction(message(MAX_UNITS), null) ? null : (await connection.getAddressLookupTable(PUMP_LOOKUP_TABLE)).value;
  const draft = fitTransaction(message(MAX_UNITS), table);
  if (!draft) throw new Error("This token's current split lists too many wallets to replace in one transaction.");

  const trial = await connection.simulateTransaction(draft, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed", accounts: { encoding: "base64", addresses: [signer.publicKey.toBase58()] } });
  if (trial.value.err) throw new Error(`The network would refuse this transaction: ${explain(trial.value.err, trial.value.logs)}`);
  const units = Math.min(MAX_UNITS, Math.ceil((trial.value.unitsConsumed ?? 250_000) * 1.3) + 20_000);
  // The simulation paid for the largest budget; the real one pays for what it uses.
  const overpaid = ((MAX_UNITS - units) * PRIORITY_MICROLAMPORTS) / 1e6;
  const cost = Math.max(0, held - (trial.value.accounts?.[0]?.lamports ?? held) - overpaid) / LAMPORTS_PER_SOL;
  plan.steps.forEach((step, index) => say(index ? "" : "would sign", `${index + 1}. ${step}`));
  say("cost", `about ${cost.toFixed(4)} SOL, paid by the signing wallet`);
  say("simulation", "ok, the network would accept it");

  if (!send) return console.log("\nDry run: nothing was signed or sent. Add --send to do it. It can be done once and cannot be undone.");

  if (countdownSec > 0) {
    console.log(`\nSending in ${countdownSec} seconds. From then on every creator fee of this token goes to ${to.toBase58()}, for good. Press Ctrl-C now to abort.`);
    await sleep(countdownSec * 1000);
  }
  const transaction = fitTransaction(message(units), table)!;
  transaction.sign([signer]);
  const signature = bs58.encode(Buffer.from(transaction.signatures[0]!));
  sent = true;
  const landed = await sendAndConfirm(connection, signature, transaction.serialize(), lastValidBlockHeight);
  if (landed.error) throw new Error(`Not done: ${landed.error}. Run the command again without --send to see where the token stands.`);
  say("sent", `confirmed, signature ${signature}`);

  // The chain has the last word: read the split again and say what it is now.
  const after = factsOf((await read(connection, mint, [])).state);
  say("fees now", split(after));
  const shares = after.sharing?.shares ?? [];
  const routed = shares.length === 1 && shares[0]!.address === to.toBase58() && shares[0]!.bps === 10_000 && after.sharing!.locked;
  if (!routed) throw new Error("The transaction confirmed but the chain does not show the split asked for. Look at the token in an explorer before doing anything else.");
  console.log("\nRouted and locked. A bot run as a service takes the token on with one request (see docs/service.md); for your own token, set TOKEN_MINT and restart the bot.");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    options: { send: { type: "boolean", default: false }, watch: { type: "boolean", default: false }, key: { type: "string" }, to: { type: "string" } },
    allowPositionals: true,
  });
  const env = process.env;
  if (values.watch ? positionals.length > 0 : !positionals[0]) throw new Error(`Give the token's address, or --watch to wait for it, not both: ${USAGE}`);
  if (!env.RPC_URL) throw new Error("Set RPC_URL, the address of a Solana mainnet RPC endpoint.");

  const signer = loadKeypair(resolve(values.key ?? env.ROUTE_KEYPAIR_PATH ?? "keys/creator.json"));
  // The receiving wallet: named here, or the bot's own. Its key is not needed and not read when its address is known.
  const receiver = values.to ?? env.WALLET_ADDRESS;
  if (!receiver && !env.KEYPAIR_PATH) throw new Error("Say which wallet receives the fees: --to <wallet address>, or WALLET_ADDRESS in .env.");
  const to = receiver ? address(receiver, "The receiving wallet") : loadKeypair(resolve(env.KEYPAIR_PATH!)).publicKey;
  const urls = [env.RPC_URL, ...backupUrls(env.RPC_BACKUP_URL)];
  const connection = connect(urls);

  if (!values.watch) return route(connection, address(positionals[0]!, "The token address"), signer, to, values.send, COUNTDOWN_SEC);

  // Nothing exists to check the receiver against yet, and once the token does there is no time to be told: check it now.
  if (to.equals(signer.publicKey)) throw new Error("The receiving wallet is the wallet that will create the token: there would be nothing to route.");
  const account = await connection.getAccountInfo(to, "confirmed");
  if (!PublicKey.isOnCurve(to.toBytes()) || (account && !account.owner.equals(SystemProgram.programId))) throw new Error("The receiving address is not a wallet: nobody could spend the fees sent to it.");
  if (!account) say("warning", "The receiving wallet has never held any SOL. Make sure it is the right one: fees sent to a wrong address are lost for good.");
  say("watching", `${signer.publicKey.toBase58()}, for the next pump.fun token it creates`);
  say("receives", to.toBase58());
  if (values.send) {
    console.log(`\nArmed in ${COUNTDOWN_SEC} seconds. The first pump.fun token that wallet then creates has its creator fees routed to ${to.toBase58()} at once, for good, with no further question. Press Ctrl-C to abort, now or at any time before the token exists.`);
    await sleep(COUNTDOWN_SEC * 1000);
    console.log("Armed. Waiting for the token.\n");
  } else {
    console.log("\nDry run: the token found will be read and its routing simulated, nothing signed or sent. Waiting for the token.\n");
  }

  const mint = await nextCreation(connection, caller(urls), signer.publicKey, to, { everyMs: WATCH_MS });
  for (let attempt = 1; ; attempt++) {
    try {
      return await route(connection, mint, signer, to, values.send, 0);
    } catch (error) {
      // A node a moment behind the chain is worth another try. A transaction that has left is not: only the chain knows what it did.
      if (sent || attempt >= WATCH_TRIES) throw error;
      console.log(`${error instanceof Error ? error.message : String(error)} Trying again.`);
      await sleep(WATCH_MS);
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
