import * as fmt from "./format.js";
import { $, ADDRESS, apiBase, config, connectedCount, contact, cutOf, el, initSite, percentText, service, serviceOpen, setText, showCut } from "./site.js";

const SOL_MINT = "So11111111111111111111111111111111111111112";
const CREATOR_FEE = 0.005;
/** A public endpoint that answers web pages without a key. `rpcUrl` in config.js is tried first. */
const PUBLIC_RPC = "https://solana-rpc.publicnode.com";
const PHASES = { curve: "pump.fun bonding curve", pool: "PumpSwap pool, after graduating", migrating: "moving from the curve to its pool" };

initSite();

/* ---------- who runs the bot ---------- */

/**
 * Whether talon's wallet can be offered to another token. The config switches the service on,
 * but the bot has the last word: it must answer, send real orders from that wallet, and have room.
 */
let hosted = { open: false, label: serviceOpen ? "checking" : "not open yet", hub: null, known: !serviceOpen };
setText("service-cap", hosted.label);

/** What the page knows so far. `finished` is set once a routing transaction has confirmed. */
const state = { mint: "", facts: null, signer: "", review: null, busy: false, finished: false };

async function readService(fresh = false) {
  hosted = { ...(await service(fresh)), known: true };
  setText("service-cap", hosted.label);
  setText("service-count", String(connectedCount(hosted.hub)));
  // What the page says talon keeps is what the bot reports. With no answer from the bot, nothing is restated.
  if (hosted.hub) showCut(hosted.hub);
}

function contactHref() {
  if (!contact.startsWith("mailto:") || !state.mint) return contact;
  const subject = encodeURIComponent("Add my token to talon");
  const body = encodeURIComponent(`Token address: ${state.mint}`);
  return `${contact}${contact.includes("?") ? "&" : "?"}subject=${subject}&body=${body}`;
}

if (serviceOpen) {
  const link = $("contact");
  $("contact-line").hidden = false;
  link.href = contactHref();
  if (!contact.startsWith("mailto:")) {
    link.target = "_blank";
    link.rel = "noopener";
  }
}

/* ---------- the routing code: large, so it loads once the page is up ---------- */

let library;
function routing() {
  library ??= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "route.js";
    script.onload = () => {
      window.TalonRoute.configure({ rpcUrls: [config.rpcUrl, PUBLIC_RPC] });
      resolve(window.TalonRoute);
    };
    script.onerror = () => {
      library = undefined;
      reject(new Error("route.js did not load"));
    };
    document.head.append(script);
  });
  return library;
}

/** A problem the routing code worded for the person, as opposed to a bug or a dropped connection. */
const worded = (error) => Boolean(window.TalonRoute?.isRouteError(error));

/* ---------- small pieces ---------- */

/** A status line under a field. Errors also mark the field. */
function sayIn(message, field, text, isError = false) {
  message.textContent = text;
  message.dataset.error = String(isError);
  if (isError) field?.setAttribute("aria-invalid", "true");
  else field?.removeAttribute("aria-invalid");
}

/** Fills a cell with one line per entry, the dimmer ones under the main ones. */
function lines(id, main, sub = []) {
  $(id).replaceChildren(...main.map((text) => el("span", "line", text)), ...sub.map((text) => el("span", "line sub", text)));
}

/**
 * Nothing longer than an address belongs in these fields. A private key or a recovery phrase
 * pasted by mistake is cleared before anything else can read it.
 */
function clearedSecret(field) {
  const text = field.value.trim();
  if (text.length <= 50 && !text.startsWith("[") && text.split(/\s+/).length <= 3) return false;
  field.value = "";
  return true;
}
const SECRET = "That looked like a private key or a recovery phrase. It was cleared and sent nowhere. This page only takes public addresses.";

/* ---------- step 1: check a token ---------- */

const form = $("check");
const mintInput = $("mint");
const checkMessage = $("check-message");
const sayCheck = (text, isError = false) => sayIn(checkMessage, mintInput, text, isError);

/** The deepest SOL pool DexScreener knows for a token, or null. Market figures only: the page works without them. */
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

/** The wallet that has to sign a change of this token's fees. */
const signerFor = (facts) => (facts.sharing ? facts.sharing.admin : facts.creator);

/** Says which wallet has to sign, and whether the connected one is it. */
function showSignerNote() {
  const facts = state.facts;
  if (!facts) return setText("signer-note", "It has to be the wallet that created the token.");
  const role = facts.sharing ? "the wallet that manages this token's fee split" : "the wallet that created this token";
  setText("signer-note", state.signer === signerFor(facts) ? `This is ${role}.` : `It has to be ${role}: ${signerFor(facts)}`);
}

function showFacts(facts) {
  setText("r-phase", PHASES[facts.phase]);
  if (facts.sharing) {
    const shares = facts.sharing.shares.map((share) => `${share.bps / 100}% ${share.address}`);
    lines("r-paid", shares.length ? shares : ["no wallet listed"], ["through a pump.fun fee split"]);
  } else {
    lines("r-paid", [facts.creator], ["the wallet that created the token"]);
  }
  const routing =
    facts.phase === "migrating" ? ["not right now", "wait until the token's pool is open"]
    : facts.sharing?.locked ? ["locked", "the split can never change again"]
    : facts.spent ? ["used up", "its one change has been made"]
    : ["open", facts.sharing ? "can be set once, by the wallet that manages the split" : "can be set once, by its creator"];
  lines("r-routing", [routing[0]], [routing[1]]);
}

function showMarket(pair) {
  for (const row of document.querySelectorAll("#check-result [data-market]")) row.hidden = !pair;
  const note = $("check-note");
  note.hidden = false;
  if (!pair) {
    note.textContent = "Read from Solana just now. DexScreener does not list this token yet, so there are no market figures.";
    return;
  }
  const price = Number(pair.priceNative);
  const solUsd = Number(pair.priceUsd) / price;
  const volumeSol = solUsd > 0 ? (pair.volume?.h24 ?? 0) / solUsd : 0;
  setText("r-name", `${pair.baseToken?.name ?? "Unknown"} (${pair.baseToken?.symbol ?? "?"})`);
  setText("r-liquidity", `${fmt.sol(pair.liquidity.quote)} SOL`);
  setText("r-volume", `${fmt.sol(volumeSol)} SOL`);
  setText("r-fees", `about ${fmt.sol(volumeSol * CREATOR_FEE)} SOL`);
  note.textContent =
    "Fee routing read from Solana just now, market figures from DexScreener. The fee estimate assumes a 0.5% creator fee on that volume. Your real rate depends on your token's fee tier.";
}

/** Forgets the token that was checked, and everything worked out from it. */
function forgetToken() {
  state.mint = "";
  state.facts = null;
  $("check-result").hidden = true;
  $("check-note").hidden = true;
  showSignerNote();
  showConnect();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (state.busy || state.finished) return;
  const mint = mintInput.value.trim();
  forgetToken();
  refresh();
  if (!ADDRESS.test(mint)) {
    sayCheck("That does not look like a Solana token address. Paste the full mint address.", true);
    return;
  }
  sayCheck("Reading it from Solana.");
  try {
    const lib = await routing();
    const [facts, pair] = await Promise.all([lib.inspect(mint), lookup(mint).catch(() => null)]);
    if (mintInput.value.trim() !== mint) return;
    state.mint = mint;
    state.facts = facts;
    showFacts(facts);
    showMarket(pair);
    $("check-result").hidden = false;
    sayCheck("");
    showSignerNote();
    if (serviceOpen) $("contact").href = contactHref();
    prefill();
    showConnect();
    refresh();
  } catch (error) {
    sayCheck(worded(error) ? error.message : "Could not read the token. Check your connection and try again.", true);
  }
});

mintInput.addEventListener("input", () => {
  if (clearedSecret(mintInput)) return sayCheck(SECRET, true);
  if (checkMessage.dataset.error === "true") sayCheck("");
  // A different address in the field: what was read no longer describes it.
  if (state.mint && mintInput.value.trim() !== state.mint && !state.finished) {
    forgetToken();
    refresh();
  }
});

/* ---------- step 2: the wallet that receives the fees ---------- */

const toInput = $("to");
const toNote = $("to-note");
const TO_NOTE = toNote.innerHTML;
const routeMessage = $("route-message");
const sayRoute = (text, isError = false) => sayIn(routeMessage, null, text, isError);
let filledByPage = "";

/** talon's own wallet is offered for talon's own token, and for any token while the hosted service can take one. */
function prefill() {
  const own = Boolean(config.contract) && state.mint === config.contract;
  const offer = config.wallet && (own || hosted.open);
  if (!offer) {
    if (filledByPage && toInput.value === filledByPage) toInput.value = "";
    filledByPage = "";
    toNote.innerHTML = TO_NOTE;
    return;
  }
  if (!toInput.value.trim() || toInput.value === filledByPage) {
    toInput.value = config.wallet;
    filledByPage = config.wallet;
    toNote.textContent = "talon's bot wallet, filled in for you. Compare it with the wallet shown on the home page before you sign. If you run your own bot, replace it with that bot's wallet.";
  }
}

/** The receiving address as typed: usable, or why not. */
function destination() {
  const value = toInput.value.trim();
  if (!value) return { to: "", problem: "" };
  if (!ADDRESS.test(value)) return { to: "", problem: "That is not a Solana address. Paste the wallet's public address." };
  // talon's wallet is only a place to route another token's fees while the bot can take that token on.
  if (config.wallet && value === config.wallet && !hosted.open && state.mint !== config.contract) {
    if (!hosted.known) return { to: "", problem: "", waiting: "Asking talon's bot whether it can take a new token." };
    const why = serviceOpen
      ? `The hosted service is ${hosted.label}, and routing cannot be undone: fees sent there now would be locked on a wallet whose bot cannot take the token on yet. Try again later, or route to the wallet of a bot you run.`
      : "It only trades the talon token, so another token's fees sent there would never buy that token. Route to the wallet of a bot you run.";
    return { to: "", problem: `That is talon's own bot wallet. ${why}` };
  }
  return { to: value, problem: "" };
}

let typing = 0;
toInput.addEventListener("input", () => {
  clearTimeout(typing);
  if (clearedSecret(toInput)) {
    refresh();
    sayIn(routeMessage, toInput, SECRET, true);
    return;
  }
  if (toInput.value !== filledByPage) toNote.innerHTML = TO_NOTE;
  typing = setTimeout(refresh, 400);
});

/* ---------- step 2: the wallet that signs ---------- */

const walletBox = $("wallets");
let walletsShown = "";

function walletButton(lib, wallet) {
  const button = el("button", "button wallet");
  button.type = "button";
  // A wallet supplies its own icon. Only an inline image is ever shown.
  if (/^data:image\/(svg\+xml|png|webp|gif|jpeg);/.test(wallet.icon)) {
    const icon = el("img");
    icon.src = wallet.icon;
    icon.alt = "";
    icon.width = icon.height = 16;
    button.append(icon);
  }
  button.append(el("span", "", `Connect ${wallet.name}`));
  button.addEventListener("click", async () => {
    if (state.busy || state.finished) return;
    sayRoute(`Approve the connection in ${wallet.name}.`);
    try {
      state.signer = await lib.connect(wallet.id);
    } catch (error) {
      sayRoute(worded(error) ? error.message : `${wallet.name} did not connect. Nothing was shared.`, true);
      return;
    }
    showWallets();
    refresh();
  });
  return button;
}

async function showWallets() {
  showSignerNote();
  if (state.signer) {
    if (walletsShown === `connected:${state.signer}`) return;
    walletsShown = `connected:${state.signer}`;
    const box = el("div", "address signer");
    box.append(el("span", "address-label", "connected"), el("span", "address-value", state.signer));
    const change = el("button", "textbutton", "Use another wallet");
    change.type = "button";
    change.addEventListener("click", () => {
      if (state.busy || state.finished) return;
      state.signer = "";
      showWallets();
      refresh();
    });
    walletBox.replaceChildren(box, change);
    return;
  }
  let lib;
  try {
    lib = await routing();
  } catch {
    walletBox.replaceChildren(el("p", "field-note", "The signing code did not load. Reload the page."));
    return;
  }
  const found = lib.wallets();
  const signature = `list:${found.map((wallet) => wallet.id).join("|")}`;
  if (signature === walletsShown) return;
  walletsShown = signature;
  walletBox.replaceChildren(
    ...(found.length
      ? found.map((wallet) => walletButton(lib, wallet))
      : [el("p", "field-note", "No Solana wallet found in this browser. Open this page where your wallet is installed: a desktop browser with its extension, or the browser built into the wallet's app.")]),
  );
}

/* ---------- step 2: what would be signed ---------- */

const plan = $("plan");
const confirmBox = $("confirm");
const signButton = $("sign");

function updateSign() {
  signButton.disabled = state.busy || state.finished || state.review?.status !== "ready" || !state.signer || !confirmBox.checked;
}
confirmBox.addEventListener("change", updateSign);

/** talon's share of the fees of a token routed to `to` now, in percent: none for talon's own token, or for anyone else's wallet. */
function shareFor(to) {
  return config.wallet && to === config.wallet && state.mint !== config.contract ? cutOf(hosted.hub) : 0;
}

/** The share the plan on screen states: what the creator has read when they sign. */
let shownShare = 0;
function showShare(to) {
  shownShare = shareFor(to);
  $("plan-cut-row").hidden = !shownShare;
  setText("plan-cut", shownShare ? `${percentText(shownShare)} of your token's creator fees, as they arrive` : "");
}

let ticket = 0;
/** Works out again what routing would do, from the token, the two wallets and the network. Signs nothing. */
async function refresh() {
  if (state.finished) return;
  clearTimeout(typing);
  const mine = ++ticket;
  state.review = null;
  plan.hidden = true;
  confirmBox.checked = false;
  updateSign();

  const { to, problem, waiting } = destination();
  if (problem) return sayIn(routeMessage, toInput, problem, true);
  toInput.removeAttribute("aria-invalid");
  if (waiting) return sayRoute(waiting);
  if (!state.facts) return sayRoute(to || state.signer ? "Check your token in step 1 first." : "");
  if (!to) return sayRoute("Enter the wallet that will receive the fees.");

  sayRoute("Asking the network what this would do.");
  let review;
  try {
    const lib = await routing();
    // Before a wallet is connected, the plan is worked out as the wallet that would have to sign.
    review = await lib.review({ mint: state.mint, signer: state.signer || signerFor(state.facts), to });
  } catch (error) {
    if (mine === ticket) sayRoute(worded(error) ? error.message : "Could not reach the Solana network. Try again in a moment.", true);
    return;
  }
  if (mine !== ticket) return;
  state.review = review;
  state.facts = review.facts;
  showFacts(review.facts);
  showSignerNote();

  if (review.status === "blocked") return sayRoute(review.message, true);
  if (review.status === "done") return sayRoute(`${review.message} Step 3 is all that is left.`);

  $("plan-steps").replaceChildren(...review.steps.map((step) => el("li", "", step)));
  setText("plan-cost", `about ${review.costSol.toFixed(4)} SOL`);
  showShare(to);
  const warning = $("plan-warning");
  warning.hidden = !review.warning;
  warning.textContent = review.warning ?? "";
  plan.hidden = false;
  updateSign();
  sayRoute(state.signer ? "" : "Connect the wallet named above to sign.");
}

/* ---------- step 2: sign ---------- */

const STAGES = {
  checking: "Checking it with the network once more.",
  signing: "Approve it in your wallet. Make sure it is the transaction described above.",
  confirming: "Sent. Waiting for the network to confirm it.",
};

function lock(on) {
  state.busy = on;
  for (const node of [mintInput, toInput, confirmBox, form.querySelector("button"), ...walletBox.querySelectorAll("button")]) node.disabled = on;
  updateSign();
}

signButton.addEventListener("click", async () => {
  if (signButton.disabled) return;
  const to = destination().to;
  if (!to) return;
  // Routing to talon's wallet cannot be undone: ask the bot once more, so nothing is signed on terms that have changed.
  if (config.wallet && to === config.wallet && state.mint !== config.contract) {
    signButton.disabled = true;
    await readService(true);
    if (!destination().to) return refresh();
    if (shareFor(to) !== shownShare) {
      showShare(to);
      confirmBox.checked = false;
      updateSign();
      return sayRoute(`talon's share of the fees has changed since this page was opened: ${shownShare ? percentText(shownShare) : "none"} now. Read "What you will sign" again before you sign.`, true);
    }
    updateSign();
    if (signButton.disabled) return;
  }
  lock(true);
  let outcome;
  try {
    const lib = await routing();
    outcome = await lib.route({ mint: state.mint, to }, (stage) => sayRoute(STAGES[stage]));
  } catch (error) {
    lock(false);
    await refresh();
    sayRoute(worded(error) ? error.message : "Something unexpected happened. Check the token again in step 1 before trying anything else.", true);
    return;
  }

  // Done for good: the page stays as it is, showing what the chain now says.
  state.finished = true;
  state.busy = false;
  state.facts = outcome.facts;
  showFacts(outcome.facts);
  plan.hidden = true;
  updateSign();
  const shares = outcome.facts.sharing?.shares ?? [];
  lines("done-to", shares.length ? shares.map((share) => `${share.bps / 100}% ${share.address}`) : [outcome.facts.creator]);
  setText("done-split", outcome.facts.sharing?.locked ? "locked for good" : "not locked");
  $("done-link").href = `https://solscan.io/tx/${outcome.signature}`;
  $("route-result").hidden = false;
  const toTalon = serviceOpen && routedToTalon(outcome.facts);
  sayRoute(
    !outcome.routed
      ? "The transaction went through, but the split read back from Solana is not the one that was asked for. It is shown below."
      : toTalon
        ? "Done. 100% of this token's creator fees now go to talon's wallet, and the split is locked. It is being connected to the bot in step 3."
        : "Done. 100% of this token's creator fees now go to that wallet, and the split is locked. Step 3 is all that is left.",
    !outcome.routed,
  );
  routeMessage.dataset.done = String(outcome.routed);
  showConnect();
  // The bot reads the chain itself, and its node can be a few seconds behind the one that confirmed.
  if (toTalon) connectToken(6);
});

/* ---------- step 3: connect the token to talon's bot ---------- */

const connectButton = $("connect");
const connectMessage = $("connect-message");
const sayConnect = (text, isError = false) => sayIn(connectMessage, null, text, isError);
let connecting = false;

/** True when every creator fee of this token is paid to talon's wallet. */
function routedToTalon(facts) {
  const shares = facts?.sharing?.shares ?? [];
  return Boolean(config.wallet) && shares.length === 1 && shares[0].address === config.wallet && shares[0].bps === 10_000;
}

const listedByBot = () => Boolean(state.mint && hosted.hub?.tokens.some((token) => token.mint === state.mint));

/** Step 3 for the hosted service: what is left to do for the token that was checked. */
function showConnect() {
  if (!serviceOpen) return;
  const listed = listedByBot();
  const routed = routedToTalon(state.facts);
  $("connect-actions").hidden = !(listed || routed);
  connectButton.hidden = listed || !routed;
  const board = $("board-link");
  board.hidden = !listed;
  if (listed) board.href = `index.html?token=${state.mint}#board`;
  if (!listed && !routed && !connecting) {
    sayConnect("");
    delete connectMessage.dataset.done;
  }
  setText(
    "contact-note",
    listed
      ? "The bot trades this token. Its trades and notes are on its board."
      : routed
        ? "This token's creator fees reach talon's wallet. Connect it and the bot starts reading its market within seconds."
        : hosted.open
          ? "Nothing to install. Route the fees to talon's wallet in step 2 and your token is connected here."
          : `The hosted service is ${hosted.label}.`,
  );
}

/** Asks the bot to take the token on. The bot checks the routing on-chain itself: this page's word is not taken for it. */
async function askBot(mint) {
  try {
    const response = await fetch(`${apiBase}/api/tokens`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ mint }),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => null);
    if (response.ok && body?.ok) return { ok: true };
    return {
      ok: false,
      // The bot read the chain and does not see the routing (yet), or could not read it at all.
      again: response.status === 422 || response.status >= 500,
      error: typeof body?.error === "string" ? body.error : "The bot did not answer as expected. Try again in a moment.",
    };
  } catch {
    return { ok: false, again: true, error: "The bot could not be reached. Nothing is lost: the fees wait until the token is connected. Try again in a moment." };
  }
}

async function connectToken(tries = 1) {
  if (connecting || !state.mint) return;
  const mint = state.mint;
  connecting = true;
  connectButton.disabled = true;
  delete connectMessage.dataset.done;
  let answer = { ok: false, again: false, error: "" };
  for (let attempt = 1; attempt <= tries; attempt++) {
    sayConnect(attempt === 1 ? "Connecting your token to the bot." : "The bot does not see the new routing yet. Asking again.");
    answer = await askBot(mint);
    if (answer.ok || !answer.again || attempt === tries) break;
    await new Promise((done) => setTimeout(done, 4000));
  }
  if (answer.ok) await readService(true);
  connecting = false;
  connectButton.disabled = false;
  if (state.mint !== mint) return;
  showConnect();
  if (!answer.ok) return sayConnect(answer.error, true);
  const kept = hosted.hub?.tokens.find((token) => token.mint === mint)?.cutPct;
  const share = kept > 0 ? ` talon keeps ${percentText(kept)} of its creator fees.` : "";
  sayConnect(`Connected. The bot reads your token's market from now on. It watches for about 15 minutes before its first order, and it can only spend fees your token has earned.${share}`);
  connectMessage.dataset.done = "true";
}

connectButton.addEventListener("click", () => connectToken());

/* ---------- start ---------- */

readService().then(() => {
  showConnect();
  if (state.busy || state.finished) return;
  prefill();
  refresh();
});

function start() {
  showWallets();
  // Wallets announce themselves at their own pace, and one may be unlocked later in another tab.
  setTimeout(showWallets, 800);
  setTimeout(showWallets, 2500);
  window.addEventListener("focus", showWallets);
}
if (document.readyState === "complete") start();
else window.addEventListener("load", start);
