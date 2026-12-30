import { createChart } from "./chart.js";
import * as fmt from "./format.js";
import { $, ADDRESS, config, connectedCount, copyOnClick, cutOf, el, externalLink, initSite, percentText, readHub, renderList, service, setText, ticker } from "./site.js";
import { connect } from "./source.js";

/* ---------- words ---------- */

// The bot's four states, and what each means in plain words.
const STATUS = {
  PERCHED: "waiting for a fall",
  CIRCLING: "fall spotted, waiting for it to slow",
  STOOPING: "buying now",
  SOARING: "selling a little into the climb",
};

const MODE = {
  sim: {
    tag: "simulated market",
    clock: "sim clock",
    note: "Demo. A made-up market and the bot's real rules, running 120 times faster than real time. None of these trades are real.",
    noAi: " The AI is not connected in this demo: a built-in rulebook stands in for it.",
  },
  paper: {
    tag: "real prices, pretend money",
    clock: "last seen",
    note: "Practice run. The prices are real and live, the money is pretend, and no orders are sent.",
  },
  live: {
    tag: "live",
    clock: "last seen",
    note: "Live. Every trade below is on-chain in the public wallet.",
  },
};

const LEVEL_STATE = { armed: "armed", fired: "bought" };
const SOURCE = { claude: "Claude", rules: "built-in rulebook", system: "system" };
const LOG_SOURCE = { claude: "claude", rules: "rulebook", system: "system" };
const LOG_LINES = 16;
const NEUTRAL = { depthScale: 1, sizeScale: 1, minProfit: 0.12, sellParticipation: 0.1 };
const MERGE_MS = 10 * 60_000;

/* ---------- static bits from the config ---------- */

initSite();

// `?token=<address>` turns the live parts of this page into the board of another token the bot trades.
const asked = new URLSearchParams(location.search).get("token") ?? "";
const viewed = ADDRESS.test(asked) && asked !== config.contract ? asked : "";
const shownContract = viewed || config.contract;

if (shownContract) {
  const button = $("contract");
  const value = $("contract-value");
  button.disabled = false;
  button.setAttribute("aria-label", `Copy the contract address ${shownContract}`);
  value.textContent = fmt.shortAddress(shownContract);
  copyOnClick(button, value, shownContract);
}

if (config.links?.buy && !viewed) {
  const buy = $("buy-link");
  buy.href = config.links.buy;
  buy.textContent = `Buy ${ticker}`;
  buy.target = "_blank";
  buy.rel = "noopener";
  buy.hidden = false;
}

function showWallet(address) {
  const wallet = $("wallet");
  if (!address || !wallet.hidden) return;
  wallet.hidden = false;
  wallet.append("Wallet: ", externalLink(`https://solscan.io/account/${address}`, fmt.shortAddress(address)));
}
if (!viewed) showWallet(config.wallet);

if (viewed) {
  // Names come from a public listing and are shown as plain text, never as markup.
  const name = (entry) => (entry?.name ? `${entry.name}${entry.ticker ? ` (${entry.ticker})` : ""}` : entry?.ticker || fmt.shortAddress(viewed));
  const say = (entry) => {
    setText("viewing-name", name(entry));
    setText("t-ticker", entry?.ticker || "tokens");
    document.title = `${name(entry)}: its board on talon`;
  };
  $("viewing").hidden = false;
  say(null);
  readHub().then((hub) => {
    const entry = hub?.tokens.find((token) => token.mint === viewed);
    if (entry) say(entry);
    showWallet(hub?.wallet);
  });
}

service().then(({ label, hub }) => {
  setText("service-cap", label);
  setText("service-count", String(connectedCount(hub)));
  // The bot states its own cut. With no answer from it, the page restates nothing.
  if (hub) setText("service-cut", cutOf(hub) ? `${percentText(cutOf(hub))} of the fees` : "no cut");
});

/* ---------- the board ---------- */

const chart = createChart($("chart"), $("tooltip"));

for (const button of document.querySelectorAll(".ranges button")) {
  button.addEventListener("click", () => {
    for (const other of document.querySelectorAll(".ranges button")) other.setAttribute("aria-pressed", String(other === button));
    chart.setRange(Number(button.dataset.range));
  });
}

/** Trades and notes as one timeline. Slices of the same order are folded into one line. */
function timeline(state) {
  const entries = [];
  let run = null;
  for (const trade of state.trades) {
    if (run && run.side === trade.side && run.tier === trade.tier && trade.t - run.t <= MERGE_MS) {
      run.sol += trade.sol;
      run.count += 1;
      run.t = trade.t;
      run.reason = trade.reason;
      run.signature = trade.signature ?? run.signature;
    } else {
      run = { kind: "trade", t: trade.t, side: trade.side, tier: trade.tier, sol: trade.sol, count: 1, reason: trade.reason, signature: trade.signature };
      entries.push(run);
    }
  }
  for (const note of state.journal) entries.push({ kind: "note", t: note.t, source: note.source, note: note.note });
  return entries.sort((a, b) => a.t - b.t).slice(-LOG_LINES);
}

function logLine(entry, fresh) {
  const li = el("li", fresh ? "is-new" : "");
  const time = el("time", "", fmt.clock(entry.t));
  time.dateTime = new Date(entry.t).toISOString();
  const body = el("span");
  if (entry.kind === "trade") {
    const buy = entry.side === "buy";
    const mark = el("span", `mk ${buy ? "mk-buy" : "mk-sell"}`);
    mark.setAttribute("aria-hidden", "true");
    const reason = entry.reason ? entry.reason[0].toLowerCase() + entry.reason.slice(1) : "";
    const details = [entry.count > 1 ? `in ${entry.count} trades` : "", buy && entry.tier ? `level ${entry.tier}` : "", reason];
    body.append(mark, el("b", "", `${buy ? "bought" : "sold"} ${fmt.sol(entry.sol)} SOL`), ` ${details.filter(Boolean).join(", ")}`);
    // A real trade links to its transaction, so anyone can check it on-chain.
    if (entry.signature) body.append(" ", externalLink(`https://solscan.io/tx/${entry.signature}`, entry.count > 1 ? "last tx" : "tx"));
  } else {
    body.append(`${LOG_SOURCE[entry.source] ?? "system"}: ${entry.note}`);
  }
  li.append(time, body);
  return li;
}

/** A call's settings in words: only the dials that differ from the defaults. */
function settingsOf(call) {
  const d = call.dials;
  const differs = (key) => Math.abs(d[key] - NEUTRAL[key]) > 0.004;
  const parts = [
    differs("depthScale") ? `fall needed ×${d.depthScale.toFixed(2)}` : "",
    differs("sizeScale") ? `buy size ×${d.sizeScale.toFixed(2)}` : "",
    differs("minProfit") ? `profit to sell ${fmt.percent(d.minProfit, 0)}` : "",
    differs("sellParticipation") ? `sells ${fmt.percent(d.sellParticipation, 0)} of buying` : "",
    d.pauseBuys ? "buying paused" : "",
    d.pauseSells ? "selling paused" : "",
  ].filter(Boolean);
  return (parts.join(", ") || "defaults") + (call.limited?.length ? " (held back by the risk limits)" : "");
}

/** What the bot traded in the hour after a call. */
function tradedIn(outcome) {
  const parts = [
    outcome.buys ? `bought ${fmt.sol(outcome.buySol)} SOL` : "",
    outcome.sells ? `sold for ${fmt.sol(outcome.sellSol)} SOL` : "",
  ].filter(Boolean);
  return parts.join(", ") || "no trades";
}

function recordRow(call) {
  const tr = el("tr");
  const time = el("th", "", fmt.stamp(call.t).slice(5, 16));
  time.scope = "row";
  const read = el("td");
  read.append(el("span", "token-name", call.regime), el("span", "token-sub", SOURCE[call.source] ?? ""));
  tr.append(
    time,
    read,
    el("td", "", settingsOf(call)),
    el("td", "num", call.outcome ? fmt.signedPercent(call.outcome.ret) : "measuring"),
    el("td", "", call.outcome ? tradedIn(call.outcome) : ""),
  );
  return tr;
}

function emptyRecord() {
  const tr = el("tr");
  const td = el("td", "empty", "No calls yet. The first one comes once the bot has watched the market for a while.");
  td.colSpan = 5;
  tr.append(td);
  return tr;
}

let lastMode = null;
let lastBrain = null;
let lastStatus = null;
let newestLogged = null; // time of the newest log line already shown

function render(state) {
  const mode = MODE[state.mode] ?? MODE.sim;
  // Who is tuning the bot: Claude once it has written a note, otherwise the stand-in rulebook.
  const brain = state.journal.some((entry) => entry.source === "claude") ? "claude" : "rules";
  if (state.mode !== lastMode || brain !== lastBrain) {
    lastMode = state.mode;
    lastBrain = brain;
    setText("mode-tag", mode.tag);
    setText("board-note", mode.note + (brain === "rules" ? (mode.noAi ?? "") : ""));
    setText("now-brain", brain === "claude" ? "Claude AI" : "rulebook, AI not connected");
  }

  // Right now
  if (state.status !== lastStatus) {
    lastStatus = state.status;
    const status = $("status");
    status.textContent = state.status;
    status.dataset.active = String(state.status !== "PERCHED");
    setText("status-gloss", STATUS[state.status] ?? "");
  }
  setText("now-price", fmt.price(state.price));
  setText("now-change", state.market.ret24h ? `${fmt.signedPercent(state.market.ret24h)} 24h` : "");
  setText("now-drawdown", fmt.percent(state.drawdown));
  const next = state.tiers.find((tier) => tier.state !== "fired");
  setText(
    "now-next",
    !state.ready
      ? "warming up"
      : next
        ? `at −${fmt.percent(next.depth)}, ${fmt.price(state.refHigh * (1 - next.depth))} SOL`
        : "all levels bought",
  );
  setText("now-ready", fmt.sol(state.treasury.warChestSol));
  setText("now-volume", Math.round(state.market.volume24hSol).toLocaleString("en-US"));

  chart.setData({
    series: state.series,
    trades: state.trades,
    tiers: state.tiers,
    price: state.price,
    refHigh: state.refHigh,
    now: state.t,
  });

  // Buy levels: where price is now, then every level, all on one scale.
  const deepest = Math.max(state.drawdown, ...state.tiers.map((tier) => tier.depth), 0.01);
  const rows = [
    { name: "now", depth: state.drawdown, spends: "", state: "now" },
    ...state.tiers.map((tier, i) => ({
      name: LEVEL_STATE[tier.state] ? `${i + 1} ${LEVEL_STATE[tier.state]}` : String(i + 1),
      depth: tier.depth,
      spends: fmt.percent(tier.size, 0),
      state: tier.state,
    })),
  ];
  renderList(
    $("levels"),
    rows,
    rows.map((row) => `${row.name}${row.depth.toFixed(3)}${row.spends}`).join("|"),
    (row) => {
      const tr = el("tr");
      tr.dataset.state = row.state;
      const name = el("th", "", row.name);
      name.scope = "row";
      const depth = el("td");
      const wrap = el("span", "depth");
      const bar = el("span", "depth-bar");
      const fill = el("i");
      fill.style.width = `${Math.min(100, (row.depth / deepest) * 100).toFixed(1)}%`;
      bar.append(fill);
      wrap.append(bar, el("span", "depth-value", fmt.percent(row.depth)));
      depth.append(wrap);
      tr.append(name, depth, el("td", "num", row.spends));
      return tr;
    },
    null,
  );

  // Live log, oldest first so the newest line sits at the bottom like a terminal.
  setText("log-clock", `${mode.clock} ${fmt.stamp(state.t)}`);
  const entries = timeline(state);
  const newest = entries.length ? entries[entries.length - 1] : null;
  const seenUpTo = newestLogged;
  renderList(
    $("log"),
    entries,
    `${entries.length}:${newest?.t ?? 0}:${newest?.count ?? 0}`,
    (entry) => logLine(entry, seenUpTo !== null && entry.t > seenUpTo),
    el("li", "empty", state.ready ? "No trades yet. Waiting for the first real fall." : "Warming up. The bot watches for a while before it trades."),
  );
  newestLogged = newest?.t ?? 0;

  // Treasury
  const treasury = state.treasury;
  setText("t-sol", fmt.sol(treasury.sol));
  setText("t-tokens", fmt.tokens(treasury.tokens));
  setText("t-tokens-value", treasury.tokens > 0 ? `worth ${fmt.sol(treasury.tokenValueSol)} SOL` : "");
  setText("t-fees", fmt.sol(treasury.feesClaimedSol));
  setText("t-buys", treasury.buys.toLocaleString("en-US"));
  setText("t-sells", treasury.sells.toLocaleString("en-US"));
  // Realised plus unrealised: what the treasury is worth now minus what went into it.
  setText("t-result", fmt.signedSol(treasury.realizedPnlSol + treasury.unrealizedPnlSol));

  // Dials
  const d = state.tunables;
  const dials = [
    ["Fall needed to buy", `×${d.depthScale.toFixed(2)}`],
    ["Size of each buy", `×${d.sizeScale.toFixed(2)}`],
    ["Profit needed to sell", fmt.percent(d.minProfit, 0)],
    ["Share of buying sold into", fmt.percent(d.sellParticipation, 0)],
    ["Buying", d.pauseBuys ? "paused" : "on"],
    ["Selling", d.pauseSells ? "paused" : "on"],
  ];
  setText("dials-cap", state.regime ? `market: ${state.regime}` : "\u00a0");
  renderList(
    $("dials"),
    dials,
    dials.map((dial) => dial[1]).join("|"),
    ([name, value]) => {
      const row = el("div");
      row.append(el("dt", "", name), el("dd", "", value));
      return row;
    },
    null,
  );

  // Notes, newest first
  const notes = state.journal.slice(-4).reverse();
  renderList(
    $("notes"),
    notes,
    `${notes.length}:${notes[0]?.t ?? 0}`,
    (entry) => {
      const li = el("li");
      li.append(
        el("p", "note-meta", `${fmt.stamp(entry.t)}, ${SOURCE[entry.source] ?? SOURCE.system}`),
        el("p", "note-text", entry.note),
      );
      return li;
    },
    el("li", "empty", "Nothing written yet."),
  );

  // The strategist's calls, newest first, each with what followed it
  const calls = (state.decisions ?? []).slice().reverse();
  renderList($("record"), calls, calls.map((call) => `${call.t}${call.outcome ? "g" : "p"}`).join("|"), recordRow, emptyRecord());
}

/* ---------- go ---------- */

async function start() {
  try {
    const source = await connect(config, viewed);
    if (source.rawUrl) {
      const raw = $("raw-link");
      raw.href = source.rawUrl;
      raw.hidden = false;
    }
    render(source.state());
    source.subscribe(() => render(source.state()));
  } catch (error) {
    console.error(error);
    setText("mode-tag", "offline");
    if (viewed) setText("viewing-text", `No board to show for ${fmt.shortAddress(viewed)}.`);
    setText(
      "board-note",
      viewed
        ? "No board for this token: the bot does not trade it, or it is not answering right now. Check the address, or refresh the page to try again."
        : "The board could not load. Refresh the page to try again.",
    );
  }
}

start();
