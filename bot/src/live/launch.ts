import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { OnlinePumpSdk } from "@pump-fun/pump-sdk";
import { LAMPORTS_PER_SOL, PublicKey, type Connection, type Keypair } from "@solana/web3.js";
import { UnknownOutcomeError } from "./chain";
import { PumpChain } from "./pump";
import { backupUrls, connect } from "./rpc";
import { checkMetadata, createInstructions, fingerprint, readLaunchPlan, runCreate, setEnvValue, tokenExists, uploadMetadata, type LaunchPlan } from "./token";
import { expectedTries, grindKeypair } from "./vanity";
import { loadKeypair, saveKeypair } from "./wallet";

// Creates the token on pump.fun from the bot's wallet, which makes that wallet the token's
// creator: the one address its creator fees are paid to. Without --send this is a dry run:
// everything is checked and the transaction is simulated, nothing is uploaded, signed or sent.

const PUBLIC_RPC = "https://api.mainnet-beta.solana.com";
/** Stands in for the description file's address in a dry run. Same length as a real one. */
const PLACEHOLDER_URI = `https://ipfs.io/ipfs/${"b".repeat(59)}`;
/** What creating a token takes from the wallet in network rent and fees, with room to spare. Measured at 0.003 to 0.005 SOL. */
const CREATION_SOL = 0.01;
const COUNTDOWN_SEC = 10;

interface Receipt {
  mint: string;
  fingerprint: string;
  metadataUri: string;
  imageUri?: string;
  signature?: string;
  createdAt?: string;
}

const say = (label: string, value: string) => console.log(`${label.padEnd(13)} ${value}`);
const sol = (amount: number) => `${amount.toFixed(4)} SOL`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

try {
  process.loadEnvFile();
} catch {
  // No .env file: configuration comes from the environment alone.
}

/** The token's address key: the saved one, or a new one whose address has the ending asked for. */
function tokenAddress(path: string, ending: string): Keypair {
  if (existsSync(path)) return loadKeypair(path);
  const tries = expectedTries(ending);
  if (ending) console.log(`Looking for a token address ending in "${ending}": about ${tries.toLocaleString("en-US")} tries${tries > 1e6 ? ", a few minutes" : ""}.`);
  const started = Date.now();
  const keypair = grindKeypair(ending, (tried) => {
    if (process.stdout.isTTY) process.stdout.write(`\r  ${tried.toLocaleString("en-US")} tried`);
    else if (tried % 2_000_000 === 0) console.log(`  ${tried.toLocaleString("en-US")} tried`);
  });
  if (process.stdout.isTTY) process.stdout.write(`\r${" ".repeat(40)}\r`);
  saveKeypair(path, keypair);
  console.log(`Found ${keypair.publicKey.toBase58()} in ${Math.round((Date.now() - started) / 1000)} s. Its key is saved in ${path}.\n`);
  return keypair;
}

function readReceipt(path: string): Receipt | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Receipt;
  } catch {
    return null;
  }
}

function writeReceipt(path: string, receipt: Receipt): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(receipt, null, 2)}\n`);
}

/** Reads who collects the token's creator fees, once the token exists. */
async function feeRoute(connection: Connection, mint: PublicKey, owner: PublicKey): Promise<string> {
  for (let tries = 0; ; tries++) {
    try {
      const chain = await PumpChain.open({ connection, mint, owner, slippagePct: 2, priorityMicroLamports: 100_000 });
      return chain.feeRoute === "creator" ? "this wallet is the token's creator and collects them" : `NOT routed to this wallet (they go to ${chain.creator})`;
    } catch (error) {
      // A node can take a moment to show an account that was just created.
      if (tries >= 5) return `could not be read (${error instanceof Error ? error.message : String(error)}). Run: npm run check`;
      await sleep(1500);
    }
  }
}

function describePlan(plan: LaunchPlan, mint: PublicKey, owner: PublicKey): void {
  say("token", `${plan.name} (${plan.symbol})`);
  say("address", mint.toBase58());
  say("creator", `${owner.toBase58()}, the wallet its creator fees are paid to`);
  if (plan.image) say("picture", `${plan.image} (${(statSync(plan.image).size / 1e6).toFixed(1)} MB)`);
  say("description", plan.description);
  const links = [plan.website, plan.twitter, plan.telegram].filter(Boolean);
  say("links", links.length ? links.join("  ") : "none. They cannot be added after the token is created.");
}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({ options: { send: { type: "boolean", default: false } }, allowPositionals: true });
  const send = values.send;
  const env = process.env;

  const planPath = resolve(positionals[0] ?? "launch.json");
  if (!existsSync(planPath)) throw new Error(`No launch settings at ${planPath}. Copy launch.example.json to launch.json and fill it in.`);
  let rawPlan: unknown;
  try {
    rawPlan = JSON.parse(readFileSync(planPath, "utf8"));
  } catch {
    throw new Error(`${planPath} is not valid JSON.`);
  }
  const plan = readLaunchPlan(rawPlan, dirname(planPath));

  const signer = env.KEYPAIR_PATH ? loadKeypair(resolve(env.KEYPAIR_PATH)) : undefined;
  if (!signer && !env.WALLET_ADDRESS) throw new Error("Set KEYPAIR_PATH (the wallet's key file, from `npm run keygen`) or, for a dry run, WALLET_ADDRESS.");
  const owner = signer?.publicKey ?? new PublicKey(env.WALLET_ADDRESS!);
  const priorityMicroLamports = Number(env.PRIORITY_MICROLAMPORTS) > 0 ? Number(env.PRIORITY_MICROLAMPORTS) : 100_000;
  const envPath = resolve(".env");
  const receiptPath = resolve(env.STATE_DIR ?? "data", "launch.json");

  const mintKeypair = tokenAddress(resolve(env.MINT_KEYPAIR_PATH ?? "keys/mint.json"), plan.addressEnding);
  const mint = mintKeypair.publicKey;
  const connection = connect([env.RPC_URL || PUBLIC_RPC, ...backupUrls(env.RPC_BACKUP_URL)], (line) => console.log(line));

  if (await tokenExists(connection, mint)) {
    console.log(`${plan.name} already exists: https://pump.fun/coin/${mint.toBase58()}\n`);
    say("creator fees", await feeRoute(connection, mint, owner));
    setEnvValue(envPath, "TOKEN_MINT", mint.toBase58());
    console.log(`\nTOKEN_MINT is set in ${envPath}. Nothing was sent.`);
    return;
  }

  describePlan(plan, mint, owner);

  // Where the picture and the description live. They can never be changed once the token exists.
  const missing: string[] = [];
  const print = fingerprint(plan);
  const receipt = readReceipt(receiptPath);
  const uploaded = receipt && receipt.mint === mint.toBase58() && receipt.fingerprint === print ? receipt : null;
  let uri = plan.metadataUri || uploaded?.metadataUri || "";
  if (plan.metadataUri) {
    const problems = await checkMetadata(plan.metadataUri, plan);
    say("stored at", `${plan.metadataUri}${problems.length ? "" : " (read back, it matches)"}`);
    for (const problem of problems) missing.push(`the description file is wrong: ${problem}`);
  } else if (uploaded) {
    say("stored at", `${uploaded.metadataUri} (uploaded earlier)`);
  } else if (env.PINATA_JWT) {
    say("stored at", send ? "IPFS, uploading now through Pinata" : "IPFS, through Pinata. Uploaded when the token is created, not before.");
  } else {
    say("stored at", "nowhere yet");
    missing.push("the picture and description have nowhere to live: put a Pinata key in .env as PINATA_JWT (free account at pinata.cloud), or a ready-made address in launch.json as metadataUri");
  }
  if (!signer) missing.push("KEYPAIR_PATH is not set: the wallet's key file is needed to create the token");
  if (!env.RPC_URL) missing.push("RPC_URL is not set: sending needs a dedicated Solana endpoint (this dry run used the public one)");

  const balance = (await connection.getBalance(owner, "confirmed")) / LAMPORTS_PER_SOL;
  const needed = plan.firstBuySol + CREATION_SOL;
  say("wallet holds", sol(balance));
  if (balance < needed) missing.push(`the wallet needs about ${sol(needed)}${plan.firstBuySol > 0 ? ` (${sol(plan.firstBuySol)} for the first buy, the rest for network rent and fees)` : " for network rent and fees"}: send it to ${owner.toBase58()}`);

  const pump = new OnlinePumpSdk(connection);
  const build = async (address: string) =>
    createInstructions({
      mint,
      owner,
      name: plan.name,
      symbol: plan.symbol,
      uri: address,
      firstBuySol: plan.firstBuySol,
      protocol: async () => {
        const [global, feeConfig] = await Promise.all([pump.fetchGlobal(), pump.fetchFeeConfig()]);
        return { global, feeConfig };
      },
    });

  if (send && missing.length) {
    console.log("\nNot ready, nothing was sent:");
    for (const item of missing) console.log(`  - ${item}`);
    process.exit(1);
  }

  if (!send) {
    const { instructions, firstBuy } = await build(uri || PLACEHOLDER_URI);
    say("first buy", firstBuy ? `${sol(firstBuy.sol)} for about ${Math.round(firstBuy.tokens).toLocaleString("en-US")} tokens, in the same transaction as the creation` : "none");
    if (balance < needed) {
      say("simulation", "skipped: the wallet cannot pay for it yet");
    } else {
      const attempt = await runCreate({ connection, owner, mint, instructions, priorityMicroLamports });
      say("simulation", attempt.error ? `FAILED: ${attempt.error}` : `ok, the network would accept it. ${sol(attempt.cost)} would leave the wallet.`);
      if (attempt.error) missing.push("the simulation failed (see above)");
    }
    console.log("\nNothing was uploaded, signed or sent.");
    if (missing.length) {
      console.log("Not ready yet:");
      for (const item of missing) console.log(`  - ${item}`);
    } else {
      console.log("Ready. To create the token for real: npm run launch -- --send");
    }
    return;
  }

  // From here on it is real.
  console.log(`\nCreating ${plan.name} for real in ${COUNTDOWN_SEC} seconds. Its name, picture, description and links can never be changed afterwards. Press Ctrl-C now to abort.`);
  await sleep(COUNTDOWN_SEC * 1000);

  if (!uri) {
    const stored = await uploadMetadata(plan, env.PINATA_JWT!);
    uri = stored.metadataUri;
    writeReceipt(receiptPath, { mint: mint.toBase58(), fingerprint: print, metadataUri: uri, imageUri: stored.imageUri });
    say("stored at", uri);
  }

  const { instructions, firstBuy } = await build(uri);
  if (firstBuy) say("first buy", `${sol(firstBuy.sol)} for about ${Math.round(firstBuy.tokens).toLocaleString("en-US")} tokens`);
  let attempt;
  try {
    attempt = await runCreate({ connection, owner, mint, instructions, priorityMicroLamports, signers: { wallet: signer!, mint: mintKeypair } });
  } catch (error) {
    if (!(error instanceof UnknownOutcomeError)) throw error;
    console.error(`\n${error.message}.`);
    console.error(`Look at https://solscan.io/tx/${error.signature} before anything else. Then run \`npm run launch\`: it says whether the token exists and, if it does, finishes the setup. Nothing is sent twice.`);
    process.exit(1);
  }
  if (attempt.error) {
    console.error(`\nThe token was NOT created: ${attempt.error}.`);
    process.exit(1);
  }

  writeReceipt(receiptPath, { mint: mint.toBase58(), fingerprint: print, metadataUri: uri, signature: attempt.signature, createdAt: new Date().toISOString() });
  setEnvValue(envPath, "TOKEN_MINT", mint.toBase58());
  console.log(`\nCreated. ${plan.name} is live: https://pump.fun/coin/${mint.toBase58()}\n`);
  say("transaction", `https://solscan.io/tx/${attempt.signature}`);
  say("cost", `${sol(attempt.cost)} left the wallet`);
  say("creator fees", await feeRoute(connection, mint, owner));
  console.log(`\nTOKEN_MINT is set in ${envPath}. Next: npm run check, then npm run live (a rehearsal until LIVE_SEND=1).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
