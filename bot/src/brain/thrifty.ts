import type { Brain, BrainContext, BrainDecision } from "../core/brain";

/**
 * Keeps the paid strategist for tokens that have something to manage. A token with an
 * empty treasury and no position cannot place an order whatever it is told, so it runs
 * on the free rulebook until its first fees arrive.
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
    return (managed >= this.worthSol ? this.paid : this.free).review(context);
  }
}
