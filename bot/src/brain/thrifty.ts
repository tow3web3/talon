import type { Brain, BrainContext, BrainDecision } from "../core/brain";

/**
 * Keeps the paid strategist for tokens that have something to decide. A token with an
 * empty treasury and no position cannot place an order whatever it is told, and one that
 * nobody traded in the last hour has no new market to read: both run on the free rulebook
 * until fees arrive or trading resumes.
 */
export class ThriftyBrain implements Brain {
  readonly blocking = false;

  constructor(
    private readonly paid: Brain,
    private readonly free: Brain,
    /** SOL in the treasury plus the value of the position, below which the rulebook answers. */
    private readonly worthSol = 0.05,
  ) {}

  review(context: BrainContext): Promise<BrainDecision | null> {
    const managed = context.treasury.sol + context.position.valueSol;
    const traded = context.market.volume1hSol > 0;
    return (managed >= this.worthSol && traded ? this.paid : this.free).review(context);
  }
}
