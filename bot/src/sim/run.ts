import { RuleBrain } from "../brain/rules";
import { TalonEngine } from "../core/engine";
import type { Params, Tunables } from "../core/params";
import { Runtime } from "../core/runtime";
import { SimMarket, type MarketConfig } from "./market";

export interface SimOptions {
  market?: Partial<MarketConfig>;
  params?: Partial<Params>;
  tunables?: Partial<Tunables>;
  seedSol?: number;
  /** Use the rulebook strategist. Off runs the engine on fixed default dials. */
  strategist?: boolean;
}

export interface Sim {
  market: SimMarket;
  engine: TalonEngine;
  runtime: Runtime;
  /** Advances the simulation by a span of market time. */
  advance(hours: number): Promise<void>;
}

/** Wires a simulated market to the engine. Shared by the CLI, the tests and the website demo. */
export function createSim(options: SimOptions = {}): Sim {
  const market = new SimMarket(options.market);
  const engine = new TalonEngine({ params: options.params, tunables: options.tunables, seedSol: options.seedSol });
  const runtime = new Runtime({
    mode: "sim",
    venue: market,
    engine,
    brain: options.strategist === false ? undefined : new RuleBrain(),
    brainIntervalSec: 600,
    claimIntervalSec: 600,
  });
  return {
    market,
    engine,
    runtime,
    async advance(hours: number) {
      const steps = Math.round((hours * 3600) / market.config.stepSec);
      for (let i = 0; i < steps; i++) await runtime.step();
    },
  };
}
