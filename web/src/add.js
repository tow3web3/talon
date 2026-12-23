import * as fmt from "./format.js";
import { $, config, contact, copyOnClick, initSite, serviceOpen, setText, tokens } from "./site.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const CREATOR_FEE = 0.005;

initSite();

/* ---------- is the service open? ---------- */

setText("service-cap", serviceOpen ? "open" : "not open yet");
setText("service-count", String(tokens.length));

// The address is only shown as a place to send fees once the service is open.
if (serviceOpen) {
  const button = $("wallet");
  const value = $("wallet-value");
  button.disabled = false;
  button.setAttribute("aria-label", `Copy the wallet address ${config.wallet}`);
  value.textContent = config.wallet;
  copyOnClick(button, value, config.wallet);
  setText("wallet-note", "Click the address to copy it. Check every character before you confirm on your launchpad.");
}

let checkedMint = "";

function contactHref() {
  if (!contact.startsWith("mailto:") || !checkedMint) return contact;
  const subject = encodeURIComponent("Add my token to talon");
  const body = encodeURIComponent(`Token address: ${checkedMint}`);
  return `${contact}${contact.includes("?") ? "&" : "?"}subject=${subject}&body=${body}`;
}

if (serviceOpen) {
  const link = $("contact");
  link.hidden = false;
  link.href = contactHref();
  if (!contact.startsWith("mailto:")) {
    link.target = "_blank";
    link.rel = "noopener";
  }
  setText("contact-note", "Include your token's address. We reply with the date its board goes live.");
}

/* ---------- check a token ---------- */

const form = $("check");
const input = $("mint");
const message = $("check-message");

function say(text, isError = false) {
  message.textContent = text;
  message.dataset.error = String(isError);
  if (isError) input.setAttribute("aria-invalid", "true");
  else input.removeAttribute("aria-invalid");
}

function hideResult() {
  $("check-result").hidden = true;
  $("check-note").hidden = true;
}

/** The deepest SOL pool DexScreener knows for a token, or null. */
async function lookup(mint) {
  const response = await fetch(`https://api.dexscreener.com/latest/dex/tokens/${mint}`, { signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`dexscreener ${response.status}`);
  const body = await response.json();
  return (
    (body.pairs ?? [])
      .filter((p) => p.chainId === "solana" && p.quoteToken?.address === SOL_MINT && (p.liquidity?.quote ?? 0) > 0)
      .sort((a, b) => b.liquidity.quote - a.liquidity.quote)[0] ?? null
  );
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const mint = input.value.trim();
  hideResult();
  if (!ADDRESS.test(mint)) {
    say("That does not look like a Solana token address. Paste the full mint address.", true);
    return;
  }
  say("Looking it up.");
  try {
    const pair = await lookup(mint);
    if (!pair) {
      say("No SOL trading pool found for this address. The bot needs a live pool to trade.", true);
      return;
    }
    const price = Number(pair.priceNative);
    const solUsd = Number(pair.priceUsd) / price;
    const volumeSol = solUsd > 0 ? (pair.volume?.h24 ?? 0) / solUsd : 0;
    setText("r-name", `${pair.baseToken?.name ?? "Unknown"} (${pair.baseToken?.symbol ?? "?"})`);
    setText("r-liquidity", `${fmt.sol(pair.liquidity.quote)} SOL`);
    setText("r-volume", `${fmt.sol(volumeSol)} SOL`);
    setText("r-fees", `about ${fmt.sol(volumeSol * CREATOR_FEE)} SOL`);
    $("check-result").hidden = false;
    $("check-note").hidden = false;
    say("");
    checkedMint = mint;
    if (serviceOpen) $("contact").href = contactHref();
  } catch {
    say("Could not reach DexScreener. Try again in a moment.", true);
  }
});

input.addEventListener("input", () => {
  if (message.dataset.error === "true") say("");
});
