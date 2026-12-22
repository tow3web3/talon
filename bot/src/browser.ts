/**
 * Browser build of the simulation, bundled to web/sim.js for the website's demo mode.
 * It is the same engine and the same rules as the bot, running on the made-up market,
 * so the site has something to show before a real bot is connected.
 */
import type { RuntimeEvent, Snapshot } from "./core/runtime";
import { createSim } from "./sim/run";

export interface Demo {
  snapshot(): Snapshot;
  on(listener: (event: RuntimeEvent) => void): () => void;
  /** Advances the simulated market by a number of simulated seconds. */
  advance(seconds: number): Promise<void>;
}

export async function createDemo(options: { seed?: number; prewarmHours?: number } = {}): Promise<Demo> {
  const prewarmHours = options.prewarmHours ?? 36;
  const sim = createSim({
    market: {
      seed: options.seed ?? 1 + Math.floor(Math.random() * 1_000_000),
      startMs: Date.now() - prewarmHours * 3_600_000,
    },
  });
  await sim.advance(prewarmHours);
  const stepSec = sim.market.config.stepSec;
  let owed = 0;
  return {
    snapshot: () => sim.runtime.snapshot(),
    on: (listener) => sim.runtime.on(listener),
    async advance(seconds) {
      owed += seconds / stepSec;
      for (; owed >= 1; owed--) await sim.runtime.step();
    },
  };
}
