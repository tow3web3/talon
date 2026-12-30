# One wallet, several tokens

`MODE=service` runs the bot for your own token and for the tokens of other creators who
route their pump.fun creator fees to your wallet. One wallet does all the trading. Each
token has its own engine, its own strategist reviews, its own saved state, its own board,
and its own SOL.

Read [Before you open it](#before-you-open-it) first. Routing fees on pump.fun cannot be
undone, so everything here is built to keep a creator from locking their fees on a wallet
whose bot does not trade their token: the site offers the wallet only while the bot answers
that it sends real orders and has room, a token that qualifies keeps its place for good,
and fees that arrive before a token is connected wait for it under its address.

## What a creator does

1. Opens the site's "add your token" page and pastes the token's address.
2. Signs one transaction in their own wallet. It routes 100% of the token's creator fees to
   the bot's wallet through pump.fun's fee sharing, and pump.fun locks the split.
3. The page then asks the bot to take the token on. The bot reads the chain itself. If the
   fees really reach its wallet, the token is connected: it shows on the Tokens page and
   gets a board at `index.html?token=<address>`.

No key is typed anywhere, and nobody has to approve the token by hand.

A creator who holds the creating wallet's key as a file can do step 2 from a terminal
instead, with this repository: `npm run route -- <token address> --key <key file> --to
<your wallet's address>` prepares the same transaction, as a dry run unless `--send`. Step 3
is then one request to the bot (see [The API](#the-api)).

## Whose SOL is whose

All tokens share one wallet, so the bot keeps books: a balance per token, in lamports. The
books are built from the wallet's own transaction history, one transaction at a time.

- **A transaction the wallet signed** is one of the bot's own orders. The bot builds one
  order for one token, so its exact change to the wallet's SOL, network fee included, is
  booked to the token it was sent for. An order whose result never came back (it failed, or
  the bot was stopped first) is told by the accounts it touches: the token itself, its
  bonding curve, its pool, or its fee-sharing account. A fee collection, a buy, a sale and
  the fee of a failed order all land on that token's balance. A token pays for its own
  trades and nothing else.
- **Anybody else's transaction** can only add SOL to the wallet, and what it names proves
  nothing: a stranger can list any account in a transaction. Such SOL is a token's only when
  pump.fun's own program recorded, in that transaction, that it paid that token's creator
  fees to the wallet in SOL, and only for the amount it recorded. A payout recorded in
  another currency counts for nothing. If pump.fun records more than the wallet gained, no
  token is credited and the log says so. Everything else is the house's.
- **The house** is SOL that belongs to no token: what the wallet held when the books were
  opened, and anything sent to it by hand. The house fronts network fees and is never spent
  on a buy. A token's treasury grows from its fees and its own sales only: there is no
  supported way to hand it SOL from outside. Keep some SOL in the house (0.05 is plenty):
  it pays the network fee of a token's first fee collection.
- **Your cut**, if you take one (`SERVICE_CUT_PCT`, none by default): that share of a
  connected token's creator fees goes to the house as they arrive, and the rest to the
  token. It is taken on what pump.fun's program recorded as that token's fees in the
  transaction, whether the bot collected them or somebody else triggered the payout, and
  on fees that waited for the token before it connected. When the bot collects them itself,
  the collection's network fee comes off first: the cut is taken on what the wallet gained.
  It is rounded down to the lamport. It is never taken on a sale or on anything else. Each token keeps the rate in force when it was connected: changing the
  setting applies to tokens connected afterwards. The home token pays none. The list of
  tokens shows each one's rate and what was kept from it so far.
- Anyone can trigger a pump.fun fee payout. A payout the bot did not ask for is found at
  the next reading and credited to its token as fees. A payout for a token that is not
  connected is kept aside under that token's address and handed over when it connects.
- The books start the first time the bot runs with `LIVE_SEND=1`. Fees paid out to the
  wallet before that moment are part of the house, so start it before your own token's fees
  begin to arrive.
- Each token keeps 0.03 SOL of its own balance back for its network fees and sends no order
  under 0.01 SOL, so its first buy comes once it has earned a little more than 0.04 SOL.

Tokens bought for one token are that token's by definition: a token account holds one token
only.

### When a buy is held back

A buy is refused before it is built when it is larger than the token's own balance. No buy
is sent for any token while:

- the wallet's history could not be read to its end (the node is down, or a transaction
  cannot be returned yet);
- an order the bot sent is not in the history yet;
- the wallet holds less than the books add up to;
- the tokens are owed more than the wallet can cover, which happens if you take more SOL
  out of the wallet by hand than belongs to no token.

Selling and fee collection go on meanwhile. The history is read again at the next reading,
and buying resumes by itself once the cause is gone. SOL that reaches the wallet after the
history was last read holds nothing back: until it is read it is in no token's balance, so
no token can spend it.

### When the books and the wallet disagree

At start the log says how the books stand against the wallet.

- **The wallet holds more than the books account for.** If it does not clear within a few
  minutes, SOL reached the wallet in a way its history does not show. Nothing is blocked:
  that SOL is simply not traded.
- **The wallet holds less.** No buy is sent. Look at the wallet in an explorer and find out
  where the SOL went.

Once you are satisfied that no token's SOL is missing, start the bot once with
`SETTLE_BOOKS=1`: it reads the history to its end twice, twenty seconds apart, and if the
difference has not moved it books it to the house, so no token gains or loses by it. It
refuses when the wallet is short by more than the house holds once fees held for tokens that
are not connected are set aside. Remove the setting afterwards.

### The books file

The books are saved in `data/service/books.json`. **Back it up with the wallet key.** It is
the only record of which token owns which SOL: it cannot be rebuilt from the chain, because
the house's opening balance and the order in which tokens were connected are not on the
chain. The bot refuses to start sending for tokens that are already listed when the file is
missing or unreadable, rather than start again from nothing.

## Which tokens are taken

A token is connected only if all of this is true when the bot reads the chain:

- it was launched on pump.fun and is priced in SOL;
- its creator fees go through pump.fun's fee sharing, and the bot's wallet receives at
  least `MIN_FEE_SHARE_PCT` of them (100 by default);
- the fee split is locked, so it cannot be pointed elsewhere later (routing from the site's
  page locks it);
- there is room: `MAX_TOKENS` tokens (20 by default), your own not counted.

Every listed token is checked against the same rule again each time the bot starts. One
that no longer meets it is listed with the reason and not traded.

A token that is connected keeps its place: nothing puts it out but you, by hand. Its fees
are locked on your wallet, so a place taken is a commitment. At `MAX_TOKENS` the bot answers
that it is full and the site stops offering the wallet. The bot itself still takes a
quarter more (at least two) that qualify, so that creators who routed their fees at the
same moment for the last place are not left with fees locked on a wallet that turned them
away.

A token created by the bot's own wallet without fee sharing is refused: those fees collect
in one vault per wallet, not per token, so they could not be told apart. That holds for your
own token too. Create it from another wallet and route its fees with the page, which pays
the bot's wallet 100% and locks the split. `TOKEN_MINT` then makes it the home token: read
first, reviewed most often, always has its place, and shown when no token is named.

## Run it

In `bot/.env`:

```sh
MODE=service
RPC_URL=...                      # a dedicated endpoint
RPC_BACKUP_URL=https://solana-rpc.publicnode.com
KEYPAIR_PATH=keys/talon.json
TOKEN_MINT=...                   # your own token, once it exists. Optional.
MAX_ORDER_SOL=0.5                # per order, for each token ("none" switches the ceiling off)
MAX_DAILY_BUY_SOL=5              # per 24 hours, for each token ("none" likewise)
SERVICE_CUT_PCT=0                # your share of each connected token's creator fees, in percent
```

```sh
npm run service
```

Without `LIVE_SEND=1` this is a rehearsal: real prices, nothing signed or sent, and every
token trades pretend money (`SEED_SOL` each). A rehearsal may also follow tokens whose fees
go elsewhere if you set `REHEARSE_UNROUTED=1`. That switch does nothing when sending, and a
rehearsal keeps its own list of tokens (`data/service/tokens.rehearsal.json`): a token
followed for practice is never traded for real because of it.

With `LIVE_SEND=1` the wallet sends real orders for every connected token, including ones
connected later through the API by people you have never spoken to.

| Setting | Default | What it does |
| --- | --- | --- |
| `TOKEN_MINT` | none | The home token: read every `POLL_SEC`, reviewed every `BRAIN_INTERVAL_SEC`, and the board shown when no token is named. |
| `MAX_TOKENS` | 20 | How many tokens the bot takes on, your own not counted. |
| `MIN_FEE_SHARE_PCT` | 100 | The share of a token's creator fees that must reach the wallet. |
| `SERVICE_CUT_PCT` | 0 | Your share of a connected token's creator fees, from 0 to 50. Fixed for each token when it connects. See [Whose SOL is whose](#whose-sol-is-whose). |
| `TURN_SEC` | 5 | The other tokens take turns: one of those that can trade is read every this many seconds. |
| `SERVICE_REVIEW_SEC` | 1800 | How often Claude reviews a connected token. |
| `SERVICE_REVIEW_MIN_SOL` | 0.05 | What a connected token must hold, SOL and position together, before Claude reviews it. Under that, and while nobody trades it, the free rulebook answers. |
| `RESERVED_NAMES` | none | Names and tickers, separated by commas, that only your own token may show in the list. Set your token's name and ticker here: they are also reserved by themselves, but only once DexScreener lists your token. |
| `SETTLE_BOOKS` | off | Set to `1` for one start to book an unexplained difference between the wallet and the books to the house. See above. |

## The API

| Request | Answer |
| --- | --- |
| `GET /api/tokens` | `{ wallet, mode, max, cut, tokens: [...] }`. `cut` is the percentage a token connected now would pay. One entry per token with its status, treasury and counts, its own rate (`cutPct`) and what was kept from it so far (`cutSol`). |
| `POST /api/tokens` with `{"mint": "<address>"}` | Connects the token, or says why not. Limited to 6 requests per caller and 300 in all per hour; a request that is not a token address is turned away without counting. A creator who is turned away by the limit loses nothing: fees paid meanwhile wait for the token. |
| `GET /api/state?mint=<address>` | That token's full board. Without `mint`: the home token, and a 404 while there is none, so another creator's token never shows as yours. |
| `GET /api/stream?mint=<address>` | That token's live events. At most 20 connections per caller and 2,000 in all; past that the board reads the state every few seconds instead. |
| `GET /api/health` | `{"ok": true}` while the process runs. |

The limit per caller goes by the address your reverse proxy reports in `X-Forwarded-For`,
so put the bot behind one that sets it (Caddy does). A request that reaches the bot from the
machine itself with no proxy in between is yours and is not limited:

```sh
curl -X POST http://localhost:8787/api/tokens -H 'content-type: application/json' -d '{"mint":"<address>"}'
```

A refusal says why in words meant for the token's creator. When something breaks on the
bot's side (the node, the network), the caller is only told to try again: the detail goes
to the log.

The site's "add your token" page offers the wallet in `web/config.js` to other tokens only
when `serviceOpen` is set there **and** the bot at `apiUrl` answers `GET /api/tokens` with
the same wallet, in `live` mode, with room left. If the bot is down, full or rehearsing, the
page refuses to route to that wallet.

## What it costs to run

- **RPC requests.** The home token is read every 5 seconds, about 520,000 requests a month.
  The other tokens that can trade (a position, or enough SOL of their own for one order)
  share one reading every `TURN_SEC`, the same again however many there are: with ten such
  tokens each is read every 50 seconds. A lower `TURN_SEC` makes the bot quicker on each
  and costs requests in proportion. Tokens with nothing to trade are read once a minute,
  less often when there are many (at most one such reading every four turns), and at once
  when fees reach them. Add a few requests per order, and a read of the wallet's history
  each time its balance moves.
- **Claude.** About $0.04 a review. The home token at one review every five minutes is about
  $11 a day. A connected token at one every thirty minutes is about $2 a day, and only
  while it holds `SERVICE_REVIEW_MIN_SOL` or more and was traded in the last hour:
  otherwise the free rulebook answers. A 2% cut pays for that once a token brings in about
  $100 of creator fees a day. Raise the threshold if the smaller tokens cost you more than
  they bring.
- **Network fees** of a token's trades are paid from that token's balance.

## Day to day

- **Stop everything:** create the file `data/STOP`. No order is sent until it is removed.
- **Stop one token:** create `data/STOP.<token address>`.
- **Stop the bot:** send it the usual stop signal (Ctrl-C, `docker compose stop`). It sends
  no further order, sees one that is already on its way through to its result, then saves
  every token's state. That can take up to about 160 seconds, and the Docker files allow
  200. Killing it mid-order can leave tokens in the wallet that the token's saved state
  does not know about.
- **Remove a token:** stop the bot, delete its entry from `data/service/tokens.json`, start
  the bot. Do it when the token holds no position, or sell that position yourself. Its
  balance stays in the books under its address and comes back if the token is connected
  again. Its fees keep arriving at the wallet: the routing is locked.
- **A token that cannot be read** (the node is down, its pool is moving) is parked and tried
  again every five minutes. The others carry on.
- **Names** on the Tokens page come from DexScreener and are shown as plain text. They are
  never given to the strategist. A token with no name yet is asked about again every hour.
  A connected token that carries your own token's name or ticker, or one listed in
  `RESERVED_NAMES`, is shown by its address only. Look-alike spellings are not caught: the
  address is what identifies a token.
- **Back up** `data/service/` along with the wallet key: the books, the token list and each
  token's saved state live there.

## Before you open it

- You hold other people's money. Fees routed to your wallet are locked there by pump.fun,
  and the creator cannot take them back. The code keeps each token's SOL apart, but the key
  can do anything: creators are trusting you, and custody and market-conduct rules may apply
  to you. Get legal advice before you set `serviceOpen`.
- If you stop the service, the fees keep arriving. Decide what you will do with them before
  the first token connects, and say it on your site.
- Whatever your site says about the service (who can withdraw, what it costs, how often the
  strategist reviews a token) has to be true of the bot you run.
- The limits `MAX_ORDER_SOL` and `MAX_DAILY_BUY_SOL` apply to each token separately. Twenty
  tokens can spend twenty times the daily limit between them, each from its own fees. Set
  to `none`, a limit is off: what is left is the engine's own sizing (slices of 1.5% price
  impact, 90% of a token's treasury in 24 hours at most) and the rule that a token spends
  only its own balance. A bug in the strategy then has no second ceiling under it.
- A cut makes it a paid service. Say the rate on your site before anyone signs (the page
  reads it from the bot), and take the legal advice above before you charge for holding and
  trading other people's money.
- Anyone who meets the rule can connect a token, and its place is kept for good, whether
  it ever earns a fee or not. Somebody can fill the places with tokens that will never
  trade: the cost to them is a token and a routing transaction each, the cost to you is
  that the service reads as full until you raise `MAX_TOKENS` or remove them by hand.
  `MAX_TOKENS` is the only brake on how many you trade: set it to what you are ready to pay
  for in RPC requests and reviews.
- Anyone can send your wallet transactions. Each one costs the bot one request to read and
  costs its sender a network fee. A flood slows the reading of the history, which goes 200
  transactions at a time, and buying waits until it has caught up.
- Know what has been proven. The books were replayed over a real wallet's history (25
  transactions, including five fee payouts as pump.fun recorded them) and matched its
  balance to the lamport, and the service has run as a rehearsal on real prices. Two
  independent reviews looked for ways to break the separation between tokens, and what they
  found is fixed and tested. It then ran with real sending on two throwaway tokens (30
  December 2026): fees collected for each, a payout triggered by a stranger credited to the
  right token, one for a token not yet connected kept aside and handed over when it
  connected, a buy paid from one token's fees while the other's balance did not move, an
  oversized buy refused, and books that matched the wallet to the lamport at every reading
  and after three restarts. The buying thresholds were scaled down to make that possible
  on a few cents, so it proves the bookkeeping, not the strategy, and it has not yet run
  unattended for days. The cut was then taken for real, the same day, on a third throwaway
  token connected at 2%: on a payout triggered before it connected, on the bot's own
  collection and on a stranger's payout, 2% rounded down each time, with the books equal
  to the wallet after each. The amounts were a few thousandths of a SOL, and a cut on fees
  kept aside before connection or on a graduated token's fees has not been seen with real
  money. Run it with small limits on tokens of your own before you open it
  to anyone.
