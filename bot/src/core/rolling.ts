/** Highest price over a trailing window, in constant time per update. */
export class RollingHigh {
  private queue: { t: number; price: number }[] = [];
  private head = 0;

  constructor(private readonly windowMs: number) {}

  push(t: number, price: number): void {
    const q = this.queue;
    while (q.length > this.head && q[q.length - 1]!.price <= price) q.pop();
    q.push({ t, price });
    while (q[this.head]!.t < t - this.windowMs) this.head++;
    if (this.head > 512) {
      this.queue = q.slice(this.head);
      this.head = 0;
    }
  }

  get value(): number {
    return this.queue[this.head]?.price ?? 0;
  }
}
