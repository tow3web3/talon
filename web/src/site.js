/** Shared by every page: the launch config, small DOM helpers, and the bits of chrome that depend on the config. */

export const config = window.TALON ?? {};
export const ticker = config.ticker || "$talon";
export const tokens = Array.isArray(config.tokens) ? config.tokens.filter((t) => t && t.mint) : [];
/** Where token creators reach the team: a contact link, or failing that the project's Telegram or X. */
export const contact = config.links?.contact || config.links?.telegram || config.links?.x || "";
/** Switched on in the config, with a wallet to route fees to and a way to reach the team. The bot has the last word: see `service()`. */
export const serviceOpen = Boolean(config.serviceOpen && config.wallet && contact);
export const apiBase = (config.apiUrl || "").replace(/\/+$/, "");
export const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

let hubRead;
/**
 * The bot's own list of the tokens it trades: { wallet, mode, max, cut, tokens }.
 * Null when no bot answers, or when the bot trades a single token and keeps no list.
 */
export function readHub(fresh = false) {
  if (fresh || !hubRead) {
    hubRead = (async () => {
      try {
        const response = await fetch(`${apiBase}/api/tokens`, { signal: AbortSignal.timeout(5000), cache: "no-store" });
        if (!response.ok) return null;
        const hub = await response.json();
        return hub && typeof hub.wallet === "string" && Array.isArray(hub.tokens) ? hub : null;
      } catch {
        return null;
      }
    })();
  }
  return hubRead;
}

/**
 * Whether talon's wallet can be offered to another token right now. Routing cannot be undone,
 * so the wallet is only offered while the bot behind it answers, sends real orders from that
 * same wallet, and has room for one more token.
 */
export async function service(fresh = false) {
  const hub = await readHub(fresh);
  if (!serviceOpen) return { open: false, label: "not open yet", hub };
  if (!hub) return { open: false, label: "not reachable right now", hub };
  if (hub.wallet !== config.wallet || hub.mode !== "live") return { open: false, label: "not open yet", hub };
  if (hub.tokens.length >= hub.max) return { open: false, label: "full for now", hub };
  return { open: true, label: "open", hub };
}

/** The share of a newly connected token's creator fees the bot says it keeps, in percent. A bot that says nothing keeps none. */
export function cutOf(hub) {
  const cut = Number(hub?.cut);
  return Number.isFinite(cut) && cut > 0 ? cut : 0;
}

/** A percentage as people write it: 2%, 1.5%. */
export function percentText(value) {
  return `${Number(value.toFixed(2))}%`;
}

/** Fills every statement about the service's cut from what the bot itself reports, so the page cannot say otherwise. */
export function showCut(hub) {
  const cut = cutOf(hub);
  const text = cut
    ? `talon keeps ${percentText(cut)} of your token's creator fees as they reach the wallet. The other ${percentText(100 - cut)} is your token's: it pays for its buys and for the network fees of its own trades. The rate a token connects at stays its rate, and a later change applies only to tokens connected after it.`
    : "talon takes no cut. Your token's fees pay for its buys and for the network fees of its own trades, and nothing else.";
  for (const node of document.querySelectorAll("[data-cut-text]")) if (node.textContent !== text) node.textContent = text;
  for (const node of document.querySelectorAll("[data-cut-clause]")) node.hidden = (node.dataset.cutClause === "none") === Boolean(cut);
}

/** How many tokens are connected: the bot's own list, plus any listed by hand in the config. */
export function connectedCount(hub) {
  const listed = new Set((hub?.tokens ?? []).map((token) => token.mint));
  return listed.size + tokens.filter((token) => !listed.has(token.mint)).length;
}

export const $ = (id) => document.getElementById(id);

export function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function setText(id, text) {
  const node = $(id);
  if (node && node.textContent !== text) node.textContent = text;
}

export function externalLink(href, text) {
  const link = el("a", "", text);
  link.href = href;
  link.target = "_blank";
  link.rel = "noopener";
  return link;
}

/** Rebuilds a list only when its content actually changed, so nothing flickers between updates. */
const signatures = new WeakMap();
export function renderList(list, items, signature, build, emptyNode) {
  if (signatures.get(list) === signature) return;
  signatures.set(list, signature);
  list.replaceChildren(...(items.length ? items.map(build) : emptyNode ? [emptyNode] : []));
}

/** Copies text on click and says so for a moment. */
export function copyOnClick(button, label, text) {
  button.addEventListener("click", async () => {
    const before = label.textContent;
    try {
      await navigator.clipboard.writeText(text);
      label.textContent = "copied";
    } catch {
      label.textContent = text;
    }
    setTimeout(() => (label.textContent = before), 1600);
  });
}

export function initSite() {
  for (const node of document.querySelectorAll("[data-ticker]")) node.textContent = ticker;
  // Links to the source code follow the config, so a fork only has to change one line.
  const github = config.links?.github;
  if (github) {
    for (const node of document.querySelectorAll('[data-link="github"]')) node.href = github;
    for (const node of document.querySelectorAll('[data-link="github-guide"]')) node.href = `${github}#go-live`;
  }
  const footer = $("footer-links");
  if (footer) {
    for (const name of ["x", "telegram", "github"]) {
      if (config.links?.[name]) footer.append(externalLink(config.links[name], name));
    }
  }
}
