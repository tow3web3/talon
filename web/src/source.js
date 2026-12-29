/**
 * Where the board's numbers come from. Two sources with the same shape:
 *   - the bot's public API (a snapshot, then a live stream of events), for the site's own
 *     token or, when the bot trades several, for the one named by its address
 *   - the built-in demo: the same engine running on a made-up market, in this tab
 * Each returns { rawUrl, state(), subscribe(onUpdate, onEvent) }. rawUrl is the bot's public
 * JSON, or null for the demo.
 */

const DEMO_SPEED = 120; // simulated seconds per real second
const DEMO_TICK_MS = 250;

async function fetchState(base, query) {
  const response = await fetch(`${base}/api/state${query}`, { signal: AbortSignal.timeout(3000), cache: "no-store" });
  if (!response.ok) throw new Error(`state ${response.status}`);
  const state = await response.json();
  if (!state || typeof state.mode !== "string" || !Array.isArray(state.series)) throw new Error("not a talon bot");
  return state;
}

async function connectBot(base, mint) {
  const query = mint ? `?mint=${encodeURIComponent(mint)}` : "";
  let state = await fetchState(base, query);
  const updates = new Set();
  const events = new Set();
  const changed = () => updates.forEach((fn) => fn());

  let refreshTimer = 0;
  const refresh = () => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(async () => {
      try {
        state = await fetchState(base, query);
        changed();
      } catch {
        // Keep showing the last good state; the next event or poll retries.
      }
    }, 250);
  };

  const stream = new EventSource(`${base}/api/stream${query}`);
  stream.addEventListener("snapshot", (e) => {
    state = JSON.parse(e.data);
    changed();
  });
  stream.addEventListener("tick", (e) => {
    const tick = JSON.parse(e.data);
    state.t = tick.t;
    state.price = tick.price;
    state.status = tick.status;
    const last = state.series[state.series.length - 1];
    if (!last || tick.t - last[0] >= 60_000) state.series.push([tick.t, tick.price]);
    changed();
  });
  for (const type of ["trade", "fees", "journal"]) {
    stream.addEventListener(type, (e) => {
      const event = JSON.parse(e.data);
      events.forEach((fn) => fn(event));
      refresh();
    });
  }
  // The stream carries price and status; totals and levels come from a periodic full read.
  setInterval(refresh, 8000);

  return {
    rawUrl: `${base}/api/state${query}`,
    state: () => state,
    subscribe(onUpdate, onEvent) {
      updates.add(onUpdate);
      if (onEvent) events.add(onEvent);
    },
  };
}

async function connectDemo() {
  if (!window.TalonSim) throw new Error("demo unavailable");
  const demo = await window.TalonSim.createDemo({ prewarmHours: 36 });
  const updates = new Set();
  const events = new Set();
  let live = false;
  demo.on((event) => {
    if (live && event.type !== "tick") events.forEach((fn) => fn(event));
  });
  live = true;

  let busy = false;
  let last = performance.now();
  setInterval(async () => {
    if (busy || document.hidden) {
      last = performance.now();
      return;
    }
    busy = true;
    const now = performance.now();
    // Never try to catch up more than a second of real time after a stall.
    const elapsed = Math.min(1000, now - last);
    last = now;
    await demo.advance((elapsed / 1000) * DEMO_SPEED);
    busy = false;
    updates.forEach((fn) => fn());
  }, DEMO_TICK_MS);

  return {
    rawUrl: null,
    state: () => demo.snapshot(),
    subscribe(onUpdate, onEvent) {
      updates.add(onUpdate);
      if (onEvent) events.add(onEvent);
    },
  };
}

/**
 * The site's own board falls back to the demo when no bot answers. A board asked for by
 * token address shows that token or nothing: a made-up market must never stand in for it.
 */
export async function connect(config, mint = "") {
  const base = (config.apiUrl || "").replace(/\/+$/, "");
  if (mint) return connectBot(base, mint);
  try {
    return await connectBot(base, "");
  } catch {
    return connectDemo();
  }
}
