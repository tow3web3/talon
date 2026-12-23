import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PUMP_PROGRAM_ID } from "@pump-fun/pump-sdk";
import { Keypair } from "@solana/web3.js";
import { checkMetadata, createInstructions, fingerprint, metadataFor, readLaunchPlan, setEnvValue, uploadMetadata } from "../src/live/token";
import { expectedTries, grindKeypair } from "../src/live/vanity";
import { loadKeypair, saveKeypair } from "../src/live/wallet";

function folderWithImage(): string {
  const dir = mkdtempSync(join(tmpdir(), "talon-launch-"));
  writeFileSync(join(dir, "logo.png"), Buffer.from("not really a png, only its name matters here"));
  return dir;
}

const settings = (extra: Record<string, unknown> = {}) => ({ name: "talon", symbol: "talon", description: "Fees buy the dips.", image: "logo.png", ...extra });

/** Answers each request with the next scripted response and records what was asked. */
function scripted(responses: { status?: number; json?: unknown; type?: string }[]) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error("unexpected request");
    return new Response(next.json === undefined ? "" : JSON.stringify(next.json), { status: next.status ?? 200, headers: { "content-type": next.type ?? "application/json" } });
  }) as typeof fetch;
  return { calls, fetcher };
}

test("an address search finds a key whose address has the ending asked for", () => {
  const keypair = grindKeypair("Zz");
  assert.ok(keypair.publicKey.toBase58().endsWith("Zz"));
  // The key it returns really is the key of that address: it survives a save and a reload.
  const path = join(mkdtempSync(join(tmpdir(), "talon-mint-")), "mint.json");
  saveKeypair(path, keypair);
  assert.equal(loadKeypair(path).publicKey.toBase58(), keypair.publicKey.toBase58());
  assert.equal(statSync(path).mode & 0o077, 0);
  assert.throws(() => saveKeypair(path, Keypair.generate()), /already exists/);

  assert.equal(expectedTries("pump"), 58 ** 4);
  assert.ok(grindKeypair("").publicKey.toBase58().length >= 32);
});

test("an address ending that cannot exist is refused before any search", () => {
  assert.throws(() => grindKeypair("pum0"), /never contain "0"/);
  assert.throws(() => grindKeypair("lol"), /never contain "l"/);
  assert.throws(() => grindKeypair("pumppp"), /too long/);
});

test("launch settings are read with their defaults and the image path made absolute", () => {
  const dir = folderWithImage();
  const plan = readLaunchPlan(settings({ website: "https://example.com", firstBuySol: 0.5 }), dir);
  assert.equal(plan.image, join(dir, "logo.png"));
  assert.equal(plan.addressEnding, "pump");
  assert.equal(plan.firstBuySol, 0.5);
  assert.equal(plan.twitter, "");
  assert.equal(readLaunchPlan(settings(), dir).firstBuySol, 0);
  assert.equal(readLaunchPlan(settings({ addressEnding: "" }), dir).addressEnding, "");
});

test("launch settings that would make a broken token are refused with a plain reason", () => {
  const dir = folderWithImage();
  assert.throws(() => readLaunchPlan(settings({ name: "" }), dir), /"name" is missing/);
  assert.throws(() => readLaunchPlan(settings({ name: "x".repeat(33) }), dir), /limit is 32/);
  assert.throws(() => readLaunchPlan(settings({ symbol: "$talon" }), dir), /without "\$"/);
  assert.throws(() => readLaunchPlan(settings({ symbol: "ta lon" }), dir), /symbol/);
  assert.throws(() => readLaunchPlan(settings({ image: "missing.png" }), dir), /no image/);
  assert.throws(() => readLaunchPlan(settings({ image: undefined }), dir), /"image" is missing/);
  assert.throws(() => readLaunchPlan(settings({ website: "example.com" }), dir), /https:\/\//);
  assert.throws(() => readLaunchPlan(settings({ twitter: "http://x.com/talon" }), dir), /https:\/\//);
  assert.throws(() => readLaunchPlan(settings({ firstBuySol: -1 }), dir), /firstBuySol/);
  assert.throws(() => readLaunchPlan(settings({ firstBuySol: "0.5" }), dir), /firstBuySol/);
  assert.throws(() => readLaunchPlan(settings({ addressEnding: "p0mp" }), dir), /never contain/);
  assert.throws(() => readLaunchPlan([], dir), /JSON object/);
  // With a ready-made description file there is nothing to upload, so no image is needed.
  assert.equal(readLaunchPlan(settings({ image: undefined, metadataUri: "https://ipfs.io/ipfs/abc" }), dir).image, "");
});

test("the description file has the shape pump.fun's app writes, without empty links", () => {
  const plan = readLaunchPlan(settings({ telegram: "https://t.me/talon" }), folderWithImage());
  assert.deepEqual(metadataFor(plan, "https://ipfs.io/ipfs/image"), {
    name: "talon",
    symbol: "talon",
    description: "Fees buy the dips.",
    image: "https://ipfs.io/ipfs/image",
    showName: true,
    createdOn: "https://pump.fun",
    telegram: "https://t.me/talon",
  });
});

test("the fingerprint changes with the text and with the picture", () => {
  const dir = folderWithImage();
  const before = fingerprint(readLaunchPlan(settings(), dir));
  assert.equal(fingerprint(readLaunchPlan(settings(), dir)), before);
  assert.notEqual(fingerprint(readLaunchPlan(settings({ description: "Something else." }), dir)), before);
  writeFileSync(join(dir, "logo.png"), Buffer.from("another picture"));
  assert.notEqual(fingerprint(readLaunchPlan(settings(), dir)), before);
});

test("the picture is stored first, then a description file that points to it", async () => {
  const plan = readLaunchPlan(settings({ website: "https://example.com" }), folderWithImage());
  const { calls, fetcher } = scripted([{ json: { data: { cid: "bafyimage" } } }, { json: { data: { cid: "bafymeta" } } }]);
  const stored = await uploadMetadata(plan, "secret-jwt", fetcher);
  assert.deepEqual(stored, { imageUri: "https://ipfs.io/ipfs/bafyimage", metadataUri: "https://ipfs.io/ipfs/bafymeta" });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.url, "https://uploads.pinata.cloud/v3/files");
    assert.equal(call.init?.method, "POST");
    assert.equal((call.init?.headers as Record<string, string>).authorization, "Bearer secret-jwt");
    assert.equal((call.init?.body as FormData).get("network"), "public");
  }
  const image = (calls[0]!.init!.body as FormData).get("file") as File;
  assert.equal(image.name, "talon.png");
  assert.equal(image.type, "image/png");
  const file = (calls[1]!.init!.body as FormData).get("file") as File;
  assert.equal(file.type, "application/json");
  assert.deepEqual(JSON.parse(await file.text()), metadataFor(plan, "https://ipfs.io/ipfs/bafyimage"));
});

test("a refused upload stops everything and says why", async () => {
  const plan = readLaunchPlan(settings(), folderWithImage());
  const refused = scripted([{ status: 401, json: { error: { message: "invalid token" } } }]);
  await assert.rejects(uploadMetadata(plan, "bad", refused.fetcher), /Pinata did not accept talon\.png \(HTTP 401.*invalid token/);
  assert.equal(refused.calls.length, 1);
  const empty = scripted([{ json: { data: {} } }]);
  await assert.rejects(uploadMetadata(plan, "jwt", empty.fetcher), /Pinata did not accept/);
});

test("a ready-made description file is read back and compared with the settings", async () => {
  const good = { name: "talon", symbol: "talon", image: "https://ipfs.io/ipfs/image" };
  const fine = scripted([{ json: good }, { type: "image/png" }]);
  assert.deepEqual(await checkMetadata("https://ipfs.io/ipfs/meta", { name: "talon", symbol: "talon" }, fine.fetcher), []);
  assert.deepEqual(fine.calls.map((call) => call.url), ["https://ipfs.io/ipfs/meta", "https://ipfs.io/ipfs/image"]);

  const wrong = scripted([{ json: { ...good, name: "other" } }, { type: "text/html" }]);
  const problems = await checkMetadata("https://ipfs.io/ipfs/meta", { name: "talon", symbol: "talon" }, wrong.fetcher);
  assert.equal(problems.length, 2);
  assert.match(problems[0]!, /its name is "other"/);
  assert.match(problems[1]!, /does not serve an image/);

  assert.match((await checkMetadata("https://x/meta", good, scripted([{ status: 404 }]).fetcher))[0]!, /HTTP 404/);
  assert.match((await checkMetadata("https://x/meta", good, scripted([{ json: { name: "talon", symbol: "talon" } }]).fetcher))[0]!, /no https address for the picture/);
});

test("creating without a first buy is one instruction that makes the wallet the creator", async () => {
  const mint = Keypair.generate().publicKey;
  const owner = Keypair.generate().publicKey;
  const { instructions, firstBuy } = await createInstructions({
    mint,
    owner,
    name: "talon",
    symbol: "talon",
    uri: "https://ipfs.io/ipfs/meta",
    firstBuySol: 0,
    protocol: async () => {
      throw new Error("pump.fun's settings are only needed for a first buy");
    },
  });
  assert.equal(firstBuy, null);
  assert.equal(instructions.length, 1);
  const [create] = instructions;
  assert.ok(create!.programId.equals(PUMP_PROGRAM_ID));
  // The token's address and the wallet both have to sign, and nobody else.
  const signers = create!.keys.filter((key) => key.isSigner).map((key) => key.pubkey.toBase58());
  assert.deepEqual(signers.sort(), [mint.toBase58(), owner.toBase58()].sort());
  // The creator written into the instruction is the wallet.
  assert.ok(create!.data.includes(owner.toBuffer()));
  assert.ok(create!.data.includes(Buffer.from("https://ipfs.io/ipfs/meta")));
});

test("the token's address is written into the settings file without touching the rest", () => {
  const path = join(mkdtempSync(join(tmpdir(), "talon-env-")), ".env");
  setEnvValue(path, "TOKEN_MINT", "first");
  assert.equal(readFileSync(path, "utf8"), "TOKEN_MINT=first\n");

  writeFileSync(path, "MODE=live\n# TOKEN_MINT=\nRPC_URL=https://rpc.example\n");
  setEnvValue(path, "TOKEN_MINT", "abc");
  assert.equal(readFileSync(path, "utf8"), "MODE=live\nTOKEN_MINT=abc\nRPC_URL=https://rpc.example\n");
  setEnvValue(path, "TOKEN_MINT", "def");
  assert.equal(readFileSync(path, "utf8"), "MODE=live\nTOKEN_MINT=def\nRPC_URL=https://rpc.example\n");

  setEnvValue(path, "PORT", "8787");
  assert.equal(readFileSync(path, "utf8"), "MODE=live\nTOKEN_MINT=def\nRPC_URL=https://rpc.example\nPORT=8787\n");
});
