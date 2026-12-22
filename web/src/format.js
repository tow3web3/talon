const SUBSCRIPT = "₀₁₂₃₄₅₆₇₈₉";

/**
 * Formats a tiny token price the way traders read it: 0.000003437 becomes "0.0₅3437",
 * where the small 5 counts the zeros after the decimal point.
 */
export function price(value) {
  if (!(value > 0)) return "0";
  if (value >= 1) return value.toLocaleString("en-US", { maximumFractionDigits: 2 });
  const zeros = Math.max(0, -Math.floor(Math.log10(value)) - 1);
  if (zeros < 3) return value.toPrecision(4).replace(/0+$/, "");
  const digits = Math.round(value * 10 ** (zeros + 4))
    .toString()
    .padStart(4, "0")
    .slice(0, 4);
  const count = [...String(zeros)].map((d) => SUBSCRIPT[Number(d)]).join("");
  return `0.0${count}${digits}`;
}

export function sol(value, digits = 2) {
  const places = Math.abs(value) < 1 && digits < 3 ? 3 : digits;
  return value.toLocaleString("en-US", { minimumFractionDigits: places, maximumFractionDigits: places });
}

export function signedSol(value) {
  return `${value >= 0 ? "+" : "−"}${sol(Math.abs(value))}`;
}

export function tokens(value) {
  if (value >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
  if (value >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
  if (value >= 1e3) return `${(value / 1e3).toFixed(1)}K`;
  return Math.round(value).toString();
}

export function percent(fraction, digits = 1) {
  return `${(fraction * 100).toFixed(digits)}%`;
}

export function signedPercent(fraction, digits = 1) {
  return `${fraction >= 0 ? "+" : "−"}${Math.abs(fraction * 100).toFixed(digits)}%`;
}

/** "just now", "4 min ago", "3 h ago", measured against the board's own clock. */
export function ago(t, now) {
  const minutes = Math.max(0, Math.round((now - t) / 60_000));
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours} h ago`;
  return `${Math.round(hours / 24)} days ago`;
}

/** "23:14", in UTC like everything else on the board. */
export function clock(t) {
  return new Date(t).toISOString().slice(11, 16);
}

/** "2026-12-21 23:14 UTC" */
export function stamp(t) {
  const iso = new Date(t).toISOString();
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

export function shortAddress(address) {
  return address.length > 12 ? `${address.slice(0, 5)}…${address.slice(-5)}` : address;
}
