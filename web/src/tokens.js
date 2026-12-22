import * as fmt from "./format.js";
import { $, el, externalLink, initSite, renderList, setText, tokens } from "./site.js";

const REFRESH_MS = 15_000;
const MODE_TAG = { sim: "simulated", paper: "practice run" };

initSite();

/** Reads one token's public board from its bot. Returns null when the bot does not answer. */
async function read(token) {
  const base = (token.apiUrl || "").replace(/\/+$/, "");
  if (!base) return null;
  try {
    const response = await fetch(`${base}/api/state`, { signal: AbortSignal.timeout(5000), cache: "no-store" });
    if (!response.ok) return null;
    const state = await response.json();
    return state && typeof state.mode === "string" && state.treasury ? state : null;
  } catch {
    return null;
  }
}

function cell(text, className = "num") {
  return el("td", className, text);
}

function row({ token, state }) {
  const tr = el("tr");
  const name = el("th");
  name.scope = "row";
  name.append(
    el("span", "token-name", token.name || token.ticker || fmt.shortAddress(token.mint)),
    el("span", "token-sub", [token.ticker, fmt.shortAddress(token.mint)].filter(Boolean).join("  ")),
  );
  tr.append(name);

  if (!state) {
    const status = cell("offline", "");
    status.colSpan = 7;
    status.classList.add("dim");
    tr.append(status);
    return tr;
  }

  const status = el("td");
  const code = el("span", "status", state.status);
  code.dataset.active = String(state.status !== "PERCHED");
  status.append(code);
  if (MODE_TAG[state.mode]) status.append(el("span", "token-sub", MODE_TAG[state.mode]));
  const treasury = state.treasury;
  const wallet = cell("");
  wallet.append(fmt.sol(treasury.sol + treasury.tokenValueSol));
  if (token.wallet) wallet.append(el("br"), externalLink(`https://solscan.io/account/${token.wallet}`, "wallet"));
  tr.append(
    status,
    cell(fmt.percent(state.drawdown)),
    cell(fmt.sol(treasury.feesClaimedSol)),
    cell(treasury.buys.toLocaleString("en-US")),
    cell(treasury.sells.toLocaleString("en-US")),
    wallet,
    cell(fmt.signedSol(treasury.realizedPnlSol + treasury.unrealizedPnlSol)),
  );
  return tr;
}

async function refresh() {
  const rows = await Promise.all(tokens.map(async (token) => ({ token, state: await read(token) })));

  // Totals count real money only: practice runs and simulations are listed but not added up.
  const live = rows.filter((r) => r.state?.mode === "live");
  setText("total-tokens", String(tokens.length));
  setText("total-fees", fmt.sol(live.reduce((sum, r) => sum + r.state.treasury.feesClaimedSol, 0)));
  setText("total-buys", live.reduce((sum, r) => sum + r.state.treasury.buys, 0).toLocaleString("en-US"));
  setText("total-sells", live.reduce((sum, r) => sum + r.state.treasury.sells, 0).toLocaleString("en-US"));

  setText("list-cap", tokens.length === 1 ? "1 token" : `${tokens.length} tokens`);
  $("table-wrap").hidden = tokens.length === 0;
  $("empty").hidden = tokens.length > 0;
  renderList(
    $("tokens"),
    rows,
    rows.map((r) => `${r.token.mint}:${r.state ? `${r.state.status}${r.state.t}` : "off"}`).join("|"),
    row,
    null,
  );
}

refresh();
if (tokens.length) setInterval(refresh, REFRESH_MS);
