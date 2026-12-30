# The strategist, in full

The strategist reads the market and turns six dials. The engine does the trading. This page
is the complete contract between the two: when a review runs, every field the model is
sent, what it may answer, what the risk limits do to that answer, and what happens when
anything fails.

Code: [`bot/src/brain/`](../bot/src/brain) and the loop in
[`bot/src/core/runtime.ts`](../bot/src/core/runtime.ts).

```mermaid
sequenceDiagram
  participant R as Runtime loop
  participant F as features.ts
  participant L as ledger.ts
  participant C as Claude
  participant G as governor.ts
  participant E as Engine
  R->>F: 48h of prices, 24h of candles
  F-->>R: computed signals
  R->>L: latest decisions?
  L-->>R: last 10, graded
  R->>C: one JSON document, about 600 figures
  C-->>R: regime, six dials, confidence, note
  R->>G: current dials, asked dials, market stress
  G-->>R: dials allowed
  R->>E: set dials
  R->>L: record the call
  Note over R,L: one hour later
  R->>L: price path and trades since the call
  L-->>L: grade it
```

## When a review runs

- Every `BRAIN_INTERVAL_SEC` (300 seconds by default), once the engine has 15 minutes of history.
- Early, when a dip reaches rung 3 or deeper for the first time since the last review.
- Never two at once. A slow answer is applied when it arrives, against the market it was asked about.

## What the model is sent

One JSON document. Every number is rounded to five significant figures. Clock times are
sent as "minutes ago", because a model reasons about "40 minutes ago" better than about a
13-digit timestamp.

| Field | Contents |
| --- | --- |
| `time`, `mode` | Current UTC time. `sim`, `paper` or `live`. |
| `market` | Price, returns over 5 minutes, 1, 4 and 24 hours, distance under the 24-hour high, volatility and the engine's volatility scale, trend, net flow and volume over 1 hour, volume over 24 hours, SOL in the pool. |
| `candles` | The last 48 five-minute candles: minutes ago, open, high, low, close, volume, net flow. |
| `features` | Signals computed from the history. See below. |
| `treasury` | SOL held, SOL free to spend, fees claimed, realised profit. |
| `position` | Tokens held, their value, average cost, price over average cost. |
| `dip` | Whether a dip is in progress, its depth, and each rung's depth, size and state (`idle`, `armed`, `fired`). |
| `recentTrades` | The bot's last 12 trades. |
| `tunables` | The dials in force now. |
| `history` | The strategist's last 10 recorded calls, each with its outcome. See below. |

The input holds numbers measured by the bot and the strategist's own earlier notes. No
token name, no social feed, no text written by anyone else. There is nothing in it for a
prompt injection to ride in on.

### `features`

Computed by [`features.ts`](../bot/src/brain/features.ts) from up to 48 hours of
one-minute prices and 24 hours of five-minute candles.

| Signal | Meaning |
| --- | --- |
| `historyHours` | How much history the rest is based on. |
| `rangePosition24h` | Where the price sits between the 24-hour low (0) and high (1). |
| `volRatio` | Volatility of the last hour over the last 24 hours. Above 1: getting wilder. |
| `relVolume1h` | The last hour's volume over an average hour of the last 24. |
| `flow.imbalance15m`, `1h`, `4h` | Other traders' net buying over their total volume. From -1 (all selling) to +1 (all buying). |
| `flow.shift1h` | The last hour's imbalance minus the hour before. |
| `swings` | The chart's latest turning points. A high counts once the price has fallen away from it by two hourly standard deviations (at least 3%). The move still in progress is not reported. |
| `lastLowVsPrevious`, `lastHighVsPrevious` | Above zero: higher lows. Below zero: lower highs. |
| `dips` | Dip anatomy. See next table. |

**Dip anatomy.** The history is replayed through the engine's own definition of a dip: a
fall from the rolling 4-hour high at least as deep as the first rung, finished once the
price has recovered to within half that depth.

| Field | Meaning |
| --- | --- |
| `count`, `medianDepth`, `deepest` | Finished dips in the history and how deep they went. |
| `medianMinutesToLow` | How long they took to reach their lowest point. |
| `medianBounce1h` | The rebound in the hour after the low. |
| `reachedRung` | How many finished dips reached each rung at its current depth. |
| `open` | The dip in progress: depth, minutes since it began, minutes since its low, rebound so far. |

### `history`

Kept by [`ledger.ts`](../bot/src/brain/ledger.ts). A call is recorded when the regime or
any dial changes, and again every 30 minutes when nothing changed, so quiet stretches are
graded too. One hour after each entry the bot fills in its `outcome`:

| Field | Meaning |
| --- | --- |
| `ret`, `maxUp`, `maxDown` | Price change over the hour, and its best and worst points. |
| `buys`, `buySol` | What the bot bought in that hour. |
| `buysVsEnd` | Price at the end of the hour over the average price paid in it, minus one. |
| `sells`, `sellSol`, `realizedSol` | What it sold, and the profit locked in. |

Each entry also carries the regime called, the dials that went into force, the confidence,
the note, the price and drawdown at the time, and `limited`: the dials the risk limits
changed. An entry less than an hour old has `outcome: null` and `retSoFar` instead.

The ledger is saved with the rest of the bot's state. After a restart, a window that
should have closed while the bot was down is dropped ungraded, because nobody watched the
price for part of it.

## What the model may answer

A structured output checked against a schema:

```ts
{
  regime: "accumulation" | "uptrend" | "distribution" | "capitulation" | "illiquid" | "ranging",
  depthScale: number,         // 0.6 to 2.5
  sizeScale: number,          // 0.25 to 1.5
  minProfit: number,          // 0.05 to 0.75
  sellParticipation: number,  // 0.02 to 0.3
  pauseBuys: boolean,
  pauseSells: boolean,
  confidence: number,         // 0 to 1
  note: string                // published word for word, cut at 280 characters
}
```

The note must state facts only: what the data shows and what changed. No predictions, no
promises about price, no encouragement to buy or sell. The system prompt is in
[`claude.ts`](../bot/src/brain/claude.ts).

## Risk limits

[`governor.ts`](../bot/src/brain/governor.ts), applied to every answer, from Claude or the rulebook.

**1. Hard bounds.** Each dial is clamped to its range. A value that is not a finite number
is ignored and the dial keeps its current setting.

**2. Stress overrides.** Checked against the market, not against what the model says:

| Condition | Effect |
| --- | --- |
| Sell-off: down 18% or more in an hour, or 45% under the 24-hour high | `depthScale` at least 1, `sizeScale` at most 1 |
| Thin trading: an hour's volume under 0.2% of the SOL in the pool | `sizeScale` at most 1, `sellParticipation` at most its default, 0.15 |

An override applies at once, even to dials already past the limit, and is written to the
public log (at most once every 30 minutes).

**3. Step limits.** A dial moves toward more risk by one step per review at most:

| Dial | Riskier direction | Largest step |
| --- | --- | ---: |
| `depthScale` | down (shallower dips get bought) | 0.2 |
| `sizeScale` | up (bigger buys) | 0.2 |
| `minProfit` | down (sells start sooner) | 0.01 |
| `sellParticipation` | up (sells go faster) | 0.03 |

With confidence under 0.5 the step is halved. A move toward caution is never limited. So
the model asks for where it wants the dials to end up, and the limits decide how fast they
get there. One bad reading cannot swing the engine from careful to aggressive.

## When something fails

| What happens | What the bot does |
| --- | --- |
| The model refuses, is cut off, or returns something that does not match the schema | The answer is discarded. The dials stay where they are. |
| The API is unreachable, rate limited, or rejects the credentials | Same, with a line in the bot's own log. |
| A safety classifier declines the request | The API retries it on its recommended fallback model. |
| No usable answer for 30 minutes | The dials reset to neutral. The public log says the strategist is unreachable. |
| The bot restarts | The strategist's dials stay in force only if it answered within the last 30 minutes. |
| No credentials | The rulebook runs instead, and every note it writes is signed as the rulebook's. |

## The rulebook

[`rules.ts`](../bot/src/brain/rules.ts). It stands in for Claude in simulations, in the
website's demo and whenever no credentials are set. First match wins:

| Regime | When | depth | size | min profit | participation |
| --- | --- | ---: | ---: | ---: | ---: |
| capitulation | down 18% in an hour, or 45% under the 24-hour high | 1.5 | 0.6 | 8% | 15% |
| illiquid | an hour's volume under 0.2% of the pool's SOL | 1.2 | 0.5 | 8% | 8% |
| uptrend | up 12% over four hours with the trend positive | 0.85 | 1 | 8% | 21% |
| distribution | holdings 25% above cost, net selling this hour, within 8% of the high | 1.25 | 0.8 | 7% | 18% |
| accumulation | 12% or more under the 24-hour high, and the last hour no worse than -5% | 0.9 | 1.15 | 10% | 12% |
| ranging | anything else | 1 | 1 | 8% | 15% |

A new reading has to show up twice in a row before the dials move, so a market sitting on
a threshold does not flip them back and forth. Capitulation is the exception: it applies
at once.

## Writing your own strategist

Implement `Brain` from [`bot/src/core/brain.ts`](../bot/src/core/brain.ts):

```ts
export interface Brain {
  /** True when a review is instant and the loop should wait for it. */
  readonly blocking: boolean;
  /** Returns null when no decision could be made: the engine keeps its current dials. */
  review(context: BrainContext): Promise<BrainDecision | null>;
}
```

Whatever it returns goes through the same risk limits and onto the same ledger.
