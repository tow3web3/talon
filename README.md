<p align="center">
  <img src="web/banner.png" alt="talon: turning trading fees into AI-powered market making" width="100%" />
</p>

<p align="center">
  <a href="https://github.com/tow3web3/talon/actions/workflows/test.yml"><img src="https://github.com/tow3web3/talon/actions/workflows/test.yml/badge.svg" alt="tests" /></a>
  <img src="https://img.shields.io/badge/licence-MIT-ededed?labelColor=0c0c0c" alt="MIT licence" />
  <img src="https://img.shields.io/badge/node-%E2%89%A5%2022-ededed?labelColor=0c0c0c" alt="Node 22 or newer" />
  <img src="https://img.shields.io/badge/chain-Solana%20%C2%B7%20pump.fun-ee6a3b?labelColor=0c0c0c" alt="Solana, pump.fun" />
  <img src="https://img.shields.io/badge/strategist-Claude-ee6a3b?labelColor=0c0c0c" alt="Claude strategist" />
</p>

<p align="center">
  <a href="https://talon.markets">Live site</a> ·
  <a href="#run-it">Run it</a> ·
  <a href="#the-strategist">The strategist</a> ·
  <a href="#go-live">Go live</a> ·
  <a href="docs/strategist.md">Strategist internals</a>
</p>

# talon

talon is a trading bot for a pump.fun token. It collects the token's creator fees and uses
them to buy the token back, but only once the price has fallen. The deeper the fall, the
bigger the buy. On the way back up it sells a little, at a profit, and keeps the SOL for the
next fall. Claude tunes it every few minutes inside fixed limits. A rule engine places every
order.

This repository is the whole thing: the engine, the Claude strategist, the risk limits, a
market simulator, the on-chain execution for pump.fun, and the website. Run it on your own
token from your own wallet. Nothing passes through anyone else.

[talon.markets](https://talon.markets) also runs it as a service: a creator routes a
token's fees to that site's wallet and its bot trades the token. See
[Several tokens](#several-tokens) and read the page's own warnings first.

## Why not a normal buyback

The usual fee buyback runs on a timer. It spends the fees as they come in, every few
minutes, wherever the price happens to be: at the top, in the middle of a pump, when the
chart needs no help. When the price then falls, the wallet is empty.

talon holds the fees until the price has fallen, and saves its biggest buys for the deepest
falls.

<table>
  <tr>
    <td width="50%"><b>A buyback on a timer</b><br /><img src="web/figure-timer.svg" alt="Three days of a simulated price chart. The timer's small buys form an unbroken line of dots along the whole curve, peaks included. Lighter bands mark the hours the price spent more than 20% under its 12-hour high: 13.1 of the 72." /><br /><img src="web/figure-timer-wallet.svg" alt="The SOL the timer buyback holds over the same three days: a flat line at zero." /></td>
    <td width="50%"><b>talon</b><br /><img src="web/figure-talon.svg" alt="The same three days on the same axes. talon's buys, in orange, sit in the falls and grow as each fall deepens. Its sales, in blue, sit on the rises that follow. The lighter bands, the hours more than 20% under the 12-hour high, add up to 10.1 of the 72." /><br /><img src="web/figure-talon-wallet.svg" alt="The SOL talon holds over the same three days, on the same scale: between 17.1 and 50.4 SOL, stepping down at each fall." /></td>
  </tr>
</table>

Each dot is a trade, sized by its SOL: buys in grey and orange, talon's sales in blue. The
lighter bands are the hours the price spent more than 20% under its 12-hour high: 13.1 of
these 72 with the timer, 10.1 with talon. The strip under each picture is the SOL that bot
had in hand. Same simulated market, same fees, run twice, drawn on the same axes.

| Over 24 simulated weeks | Timer buyback | talon |
| --- | ---: | ---: |
| SOL spent within 10% of the 12-hour high | 47% | **39%** |
| SOL spent within 5% of it | 25% | **15%** |
| SOL in hand when a fall begins | 0.06 | **24** |
| Buys per week | 1,008 | 257 |
| SOL spent on buys, from about 89 SOL of fees | 87.9 | **192.2** |
| SOL taken in by sales, and the profit in it | never sells | 134.7, profit 14.8 |
| Deepest fall of the week, under the 12-hour high | 36.4% | **34.0%** |
| Time the price spent more than 20% under that high | 20.8% | **14.9%** |
| Price at the end of the week, against the start (median) | ×1.19 | ×1.20 |
| Treasury worth at the end | 93.6 SOL | 94.9 SOL |

<p align="center">
  <img src="web/figure-fall.svg" width="600" alt="Seven hours around the deepest fall of those three days, with the price under each bot on the same axes. talon's buys arrive as the price falls, the largest at the first low. The two lines run close together, talon's a little above. At the lowest point talon's price is 2.6% above the timer's." />
</p>

The deepest fall of those three days, closer up: the price with the timer buyback in grey,
the price with talon in orange, talon's buys as bars along the bottom.

Read the last rows too. Buying at better moments left the treasury worth about the same in
simulation (1 SOL more out of 94, too small a gap in a made-up market to call an edge), and
the price ended the week in the same place. What changes is *when* the buying arrives. It
lands while the price is falling, so the price holds higher in the falls: the week's
deepest fall is the shallower one in 23 of the 24 markets, the price spends less time far
under its high in all 24, and at the lowest point of that fall talon's price sits about
2.6% above the timer's. A week later the two prices are 0.1% apart. The fees that pay for
it are 0.75% of every trade, pump.fun's rate for a token of that size. Selling into the
rises costs the tops: the week's highest price is 2.6% lower with talon than with the
timer, and the price averaged over the week 0.3% lower, in every one of the 24 markets.
The market is made up and cannot settle how much of this carries over to a real chart.
Reproduce the figures and the pictures with `npm run compare -- 7 24` and `npm run figure`.

These settings trade often: a first small buy 2% under the high, and sales from 8% above a
lot's cost. That has a price. 39% of the SOL is spent within 10% of the high, where the
slower ladder these settings replaced spent 25% (a timer: 47%). And it costs more when a
token only falls: every dip bought is then followed by a lower one, and buying small dips
often spends more of the treasury on the way down than waiting for deep ones would.

## How it works

```mermaid
flowchart LR
  T[Every trade in the token] -->|creator fee| W[(Treasury wallet)]
  W --> E{{Rule engine}}
  M[Market: price, volume, flow] --> E
  M --> S[Strategist]
  S -->|six bounded dials| G[Risk limits]
  G --> E
  E -->|price has fallen| B[Buy, in slices]
  E -->|price climbing, lot in profit| X[Sell a little]
  B --> W
  X -->|SOL back for the next fall| W
```

Two parts with separate jobs:

- **The engine** is plain deterministic code. It decides every order from fixed rules, and
  it is the only thing that can spend. Read it in [`bot/src/core/engine.ts`](bot/src/core/engine.ts).
- **The strategist** reads the market every few minutes and turns six dials that shift how
  the engine behaves. It is Claude when credentials are present and a built-in rulebook
  otherwise. It holds no keys and never places an order.

### The engine's rules

**Buying.** The engine tracks the highest price of the last four hours and measures how far
the price sits under it. Seven rungs sit below that high:

| Rung | Fall from the 4-hour high | Share of the treasury spent |
| ---: | ---: | ---: |
| 1 | 2% | 1% |
| 2 | 4% | 2% |
| 3 | 6.5% | 5% |
| 4 | 10% | 10% |
| 5 | 14% | 20% |
| 6 | 19% | 32% |
| 7 | 25% | 45% |

- The shallow rungs are small and come round often: about 31 buy orders a day in the
  simulator, the first under an hour after starting, and never more than 6 hours between
  two. The deep ones are rare and carry most of the money.
- Rung depths stretch when the token is volatile and tighten when it is calm (0.6× to 2×),
  so a normal wiggle on a wild day is not a "dip".
- The high is four hours old at most. After a long fall it comes down with the price, and
  the ladder goes back to work on the new range.
- **Falling-knife guard.** A rung that is reached while the price is still dropping fast
  waits for the fall to slow, for up to five minutes, before it buys.
- Buys go out in slices, each moving the price by 1.5% at most.
- A rung buys once, then is ready again once the price has come back a quarter of the way
  to the high, and no sooner than 5 minutes later: a token that swings is bought on each
  swing. A rung reached with nothing to spend is not used up: fees that arrive while the
  dip lasts still buy it.
- At most 90% of the treasury is spent in any 24 hours.
- While the treasury is young, a rung whose share would be smaller than the smallest order
  (0.01 SOL) spends that smallest order instead, so the ladder acts from the first fees on.

**Selling.** Every buy is kept as its own lot with its own cost. A lot is sold only when the
price is above its cost plus a margin (8% by default), cheapest lots first, only while the
price is within 3% of its one-hour high, and only as a share of what other traders are net
buying (15% by default). Sells are sliced too, each moving the price by 0.4% at most, with
no more than 20% of the holdings sold in any hour. While the holdings are small, 20% of
them is less than the smallest order (0.01 SOL): the hour then allows one smallest order
instead, so a small position can still take its profit. The SOL goes back to the treasury.

**Never.** SOL never leaves the treasury except to buy the token. No sell realises a loss.
The bot never trades to create volume: every order answers a fall or real buying.

All the numbers are in [`bot/src/core/params.ts`](bot/src/core/params.ts).

## The strategist

A language model is good at reading a situation and bad at arithmetic, and it remembers
nothing between calls. The strategist is built around those two facts. Code does every
computation before the model is asked anything, the model's own past calls are handed back
to it with what happened next, and whatever it answers passes through fixed risk limits
before it reaches the engine.

```mermaid
flowchart TD
  H[(48 hours of price history,<br />24 hours of 5-minute candles)] --> F
  subgraph before [Before the model]
    F[Signal extraction<br /><code>brain/features.ts</code>]
    L[(Decision ledger<br /><code>brain/ledger.ts</code>)]
  end
  F -->|flow, volatility, chart structure,<br />how this token's dips behave| C
  L -->|its last 10 calls, each graded<br />on the hour that followed| C
  C[Claude<br /><code>brain/claude.ts</code><br />structured output: regime,<br />six dials, confidence, one note]
  C --> R[Risk limits<br /><code>brain/governor.ts</code>]
  R -->|dials actually in force| EN{{Rule engine}}
  R -->|what was asked, what was allowed| L
  EN -->|trades and price, one hour on| L
  C -.->|no answer for 30 minutes| D[Dials reset to defaults]
```

**1. Signal extraction.** About 600 figures go to the model at each review. Besides four
hours of raw candles, the bot computes and hands over:

- buying against selling pressure over 15 minutes, 1 hour and 4 hours, and how it is shifting;
- volatility now against the last 24 hours, and volume now against an average hour;
- the chart's turning points, and whether lows are rising or highs are falling;
- **dip anatomy**: every past dip of this token replayed through the engine's own definition
  of a dip. How deep they went, how long they took to bottom, how hard they bounced, and
  how many reached each rung. A ladder whose bottom rungs are never reached leaves the
  treasury idle. One whose top rungs are hit by every wiggle spends it too early.

**2. Memory.** Each time the strategist changes its reading or a dial, the call is written
to a ledger. An hour later the bot grades it: what the price did, its best and worst
points, what the bot bought and sold in that hour, and whether those buys ended in profit.
The last ten entries go into the next request. The model is told to read its record first,
and to move back toward neutral when its calls keep being followed by the opposite of what
they expected. This is feedback inside the prompt. The model's weights never change.

**3. The decision.** Claude returns a structured answer, checked against a schema: one of
six market regimes, the six dials, a confidence from 0 to 1, and one or two factual
sentences that are published word for word.

| Dial | Range | Neutral | What it does |
| --- | --- | ---: | --- |
| `depthScale` | 0.6 to 2.5 | 1 | Multiplies every rung depth. Higher waits for deeper falls. |
| `sizeScale` | 0.25 to 1.5 | 1 | Multiplies what each rung spends. |
| `minProfit` | 5% to 75% | 8% | Gain over a lot's cost needed before it is sold. |
| `sellParticipation` | 2% to 30% | 15% | Share of other traders' net buying that is sold into. |
| `pauseBuys` | on / off | off | Stops buying, for a token that is failing rather than dipping. |
| `pauseSells` | on / off | off | Stops selling, when a sale would hurt a fragile recovery. |

**4. Risk limits.** Deterministic code sits between the answer and the engine:

- every dial is clamped to its range, and malformed values are ignored;
- a dial moves toward **more risk** one small step per review (half a step when the model's
  confidence is under 0.5), while a move toward **caution** applies in full, at once;
- in a sell-off (down 18% in an hour, or 45% under the 24-hour high) buys are never
  shallower or larger than neutral, whatever was asked;
- in thin trading, buys are not enlarged and sells are not sped up.

**5. Failing safe.** Anything but a clean, complete answer is thrown away: a refusal, a
cut-off reply, an answer that does not match the schema. If the strategist is silent for
30 minutes the dials go back to neutral and the log says so. With no credentials at all, a
built-in rulebook reads the same data, turns the same dials, and signs its own notes.

**What the model never gets.** No keys, no way to place or size an order, and no text from
the outside world: its input is numbers measured by the bot plus its own earlier notes, so
nothing a stranger writes can reach the prompt.

The full contract (every field the model sees, the prompt, the limits) is in
[`docs/strategist.md`](docs/strategist.md).

## Run it

Needs Node 22 or newer.

```sh
git clone https://github.com/tow3web3/talon.git
cd talon/bot
npm install
npm run sim
```

Open http://localhost:8787. That is the full bot on a made-up market, running 120 times
faster than real time, with the website on top.

| Command | What it does |
| --- | --- |
| `npm run sim` | Made-up market, the real rules, site on http://localhost:8787. |
| `npm run paper` | Real prices for `TOKEN_MINT` from DexScreener, pretend money, no orders sent. |
| `npm run live` | pump.fun on mainnet. A rehearsal unless `LIVE_SEND=1` (see [Go live](#go-live)). |
| `npm run service` | Live mode for several tokens from one wallet (see [Several tokens](#several-tokens)). |
| `npm run check` | Live mode's read-only preflight: reads the chain, simulates orders, sends nothing. |
| `npm run keygen` | Creates the bot's wallet in `bot/keys/` and prints its public address. |
| `npm run launch` | Creates the token on pump.fun from the bot's wallet. A dry run unless `--send` (see [Create the token](#create-the-token)). |
| `npm run route -- <token address>` | Routes an existing token's creator fees to the bot's wallet, signed with the creator wallet's key file. A dry run unless `--send` (see [Route from the command line](#route-from-the-command-line)). |
| `npm test` | The 220 tests. |
| `npm run compare -- 7 24` | talon against a timer buyback and against no buyback: 24 made-up markets, 7 days each. |
| `npm run figure` | Redraws the comparison pictures above. |

Settings go in `bot/.env`. Copy [`bot/.env.example`](bot/.env.example) and fill it in.

### Connect Claude

The strategist calls the Claude API (`claude-opus-5-6` by default, `TALON_MODEL` to change it).
Give it credentials, then run paper or live mode:

```sh
ant auth login   # or set ANTHROPIC_API_KEY, ant CLI: https://platform.claude.com/docs/en/cli-sdks-libraries/cli/quickstart
```

With `ANTHROPIC_API_KEY` in `bot/.env` the bot uses Claude on its own. After `ant auth login`,
add `BRAIN=claude` to `bot/.env`. With neither, the built-in rulebook runs and says so.

## Go live

Live mode trades one pump.fun token from one wallet, on the bonding curve before the token
graduates and on its PumpSwap pool after. It uses pump.fun's own SDK (`@pump-fun/pump-sdk`).

The wallet only earns the token's creator fees if it is the token's creator, or is listed in
the token's pump.fun fee-sharing setup. Otherwise the bot can only trade SOL sent to it.
The simplest way to make it the creator is to create the token from it: step 3.

1. **Create the wallet.** `npm run keygen` writes `bot/keys/talon.json` and prints the public
   address. Back the file up offline. Whoever holds it controls the wallet. Never paste its
   contents anywhere, and never commit it (`bot/keys/` is git-ignored).
2. **Get an RPC endpoint.** A dedicated Solana mainnet endpoint from any provider. The public
   one is rate-limited and drops transactions. The bot makes one request per price reading,
   about 520,000 a month at the default five seconds, plus a handful per order. A plan that
   runs out answers every request with an error, and the bot then sees nothing: give it a
   second endpoint in `RPC_BACKUP_URL` (a free public one will do). It takes over when the
   first refuses or cannot be reached, and the bot goes back to the first a minute later.
3. **Point the creator fees at the wallet.** For a new token, create it from the wallet: see
   [Create the token](#create-the-token) below. For a token that already exists, use the
   site's "add your token" page: paste the token's address and the bot wallet's public
   address, connect the wallet that created the token, and sign the one transaction the
   page prepares. It gives the bot's wallet 100% of the creator fees. No key is typed
   anywhere: the page builds the transaction, has the network simulate it, and hands it to
   your wallet. pump.fun accepts one change to that split and then locks it: a second one
   is refused with "sharing config can only be updated once". Read the address back
   character by character before you sign. `npm run check` then prints the share that
   reaches the wallet and whether the split is locked. With the creator wallet's key file
   on your machine, one command does the same: see
   [Route from the command line](#route-from-the-command-line).
4. **Fill in `bot/.env`:** `MODE=live`, `TOKEN_MINT`, `RPC_URL`, `KEYPAIR_PATH=keys/talon.json`,
   and `RPC_BACKUP_URL` if you have a second endpoint.
5. **Check.** `npm run check` reads the chain and prints the market, what the wallet holds and
   who receives the creator fees. It prices a small order and, if the wallet holds a little
   SOL, simulates a buy, the matching sell and a fee collection. Nothing is signed or sent.
6. **Rehearse.** `npm run live` without `LIVE_SEND`. Real prices, every transaction built and
   simulated, pretend money. The site shows it as a practice run. Let it run through a dip.
7. **Arm it, small.** Put about 0.1 SOL in the wallet for network fees, then start with
   `LIVE_SEND=1` and low limits, for example `MAX_ORDER_SOL=0.05` and `MAX_DAILY_BUY_SOL=0.2`.
   Watch the first buy, the first sell and the first fee collection on a block explorer
   (every trade on the site links to its transaction). Raise the limits only after that.
   The bot keeps 0.03 SOL back for network fees and never sends an order under 0.01 SOL. On
   a treasury this small every rung spends that 0.01 SOL, so the first buys are tiny and
   arrive on the first 2% dip. They grow with the fees.
8. **Publish.** Run the bot on a machine that stays up: [docs/hosting.md](docs/hosting.md)
   sets up a server with `https` in a few commands. Put its address in `apiUrl` in
   `web/config.js` together with `contract` and `wallet`, and deploy the site.

### Several tokens

`npm run service` runs the same bot for your token and for the tokens of creators who route
their creator fees to your wallet from the site's "add your token" page. One wallet trades
them all. The bot keeps a balance per token, built from the wallet's own transaction
history, and refuses any buy larger than the token's own balance: fees from one token never
buy another. SOL that somebody else sends the wallet counts as a token's only when pump.fun's
own program recorded it as that token's creator fees, and no buy is sent while the wallet
holds less than the balances add up to. A token is connected by one request to the bot,
and only if the chain says all its fees reach the wallet under a split that is locked.
[docs/service.md](docs/service.md) has the rules, the settings, the running costs, and what
to settle before opening it to other people's money.

The bot behind talon.markets has run in this mode with real sending since 30 December 2026.
It keeps 2% of each connected token's creator fees as they arrive (`SERVICE_CUT_PCT`), at the
rate in force when the token was connected, and nothing of its own token's. It runs without
the two ceilings: what sizes an order there is the token's own fees and the depth of its
market. Fees routed to its wallet stay there for good and only the bot spends them: the
"add your token" page says so, and states the share, before anything is signed. It is new
and has no track record.

### Create the token

`npm run launch` creates the token on pump.fun from the bot's wallet, so the wallet is the
token's creator from the first trade on.

1. **Describe it.** Copy `bot/launch.example.json` to `bot/launch.json`: name, symbol,
   description, picture, links, and an optional first buy made in the same transaction as
   the creation.
2. **Give the picture somewhere to live.** The picture and description are stored on IPFS
   through [Pinata](https://pinata.cloud), as pump.fun's own app does. Put a Pinata key in
   `bot/.env` as `PINATA_JWT` (a free account is enough), or a ready-made `metadataUri` in
   `launch.json`.
3. **Dry run.** `npm run launch` finds a token address ending in `pump` (a few minutes,
   once), checks the settings and simulates the creation on the network. Nothing is
   uploaded, signed or sent. It lists what is still missing.
4. **Create.** `npm run launch -- --send` uploads, creates the token, confirms that the
   wallet collects the creator fees, and writes `TOKEN_MINT` to `bot/.env`. It costs about
   0.003 SOL in network deposits and fees, plus the first buy if there is one.

A token's name, picture, description and links can never be changed once it exists. Read
the dry run before you send.

Keep the wallet's address and the token's address to yourself until the token exists.
Anyone who knows them can watch for the creation and buy in its first second.

### Route from the command line

A token can also be created from a wallet of its own, on pump.fun's site or anywhere else,
and handed to the bot afterwards. That keeps the creator's first buy apart from the bot's
treasury, and keeps the creation out of a bot wallet whose address is already public. Fund
that wallet from somewhere nobody ties to the bot: a transfer from the bot's public wallet
would point straight at it.

```sh
npm run keygen keys/creator.json                                   # the creator wallet, once
npm run route -- <token address> --key keys/creator.json           # dry run
npm run route -- <token address> --key keys/creator.json --send    # for good
npm run route -- --watch --key keys/creator.json --send            # before the token exists
```

`npm run route` is the site's "add your token" page without a browser: the same plan and
the same single transaction, signed with the key file of the wallet that created the
token. The fees go to `--to <wallet address>`, or without it to `WALLET_ADDRESS`, or to the
wallet in `KEYPAIR_PATH`. The dry run reads the token from the chain, prints who gets the
fees now, who would sign, who would receive, what it would cost, and has the network
simulate it. With `--send` it waits five seconds, sends, then reads the chain again and
fails unless the split now reads 100% to the receiving wallet, locked. It costs the creator
wallet about 0.003 SOL. pump.fun accepts this once per token: it cannot be undone.

Until a token is routed, the creator fees of its trades are paid to the wallet that created
it, its creator's own first buy included, and a new token's first minutes are often its
busiest. `--watch` narrows that gap: given no address, the command waits for the signing
wallet to create a pump.fun token, on pump.fun's site or anywhere else, and routes it
within seconds (four slots after the creation, under two seconds, in the real test). With
`--send` it asks nothing more once armed: start it, then create the token. Without `--send`
it reads the token it finds, simulates the routing and stops. It reads transactions in
every format Solana has (pump.fun's app uses more than one), and passes over a token the
wallet only bought, one created for another wallet, and one priced in something other than
SOL, which the bot does not trade.

Then set `TOKEN_MINT` and restart the bot: a bot run as a service takes its own token on
as the home token, which pays no cut.

What keeps it safe:

- **Hard limits.** `MAX_ORDER_SOL` and `MAX_DAILY_BUY_SOL` cap buys whatever the strategy asks
  for. An order can never cost more than its budget: the slippage allowance is taken out of it.
  Setting one to `none` switches it off: the engine's own rules then size every order (slices
  of 1.5% price impact, 90% of the treasury in 24 hours at most). Keep them on until you
  have watched the bot trade your token.
- **Simulate first.** Every transaction is simulated on the network before it is signed. If
  the simulation fails, nothing is sent.
- **Stop switch.** Create a file named `STOP` in `bot/data/`. No transaction is sent until
  it is removed.
- **The strategist goes first.** After its 15-minute warm-up the engine places no order
  until the strategist's first review has been answered, or has failed. A bot that starts
  in the middle of a collapse is told to stand aside before it can buy.
- **The wallet is the truth.** The books are corrected to the wallet's real SOL balance on
  every tick. Tokens the bot did not buy itself are left alone.
- **Saved state.** Holdings, costs, history and the strategist's ledger are saved to
  `bot/data/` and resumed on restart. A rehearsal and a live run never share a file.
- **Unknown outcome.** If the network cannot say whether a sent order went through, the bot
  stops trading until it is restarted.
- **A read-only API.** The bot serves its state at `/api/state` and a live stream at
  `/api/stream`. There is no endpoint that changes anything.

## What has and has not been proven

Read this before you trust it with money.

- **Checked on mainnet by simulation** (22 December 2026): buying and selling on a bonding
  curve and on a PumpSwap pool, and collecting creator fees as a token's creator. The network
  accepted every transaction the bot built. Nothing was sent. Creating a token from the
  wallet, with and without a first buy, was checked the same way the next day. So was
  `npm run check` from a funded wallet, on four graduated tokens and one on its curve. Its
  buy-and-sell check had outgrown the size limit of a transaction on graduated pools and now
  goes through pump.fun's address table. A buy or a sell on its own fits without it.
- **Sent for real on mainnet** (23 December 2026): from the bot's wallet, through the bot's
  own code, 0.02 SOL at a time, each transaction simulated first.
  - A buy and the matching sell on a graduated token's PumpSwap pool.
  - The creation of a throwaway test token, then a buy and a sell on its bonding curve.
  - A fee collection as that token's creator.
  - A pump.fun fee-sharing setup on that token, then a fee collection through it.

  Every one confirmed, and each did to the wallet what its simulation had announced, to
  within the network fee. A round trip cost 1.8% on the pool and 2.7% on the curve.
- **Run armed on that test token** (same day), with `LIVE_SEND=1` and a 0.02 SOL limit.
  A second wallet moved the price with 0.05 SOL trades. The loop bought the dip within two seconds
  of it forming, sold when the price came back, and collected fees twice, with nobody
  touching it. At the end its books matched the wallet to the lamport, and the stop switch
  stopped it. Two things were bent to make that possible on a few cents: the ladder
  was cut to one rung at 0.2%, because a 0.05 SOL trade moves a new curve by 0.3%, and the
  sell margin was set below zero, because lifting the price by the 3% a profitable sale
  needs costs about half a SOL. So the sale lost 1%, as intended. This proves the plumbing.
  It says nothing about the strategy.
- **Run armed, unmodified** (same day): `npm run live` with `LIVE_SEND=1`, the production
  rules and Claude as the strategist, 18 minutes on the test token. It collected fees at
  the start and again ten minutes later, heard Claude's first review three seconds after
  its warm-up, and placed no order: there was no dip to buy.
- **A fee split can be set once** (same day). On the test token, a first change to the
  split went through and locked it. The second was refused by pump.fun's program.
- **Routed from the site's page** (same day). A second throwaway token was created from
  another wallet. The "add your token" page read it from the chain, prepared one
  transaction of 944 bytes, and a stand-in for a browser wallet signed it with that
  wallet's key. It confirmed, the page read the result back as 100% to the bot's wallet,
  locked, and `npm run check` said the same. It cost the creator 0.0030 SOL. The page has
  not been driven with a real wallet extension yet: its wallet code follows the Wallet
  Standard and Phantom's documentation. The same plan was checked by simulation on six
  graduated tokens.
- **What real orders cost on top of the trade.** The first buy of a token pays about
  0.0015 SOL of one-time deposits (a token account and a pump.fun volume account). They
  leave the wallet with the buy, and the books take them off the token's SOL, but they are
  kept out of that first lot's cost: a deposit is not a price, and the token account's
  comes back when the account is closed. Until 30 December 2026 they were counted in it,
  which put a 0.0012 SOL test buy 40% above what its tokens had cost. The first fee
  collection as a creator pays another 0.0008 SOL. Creating a token cost 0.0032 SOL, a
  fee-sharing setup 0.0030 SOL.
- **Never done: `npm run launch -- --send` end to end.** The creation it sends was sent for
  real, by the same functions, with a throwaway address and no picture. Its upload to
  Pinata has not been run: it is written from Pinata's documentation and tested with a
  stand-in.
- **Checked on mainnet by simulation: the fee-sharing route** (23 December 2026). On two
  tokens whose creator fees go through a pump.fun sharing config, with the fee recipient's
  address standing in for the wallet, the bot recognised the route, read the fees waiting,
  and the network accepted their collection. Nothing was sent.
- **Run once: a real Claude call** (23 December 2026). One review of a simulated market
  came back valid in about two seconds: 8,900 tokens in, 200 out, about $0.04. That is
  about $11 a day at one review every five minutes. Nothing is known yet about how well it
  tunes a real market.
- **Rehearsed once on a server, on a real token** (23 December 2026): live prices, Claude as
  the strategist, pretend money, nothing sent. The token lost 89% of its price during the
  bot's warm-up. Claude paused all buying in its first review, but the engine had placed one
  0.05 SOL order three seconds earlier, on its default settings. That order of events is
  fixed: see "The strategist goes first" above. It is one hour on one token, not a record.
- **Rehearsed for three hours on a server, on an actively traded token** (29 December
  2026): live prices, Claude as the strategist, pretend money, nothing sent. Claude's first
  review came right at the end of the warm-up, before any order, and 30 reviews followed.
  The bot placed seven buys, each simulated against the chain and accepted, at dips of 6%
  to 11% under the 4-hour high, for 0.185 of its 2 pretend SOL. It sold nothing, although
  the position ended about 30% above its cost on a token that rose 34% in its last hour.
  That was a flaw in the selling rules, not the market: in a pool far larger than the
  position (about 900 SOL against 0.2), the smallest slice worth selling was more than the 8% of
  the holdings then allowed in an hour, so no sale could ever go out. The rule is changed (see
  "Selling" above) and has two tests. With the new rule the same token was rehearsed
  again that evening, for two hours: nine buys at dips of 7% to 20%, and a first sale, 0.012
  SOL at 21% over that lot's cost. The position ended worth about half more than it had
  cost, on a token that kept rising. That is one day on one rising token, with pretend
  money: it shows the bot buying dips and taking a first profit on a live market, not that
  it makes money.
- **Several tokens from one wallet: reviewed twice and rehearsed** (29 December
  2026). Two independent reviews tried to break the per-token books. The first found that
  a stranger's transaction could have had one token credited with another's fees, and that
  a buy could have been sent on a balance that was out of date. The books were rewritten
  around what pump.fun's own program records about each fee payout. The second found no
  way left to pay for one token's buy with another's SOL, but found that a payout recorded
  in another currency could have diverted a token's fees to the wallet's unassigned SOL,
  that one malformed request stopped the bot, and several smaller gaps. All of it is fixed,
  and the findings that could move money each have a test. None of it had run with real
  money. The books were replayed over the bot wallet's whole real history, 25 transactions,
  five of them fee payouts whose recorded amount matched the wallet's gain to the lamport:
  the balances added up to the wallet exactly. `npm run service` was then rehearsed on
  mainnet with sending off. Asked through its API, it connected a token whose fees are
  routed 100% to the wallet under a locked split, and refused one whose fees go elsewhere,
  one that routes half, and an address that is not a pump.fun token. The site's page was
  driven in a browser against that bot and against a stand-in answering as a bot that
  sends. It then ran for two hours on a server, behind its proxy, with three tokens side by
  side, each on its own pretend treasury: the one that moved was traded (the rehearsal
  above), the two quiet ones were left alone. Asked from outside, the limits held: a seventh
  request to connect within the hour was refused, a forged forwarding header changed
  nothing, an oversized request and a twenty-first stream were turned away. None of that
  was done with real money: the round below was.
- **Several tokens from one wallet: sent for real** (30 December 2026). `npm run service`
  with `LIVE_SEND=1` on two throwaway test tokens, from the bot's wallet, for 35 minutes
  and 0.034 SOL in all, most of it the trading costs of a third wallet that played the
  creator and the crowd.
  - With the production rules. That third wallet created a token and routed its fees
    through the site's page, signed by a stand-in for a browser wallet, and the bot
    connected it on its own. A token that routes half was refused. A payout triggered by a
    stranger for a token not yet connected was kept aside under its address, then handed
    over to the lamport when it connected. SOL sent to the wallet by hand was booked to the
    house. The bot collected a token's fees on its own schedule. The site's three pages
    were read against it in a browser.
  - With the thresholds scaled down as on 23 December (one rung at 0.2%, a smallest order
    of 0.0003 SOL, a sell margin below zero). The bot collected one token's fees eight
    times while the crowd wallet traded it, and was credited a payout that a stranger had
    triggered. It bought 0.0012 SOL of that token with that token's own fees and sold it
    six minutes later, once the price had been back up for three minutes, at a loss, as
    intended. A buy larger than a token's own SOL was refused for both tokens. The other
    token's balance did not move by a lamport through all of it. Three restarts each
    rebuilt the same books from the wallet's history, and at every reading the books added
    up to the wallet exactly.
  - The main RPC endpoint refused requests for a minute in the middle. The backup took
    over, a fee collection went through it, and the bot went back on its own.
  - Three things it found are fixed, each with a test. A rung reached while a token had
    nothing to spend was used up, so fees that arrived during the same dip could not buy
    it. The deposit of a first buy's token account was counted in the lot's cost (see
    above). And with no token of the operator's own, a lone connected token answered as
    the home board.

  This proves the plumbing with two real treasuries side by side. It is not a record of
  the strategy. No sale has ever made a profit with real money. The page has still not
  been driven with a real wallet extension. Claude has not reviewed a token in this mode
  with real money: the test tokens stayed under the 0.05 SOL where the paid reviews start.
  And the service has not yet run unattended for days.
- **The service's cut and `npm run route`: sent for real** (30 December 2026), through the
  bot behind talon.markets, on one throwaway test token, for 0.0126 SOL in all. A third
  wallet created the token and routed its fees with `npm run route -- <token> --send`: the
  chain then read 100% to the bot's wallet, locked. The token was connected through the
  public API at the 2% rate. Fees reached it three ways, and each time the bot kept 2%,
  rounded down to the lamport, and booked the rest to the token: a payout a stranger had
  triggered before the token connected (784,314 lamports of fees, 15,686 kept), the bot's
  own collection (512,453 lamports gained after its network fee, 10,249 kept) and a payout
  a stranger triggered while it was connected (522,876 lamports, 10,457 kept). After each,
  the books added up to the wallet to the lamport, and the list of tokens showed the rate
  and the amount kept. Not exercised: fees first kept aside under a token's address and
  handed over when it connects (with no token connected, the bot had not been reading the
  wallet's history, so it met the first payout with the token already there), a cut on a
  graduated token's fees, and amounts beyond a few thousandths of a SOL. The token never
  held the 0.04 SOL an order needs, so nothing was bought.
- **`npm run route -- --watch --send`: run for real** (31 December 2026), the way a launch
  goes, on a throwaway test token, for 0.0067 SOL in all. The command was armed on a
  throwaway wallet, which then created a token on pump.fun with a small first buy in the
  same transaction. The watch named the token and sent its routing, which landed four
  slots after the creation, under two seconds. The chain then read 100% to the bot's
  wallet, locked. A stranger's bot opened an account for the token one slot after it
  existed; no trade landed before the routing. The first buy's creator fee stayed with the
  creating wallet, as every fee earned before the routing does. The day before, the
  detection had been asked about 21 creation transactions of strangers as they happened,
  in all three transaction formats in use: it named the new token in 17. The other four
  were tokens priced in another currency or created for a wallet that did not sign, which
  it is meant to pass over. The first version read only the older formats and missed every
  creation sent in the newest, which pump.fun's app uses. The wait itself has seven tests.
  Not exercised: a token created on pump.fun's own site (the test token was created by
  this repository's code), and trades landing between the creation and the routing.
- **The newest transaction format, read-only** (same day). Most of pump.fun's transactions
  now come in a format Solana added this year. The service's reader of the wallet's
  history was run over 60 of them from mainnet and read every one, through the main
  endpoint and the backup. On 12 real fee payouts it credited each paid wallet exactly
  what the payout recorded. pump.fun has two versions of its payout instruction: both
  write the same record, and the ones seen in the newer version paid nothing or paid in
  another currency, which the reader counts for nothing, as meant. A payout in SOL sent
  with the newer instruction in the newest format has not been seen.
- **No proof of an edge.** See the table at the top: better-timed buys, slightly shallower
  falls, about the same treasury and the same price a week later. The simulator is a toy.
  A rehearsal on a real token is the next real evidence.

## The website

`web/` is a static site with three pages: the live board, the list of connected tokens, and
the page for creators who want the bot on their token. The board reads the bot's API and
falls back to a built-in demo, the same engine compiled for the browser, when no bot answers.

The "add your token" page reads a pump.fun token straight from Solana and routes its creator
fees to a bot's wallet, in one transaction the creator signs in their own browser wallet.
The routing runs entirely in the visitor's browser. Its logic is `bot/src/live/route.ts`,
the same code the tests cover, compiled into `web/route.js`. It reads the chain through
`rpcUrl` in `web/config.js` when one is set, and through a public endpoint otherwise.

The page offers this site's own wallet for somebody else's token only when `serviceOpen` is
set and the bot at `apiUrl` answers that it trades from that wallet, sends real orders, and
has room. It then asks the bot to connect the token once the routing has confirmed. The
Tokens page lists what the bot says it trades, and `index.html?token=<address>` is that
token's board.

Everything that changes at launch is in [`web/config.js`](web/config.js): ticker, contract
address, wallet, API address and links. No rebuild is needed after editing it.

```sh
cd web && npm install && npm run build   # after changing anything under web/src/
cd bot && npm run build:web              # after changing the engine or the simulator
cd bot && npm run build:route            # after changing the fee routing
```

Deploy `web/` to any static host.

## Layout

```
bot/
  src/core/      the engine, its parameters, the loop that ties everything together
  src/brain/     the strategist: signals, ledger, Claude, risk limits, rulebook
  src/live/      pump.fun execution, token creation, fee routing, wallet, saved state, preflight check
  src/service/   several tokens from one wallet: per-token books, the token list, the supervisor
  src/sim/       the made-up market
  src/feeds/     real prices for paper mode
  test/          220 tests
web/             the site
deploy/          the server setup: the bot behind https (with the Dockerfile at the root)
docs/            how the strategist works, how to host the bot, how to run it for several tokens
```

## Tests

```sh
cd bot && npm test && npm run typecheck
```

The tests hold the bot to its promises: no sell at a loss, no buy without a dip, SOL only
ever spent on the token, hard caps respected, a failed or unreadable transaction never
counted as a trade, a fee split never offered to a wallet that cannot change it or after
its one change is spent, the risk limits overriding a reckless strategist, the same seed
replaying the same run exactly.

## Before you run it on a real token

- A bot trading a token you issued, and a bot holding other people's fees and trading with
  them, can both fall under market-conduct and custody rules. Get legal advice first.
- On pump.fun a token can currently change its creator fee wallet only once. Routing fees
  to a wallet cannot be taken back.
- Whatever a website built on this says about the bot has to be true of the bot you run.
- This is experimental software, provided as is, with no warranty. Memecoins can go to
  zero. Nothing here is financial advice.

## Licence

[MIT](LICENSE)
