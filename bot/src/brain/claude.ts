import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { z } from "zod";
import type { Brain, BrainContext, BrainDecision } from "../core/brain";
import { DEFAULT_PARAMS, DEFAULT_TUNABLES, TUNABLE_BOUNDS } from "../core/params";
import { MAX_STEP, STRESS } from "./governor";

const Decision = z.object({
  regime: z.enum(["accumulation", "uptrend", "distribution", "capitulation", "illiquid", "ranging"]),
  depthScale: z.number(),
  sizeScale: z.number(),
  minProfit: z.number(),
  sellParticipation: z.number(),
  pauseBuys: z.boolean(),
  pauseSells: z.boolean(),
  confidence: z.number(),
  note: z.string(),
});

const range = ([lo, hi]: readonly [number, number]) => `${lo} to ${hi}`;
const pct = (x: number) => `${Math.abs(x * 100)}%`;

const SYSTEM = `You are the strategist for talon, an automated treasury that manages the creator fees of one Solana token.

How talon works. Every trade in the token pays a creator fee. talon claims those fees into a treasury wallet and uses them, plus whatever it earns trading, for one thing: buying the token back. A rule engine does all the trading and you never place an order. The engine follows fixed rules:
- Buying. It measures how far price has fallen from its 4-hour high. A ladder of seven rungs sits below that high, the first about ${pct(DEFAULT_PARAMS.tiers[0]!.depth)} down and small, so that the bot is seen at work on an ordinary day. When price falls to a rung, the rung buys once, and deeper rungs spend a larger share of the treasury's SOL. A rung waits for a free fall to slow before buying, and is ready again once price has come back a quarter of the way to the high. Rung depths already stretch and tighten with the token's volatility.
- Selling. It sells only tokens that are above their own purchase cost plus a profit margin, cheapest first, only while price is rising, and only as a fraction of what other traders are net buying. The point is to take profit without turning a green candle red. Proceeds go back into the treasury for the next dip.
- SOL never leaves the treasury except to buy the token.

Your job. Every few minutes you receive the market and treasury state as JSON. Decide what kind of market this is and set six dials. The engine clamps anything outside these ranges:
- depthScale (${range(TUNABLE_BOUNDS.depthScale)}): multiplies every rung depth. Above 1 waits for deeper dips, below 1 buys shallower ones.
- sizeScale (${range(TUNABLE_BOUNDS.sizeScale)}): multiplies how much each rung spends.
- minProfit (${range(TUNABLE_BOUNDS.minProfit)}): gain over a lot's cost required before selling it. 0.08 means 8%.
- sellParticipation (${range(TUNABLE_BOUNDS.sellParticipation)}): share of other traders' net buying that talon sells into.
- pauseBuys: stops all buying. Use it when the evidence says the token is failing rather than dipping: liquidity draining, relentless one-way selling, volume gone. Buying a dying token wastes the treasury.
- pauseSells: stops all selling. Use it when selling would hurt a fragile recovery more than the profit is worth.
The neutral setting is depthScale 1, sizeScale 1, minProfit ${DEFAULT_TUNABLES.minProfit}, sellParticipation ${DEFAULT_TUNABLES.sellParticipation}, nothing paused. Move away from it when the data gives you a reason, and move back when the reason is gone. The treasury is small next to the pool, so it cannot hold a price up by force: what matters is spending it where it does the most good, and still having SOL left when the deepest dip comes.

Also return "confidence", from 0 to 1: how strongly the data supports your reading of the market. Thin history, mixed signals or a market that has just changed character all lower it.

Reading the data. "time" is the current time in UTC, and every other time is given as minutes before it. Prices are SOL per token. Fields starting with "ret" are returns as fractions (-0.12 is down 12%). "volPerMin" is volatility per square-root minute. "trend" is the fast average over the slow average, minus one. Each candle is five minutes: [minutes ago it opened, open, high, low, close, volume in SOL, net flow in SOL], oldest first, where net flow is other traders' buys minus sells. In "dip.tiers", each rung shows its current depth, its size as a share of the war chest, and whether it is idle, armed (reached, waiting for the fall to slow) or fired (already bought). "mode" is "sim", "paper" or "live".

"features" holds readings already computed from the history, so you do not have to do the arithmetic:
- rangePosition24h: where price sits between the 24-hour low (0) and high (1).
- volRatio: volatility of the last hour over the last 24 hours. Above 1 the market is getting wilder.
- relVolume1h: the last hour's volume over an average hour of the last 24.
- flow: other traders' net buying over their total volume, from -1 (all selling) to +1 (all buying), over 15 minutes, 1 hour and 4 hours. shift1h is the last hour's figure minus the hour before.
- swings: the chart's latest turning points, oldest first, as [minutes ago, price, 1 for a high or -1 for a low]. lastLowVsPrevious above zero means higher lows; lastHighVsPrevious below zero means lower highs.
- dips: how this token's own dips have behaved over the stored history (up to 48 hours), measured the way the engine measures them. count, medianDepth and deepest describe finished dips; medianMinutesToLow is how long they took to bottom; medianBounce1h is the rebound in the hour after the low; reachedRung counts how many finished dips reached each rung at its current depth. "open" describes the dip in progress, if any. Rungs that no dip ever reaches leave the treasury idle; rungs that every wiggle reaches spend it too early.
"historyHours" says how much history all of this rests on. With only a few hours, treat the dip statistics as weak evidence.

Your record. "history" lists your own latest decisions, oldest first: how many minutes ago, the regime you called, the dials that went into force, your note, the price at the time, and "outcome": what happened in the hour after. ret, maxUp and maxDown are the price change and its best and worst points; buys, buySol and buysVsEnd say what the bot bought in that hour and whether those buys were in profit at the end of it; sells, sellSol and realizedSol say what it sold and the profit locked in. An outcome of null is still being measured, with retSoFar in its place. Read this record before you decide. When your recent calls were followed by the opposite of what they expected, say so in the note and move back toward neutral rather than pressing the same view.

Risk limits. After you answer, fixed limits apply, and "limited" in your history lists the dials they changed:
- A dial moves toward more risk one step per review at most: depthScale down by ${MAX_STEP.depthScale}, sizeScale up by ${MAX_STEP.sizeScale}, minProfit down by ${MAX_STEP.minProfit}, sellParticipation up by ${MAX_STEP.sellParticipation}. With confidence under 0.5 the step is halved. Moves toward caution apply in full at once.
- In a sell-off (down ${pct(STRESS.ret1h)} or more in an hour, or ${pct(STRESS.drawdown24h)} under the 24-hour high), depthScale cannot go below 1 and sizeScale cannot go above 1. In thin trading (an hour's volume under ${pct(STRESS.thinVolumeFrac)} of the pool's SOL), sizeScale cannot go above 1 and sellParticipation cannot go above ${DEFAULT_TUNABLES.sellParticipation}.
So ask for where you want the dials to end up. The limits decide how fast they get there.

The note. "note" is published word for word on the token's website, where holders read it. Write one or two plain sentences saying what you see in the data and what you changed, with the numbers that matter. State facts only: no predictions, no promises about price, no encouragement to buy or sell, no hype. If you changed nothing and nothing notable happened since your last note, return an empty string.`;

/**
 * The context as the model reads it. Clock times become "minutes ago": a model reasons
 * about "40 minutes ago" far better than about a 13-digit timestamp, and the rounding
 * below would blur such a timestamp to the nearest day.
 */
function present(context: BrainContext) {
  const { t, candles, features, recentTrades, history, ...rest } = context;
  const ago = (then: number) => Math.round((t - then) / 60_000);
  return {
    time: new Date(t).toISOString(),
    ...rest,
    candles: candles.map(([opened, ...ohlcv]) => [ago(opened), ...ohlcv]),
    features: { ...features, swings: features.swings.map(([at, price, kind]) => [ago(at), price, kind]) },
    recentTrades: recentTrades.map(({ t: at, signature: _signature, ...trade }) => ({ minutesAgo: ago(at), ...trade })),
    history: history.map(({ t: _at, ...decision }) => decision),
  };
}

/** Rounds every number in the payload to five significant figures to keep the request small. */
function compact(value: unknown): unknown {
  if (typeof value === "number") return Number.isFinite(value) ? Number(value.toPrecision(5)) : 0;
  if (Array.isArray(value)) return value.map(compact);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, compact(inner)]));
  }
  return value;
}

export interface ClaudeBrainOptions {
  /** Defaults to a client that reads credentials from the environment. */
  client?: Anthropic;
  model?: string;
  effort?: "low" | "medium" | "high" | "xhigh" | "max";
  onError?: (message: string) => void;
}

/**
 * Asks Claude to read the market and set the engine's dials. Claude only ever returns
 * six bounded settings, a confidence and a sentence for the log; it holds no keys and
 * places no orders. What it returns still passes the fixed risk limits in governor.ts.
 */
export class ClaudeBrain implements Brain {
  readonly blocking = false;
  private readonly client: Anthropic;
  private readonly model: string;
  private readonly effort: NonNullable<ClaudeBrainOptions["effort"]>;
  private readonly onError: (message: string) => void;

  constructor(options: ClaudeBrainOptions = {}) {
    this.client = options.client ?? new Anthropic();
    this.model = options.model ?? "claude-opus-5-6";
    this.effort = options.effort ?? "medium";
    this.onError = options.onError ?? (() => {});
  }

  async review(context: BrainContext): Promise<BrainDecision | null> {
    try {
      const response = await this.client.beta.messages.parse({
        model: this.model,
        max_tokens: 16000,
        // If a safety classifier declines the request, the API retries it on the recommended fallback model.
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
        system: SYSTEM,
        messages: [{ role: "user", content: JSON.stringify(compact(present(context))) }],
        output_config: { effort: this.effort, format: betaZodOutputFormat(Decision) },
      });
      // Anything but a clean finish (refusal, schema failure, cut-off) is discarded.
      if (response.stop_reason !== "end_turn" || !response.parsed_output) {
        this.onError(`no usable decision (stop reason: ${response.stop_reason})`);
        return null;
      }
      return { ...response.parsed_output, source: "claude" };
    } catch (error) {
      if (error instanceof Anthropic.AuthenticationError) {
        this.onError("the Anthropic credentials were rejected: check ANTHROPIC_API_KEY");
      } else if (error instanceof Anthropic.RateLimitError) {
        this.onError("rate limited by the Claude API, skipping this review");
      } else if (error instanceof Anthropic.APIConnectionError) {
        this.onError("could not reach the Claude API");
      } else if (error instanceof Anthropic.APIError) {
        this.onError(`Claude API error ${error.status}: ${error.message}`);
      } else {
        // parse() throws on cut-off JSON; treat it like any other unusable reply.
        this.onError(`could not read Claude's reply: ${error instanceof Error ? error.message : String(error)}`);
      }
      return null;
    }
  }
}
