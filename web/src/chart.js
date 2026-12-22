import * as fmt from "./format.js";

const BG = "#0c0c0c";
const TEXT = "#ededed";
const DIM = "#858585";
const GRID = "#1a1a1a";
const RULE = "#444444";
const BUY = "#ee6a3b";
const SELL = "#4a98dc";
const FONT = '12px "Geist Mono", ui-monospace, Menlo, monospace';
const PAD = { left: 0, right: 78, top: 20, bottom: 28 };
const BUCKET_PX = 14;

/** Index of the last series point at or before a time. */
function indexAt(series, t) {
  let lo = 0;
  let hi = series.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (series[mid][0] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * The price chart: one line, the bot's buys as up-triangles under it, its sells as
 * down-triangles over it, a dashed line at the 12-hour high that falls are measured from,
 * and a dotted line at each buy level under that high.
 */
export function createChart(canvas, tooltip) {
  const ctx = canvas.getContext("2d");
  let data = null;
  let rangeHours = 24;
  let hover = null; // pointer x in CSS pixels, or null
  let view = null; // geometry of the last draw, for hit-testing

  function triangle(x, y, r, up) {
    const d = up ? 1 : -1;
    ctx.beginPath();
    ctx.moveTo(x, y - r * d);
    ctx.lineTo(x + r * 0.95, y + r * 0.75 * d);
    ctx.lineTo(x - r * 0.95, y + r * 0.75 * d);
    ctx.closePath();
  }

  function hline(yy, from, to) {
    ctx.beginPath();
    ctx.moveTo(from, yy);
    ctx.lineTo(to, yy);
    ctx.stroke();
  }

  /** Text with a patch of background behind it, so a line passing under it stays readable. */
  function label(text, x, y, color) {
    const width = ctx.measureText(text).width;
    ctx.fillStyle = BG;
    ctx.globalAlpha = 0.82;
    ctx.fillRect(x - 3, y - 8, width + 6, 16);
    ctx.globalAlpha = 1;
    ctx.fillStyle = color;
    ctx.fillText(text, x, y);
  }

  function draw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!width || !height) return;
    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.font = FONT;
    ctx.textBaseline = "middle";
    ctx.setLineDash([]);
    view = null;

    if (!data || data.series.length < 2) {
      ctx.fillStyle = DIM;
      ctx.textAlign = "center";
      ctx.fillText("waiting for the first prices", width / 2, height / 2);
      return;
    }

    const series = data.series;
    const tiers = data.tiers ?? [];
    const t1 = Math.max(data.now, series[series.length - 1][0]);
    const t0 = Math.max(t1 - rangeHours * 3_600_000, series[0][0]);
    const first = indexAt(series, t0);

    let lo = data.price;
    let hi = Math.max(data.price, data.refHigh || 0);
    for (let i = first; i < series.length; i++) {
      lo = Math.min(lo, series[i][1]);
      hi = Math.max(hi, series[i][1]);
    }
    // Keep the next buy level in view when that does not flatten the price line.
    const next = tiers.find((tier) => tier.state !== "fired");
    if (next && data.refHigh > 0) {
      const level = data.refHigh * (1 - next.depth);
      if (level < lo && hi - level <= 3 * (hi - lo || hi * 0.01)) lo = level;
    }
    const margin = (hi - lo || hi * 0.01) * 0.12;
    lo -= margin;
    hi += margin * 0.7;

    const plotW = width - PAD.left - PAD.right;
    const plotH = height - PAD.top - PAD.bottom;
    const right = PAD.left + plotW;
    const x = (t) => PAD.left + ((t - t0) / (t1 - t0 || 1)) * plotW;
    const y = (p) => PAD.top + (1 - (p - lo) / (hi - lo)) * plotH;
    const nowY = y(data.price);

    // Quiet horizontal guides, prices in the right gutter.
    ctx.lineWidth = 1;
    ctx.textAlign = "left";
    for (let i = 0; i <= 3; i++) {
      const p = lo + ((hi - lo) * i) / 3;
      const gy = Math.round(y(p)) + 0.5;
      ctx.strokeStyle = GRID;
      hline(gy, PAD.left, right);
      if (Math.abs(gy - nowY) > 14) {
        ctx.fillStyle = DIM;
        ctx.fillText(fmt.price(p), right + 10, gy);
      }
    }
    ctx.fillStyle = DIM;
    ctx.textAlign = "center";
    const ticks = Math.max(2, Math.min(6, Math.floor(plotW / 150)));
    for (let i = 0; i <= ticks; i++) {
      const t = t0 + ((t1 - t0) * i) / ticks;
      const tx = Math.min(Math.max(x(t), PAD.left + 18), right - 18);
      ctx.fillText(fmt.clock(t), tx, height - 9);
    }

    // Buy levels under the high: dotted while waiting, solid in the accent once armed or bought.
    ctx.textAlign = "left";
    if (data.refHigh > 0) {
      tiers.forEach((tier, i) => {
        const ly = Math.round(y(data.refHigh * (1 - tier.depth))) + 0.5;
        if (ly < PAD.top || ly > PAD.top + plotH) return;
        const active = tier.state !== "idle";
        ctx.setLineDash(active ? [] : [1, 5]);
        ctx.strokeStyle = active ? BUY : RULE;
        hline(ly, PAD.left, right);
        ctx.setLineDash([]);
        label(`level ${i + 1}  −${fmt.percent(tier.depth, 0)}`, PAD.left + 4, ly - 10, active ? TEXT : DIM);
      });

      // The high that falls are measured from.
      const hy = Math.round(y(data.refHigh)) + 0.5;
      ctx.setLineDash([5, 5]);
      ctx.strokeStyle = DIM;
      hline(hy, PAD.left, right);
      ctx.setLineDash([]);
      label("12h high", PAD.left + 4, hy - 10, DIM);
    }

    // The line, with a faint wash under it.
    const points = [];
    for (let i = first; i < series.length; i++) points.push([x(Math.max(series[i][0], t0)), y(series[i][1])]);
    points.push([x(t1), nowY]);

    const wash = ctx.createLinearGradient(0, PAD.top, 0, PAD.top + plotH);
    wash.addColorStop(0, "rgba(237, 237, 237, 0.07)");
    wash.addColorStop(1, "rgba(237, 237, 237, 0)");
    ctx.beginPath();
    ctx.moveTo(points[0][0], PAD.top + plotH);
    for (const [px, py] of points) ctx.lineTo(px, py);
    ctx.lineTo(points[points.length - 1][0], PAD.top + plotH);
    ctx.closePath();
    ctx.fillStyle = wash;
    ctx.fill();

    ctx.beginPath();
    points.forEach(([px, py], i) => (i ? ctx.lineTo(px, py) : ctx.moveTo(px, py)));
    ctx.strokeStyle = TEXT;
    ctx.lineWidth = 1.75;
    ctx.lineJoin = "round";
    ctx.lineCap = "round";
    ctx.stroke();

    // Trades, merged when they would overlap: one marker per side per few pixels.
    const buckets = new Map();
    for (const trade of data.trades) {
      if (trade.t < t0 || trade.t > t1) continue;
      const key = `${trade.side}:${Math.floor(x(trade.t) / BUCKET_PX)}`;
      const b = buckets.get(key) ?? { side: trade.side, sol: 0, count: 0, tSum: 0, pSum: 0 };
      b.sol += trade.sol;
      b.count += 1;
      b.tSum += trade.t * trade.sol;
      b.pSum += trade.price * trade.sol;
      buckets.set(key, b);
    }
    const markers = [...buckets.values()].map((b) => {
      const r = Math.min(10, Math.max(5, 4 + Math.sqrt(b.sol) * 3));
      const up = b.side === "buy";
      return { ...b, r, up, x: x(b.tSum / b.sol), y: y(b.pSum / b.sol) + (up ? r + 8 : -r - 8) };
    });
    for (const m of markers) {
      triangle(m.x, m.y, m.r, m.up);
      ctx.lineJoin = "round";
      ctx.lineWidth = 4;
      ctx.strokeStyle = BG;
      ctx.stroke();
      ctx.fillStyle = m.up ? BUY : SELL;
      ctx.fill();
    }

    // Where price is now, with its value in the gutter.
    const nowX = points[points.length - 1][0];
    ctx.beginPath();
    ctx.arc(nowX, nowY, 3.5, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = BG;
    ctx.stroke();
    ctx.fillStyle = TEXT;
    ctx.fill();
    ctx.textAlign = "left";
    ctx.fillText(fmt.price(data.price), right + 10, Math.min(Math.max(nowY, PAD.top), PAD.top + plotH));

    view = { x, y, t0, t1, first, markers, plotW, plotH };
    drawHover();
  }

  function drawHover() {
    if (hover === null || !view || !data) {
      tooltip.hidden = true;
      return;
    }
    const series = data.series;
    const t = view.t0 + ((hover - PAD.left) / view.plotW) * (view.t1 - view.t0);
    const i = Math.max(view.first, indexAt(series, t));
    const point = series[i];
    const px = view.x(Math.max(point[0], view.t0));
    const py = view.y(point[1]);

    ctx.strokeStyle = RULE;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(Math.round(px) + 0.5, PAD.top);
    ctx.lineTo(Math.round(px) + 0.5, PAD.top + view.plotH);
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(px, py, 4, 0, Math.PI * 2);
    ctx.lineWidth = 4;
    ctx.strokeStyle = BG;
    ctx.stroke();
    ctx.fillStyle = TEXT;
    ctx.fill();

    // A marker under the pointer adds its trade to the tooltip.
    const near = view.markers
      .filter((m) => Math.abs(m.x - hover) <= BUCKET_PX)
      .sort((a, b) => Math.abs(a.x - hover) - Math.abs(b.x - hover))[0];
    const lines = [`<b>${fmt.price(point[1])} SOL</b>`, `<span>${fmt.clock(point[0])} UTC</span>`];
    if (near) {
      lines.push(
        `<span>bot ${near.up ? "bought" : "sold"} ${fmt.sol(near.sol)} SOL${near.count > 1 ? ` in ${near.count} trades` : ""}</span>`,
      );
    }
    tooltip.innerHTML = lines.join("");
    tooltip.hidden = false;
    const box = tooltip.offsetWidth;
    const left = px + 14 + box > canvas.clientWidth ? px - 14 - box : px + 14;
    tooltip.style.transform = `translate(${Math.max(0, left)}px, ${Math.max(0, py - tooltip.offsetHeight - 12)}px)`;
  }

  canvas.addEventListener("pointermove", (e) => {
    const rect = canvas.getBoundingClientRect();
    const at = e.clientX - rect.left;
    hover = at >= PAD.left && at <= rect.width - PAD.right ? at : null;
    draw();
  });
  canvas.addEventListener("pointerleave", () => {
    hover = null;
    draw();
  });
  new ResizeObserver(draw).observe(canvas);
  document.fonts?.ready.then(draw);

  return {
    /** `next` is { series, trades, tiers, price, refHigh, now }. */
    setData(next) {
      data = next;
      draw();
    },
    setRange(hours) {
      rangeHours = hours;
      draw();
    },
  };
}
