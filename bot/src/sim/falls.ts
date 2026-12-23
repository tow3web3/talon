import { RollingHigh } from "../core/rolling";

const HOUR = 3_600_000;

/**
 * What a price path looked like to someone holding the token: how far it fell under its
 * 12-hour high, and how much of the time it sat far under it. The first 12 hours are left
 * out, while the high is still filling.
 */
export class FallTracker {
  private readonly high = new RollingHigh(12 * HOUR);
  private first: number | null = null;
  private counted = 0;
  private far = 0;
  /** The furthest the price fell under its 12-hour high, as a share of that high. */
  deepest = 0;
  /** When it was there. */
  deepestAt = 0;

  /** `farDepth`: how far under the high counts as far under it. */
  constructor(private readonly farDepth = 0.2) {}

  push(t: number, price: number): void {
    this.high.push(t, price);
    this.first ??= t;
    if (t - this.first < 12 * HOUR) return;
    const depth = 1 - price / this.high.value;
    this.counted++;
    if (depth > this.farDepth) this.far++;
    if (depth > this.deepest) {
      this.deepest = depth;
      this.deepestAt = t;
    }
  }

  /** Share of the time spent far under the 12-hour high. */
  get farShare(): number {
    return this.counted ? this.far / this.counted : 0;
  }
}
