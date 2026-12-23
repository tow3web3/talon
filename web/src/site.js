/** Shared by every page: the launch config, small DOM helpers, and the bits of chrome that depend on the config. */

export const config = window.TALON ?? {};
export const ticker = config.ticker || "$talon";
export const tokens = Array.isArray(config.tokens) ? config.tokens.filter((t) => t && t.mint) : [];
export const contact = config.links?.contact || "";
/** Open only when switched on in the config, with a wallet to route fees to and a way to reach the team. */
export const serviceOpen = Boolean(config.serviceOpen && config.wallet && contact);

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
