import * as fmt from "./format.js";
import { $, apiBase, connectedCount, el, externalLink, initSite, percentText, readHub, renderList, setText, tokens } from "./site.js";

const REFRESH_MS = 15_000;
const MODE_TAG = { sim: "simulated", paper: "practice run" };

initSite();

/** Reads one token's public board from its own bot. Returns null when the bot does not answer. */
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

/** A token from the bot's own list, in the shape the table is drawn from. */
function fromHub(entry, hub) {
  const token = { mint: entry.mint, name: entry.name, ticker: entry.ticker, wallet: hub.wallet, board: `index.html?token=${entry.mint}#board` };
  if (!entry.status) return { token, state: null, problem: "not readable right now" };
  return {
    token,
    state: {
      mode: entry.mode,
      status: entry.status,
      t: entry.updatedAt,
      drawdown: entry.drawdown,
      treasury: {
        sol: entry.treasurySol,
        tokenValueSol: entry.positionSol,
        feesClaimedSol: entry.feesClaimedSol,
        cutSol: entry.cutSol ?? 0,
        cutPct: entry.cutPct ?? 0,
        buys: entry.buys,
        sells: entry.sells,
        realizedPnlSol: entry.realizedPnlSol,
        unrealizedPnlSol: entry.unrealizedPnlSol ?? 0,
      },
    },
  };
}

function cell(text, className = "num") {
  return el("td", className, text);
}

function row({ token, state, problem }) {
  const tr = el("tr");
  const name = el("th");
  name.scope = "row";
  const title = token.name || token.ticker || fmt.shortAddress(token.mint);
  // A token the bot lists links to its own board.
  const label = token.board ? el("a", "token-name", title) : el("span", "token-name", title);
  if (token.board) label.href = token.board;
  // A token with no name is listed by its address, which is then not repeated under it.
  const address = token.name || token.ticker ? fmt.shortAddress(token.mint) : "";
  name.append(label, el("span", "token-sub", [token.name ? token.ticker : "", address].filter(Boolean).join("  ") || "no name listed yet"));
  tr.append(name);

  if (!state) {
    const status = cell(problem ?? "offline", "");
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
  // What reached the token, and under it what the service kept on the way, at the rate the token connected at.
  const fees = cell(fmt.sol(treasury.feesClaimedSol));
  if (treasury.cutPct > 0) fees.append(el("span", "token-sub", `talon kept ${fmt.sol(treasury.cutSol, 4)} (${percentText(treasury.cutPct)})`));
  tr.append(
    status,
    cell(fmt.percent(state.drawdown)),
    fees,
    cell(treasury.buys.toLocaleString("en-US")),
    cell(treasury.sells.toLocaleString("en-US")),
    wallet,
    cell(fmt.signedSol(treasury.realizedPnlSol + treasury.unrealizedPnlSol)),
  );
  return tr;
}

async function refresh() {
  // The bot's own list first, then any token listed by hand in the config that the bot does not know.
  const hub = await readHub(true);
  const listed = new Set((hub?.tokens ?? []).map((entry) => entry.mint));
  const rows = [
    ...(hub?.tokens ?? []).map((entry) => fromHub(entry, hub)),
    ...(await Promise.all(tokens.filter((token) => !listed.has(token.mint)).map(async (token) => ({ token, state: await read(token) })))),
  ];
  const count = connectedCount(hub);

  // Totals count real money only: practice runs and simulations are listed but not added up.
  const live = rows.filter((r) => r.state?.mode === "live");
  setText("total-tokens", String(count));
  setText("total-fees", fmt.sol(live.reduce((sum, r) => sum + r.state.treasury.feesClaimedSol, 0)));
  setText("total-buys", live.reduce((sum, r) => sum + r.state.treasury.buys, 0).toLocaleString("en-US"));
  setText("total-sells", live.reduce((sum, r) => sum + r.state.treasury.sells, 0).toLocaleString("en-US"));

  setText("list-cap", count === 1 ? "1 token" : `${count} tokens`);
  $("table-wrap").hidden = count === 0;
  $("empty").hidden = count > 0;
  renderList(
    $("tokens"),
    rows,
    rows.map((r) => `${r.token.mint}:${r.token.name ?? ""}:${r.state ? `${r.state.status}${r.state.t}${r.state.treasury.cutSol ?? ""}` : "off"}`).join("|"),
    row,
    null,
  );
}

// The list can grow while the page is open, so it is read again as long as there is a bot to ask.
refresh().then(async () => {
  if (tokens.length || apiBase || (await readHub())) setInterval(refresh, REFRESH_MS);
});
