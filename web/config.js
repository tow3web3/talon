// Everything you need to change at launch lives here. No rebuild needed.
// These are the values of talon.markets. Running your own copy: put your own wallet, API address
// and links, and keep serviceOpen false until you have read docs/service.md.
window.TALON = {
  name: "talon",
  ticker: "$talon",

  // This site's own token: its mint address. Leave empty until the token is live.
  contract: "",

  // The public wallet that receives creator fees and does all the trading. Shown on the home
  // page with a link to its history.
  wallet: "E3YKfZ7xKmF8XDSoAuJu7FYJ6Fxvo88fZf1g7BX87FT2",

  // Opens the hosted service on "Add your token": the wallet above is then offered as the address
  // other creators route their fees to, for good. Keep it false until the bot at `apiUrl` runs in
  // service mode and sends real orders (docs/service.md). It also needs `wallet` and a way to
  // reach you: `links.contact`, `links.telegram` or `links.x`. Even when true, the page only
  // offers the wallet while that bot answers, trades from that same wallet, and has room.
  serviceOpen: true,

  // Where the bot's public API is served, e.g. "https://api.example.com".
  // Empty means "same address as this page". If nothing answers, the home page runs its built-in demo.
  // In service mode the same address serves the list of connected tokens and each token's board.
  apiUrl: "https://api.talon.markets",

  // Optional: a Solana RPC endpoint that "Add your token" reads the chain through. It is visible
  // to every visitor, so only put one here that is restricted to this site's address. Empty
  // means a public endpoint.
  rpcUrl: "",

  // contact: where token creators reach you (a t.me or x.com link, a mailto:, or any page they can write on).
  // github: the public source code, linked from "Run it yourself".
  links: { buy: "", x: "", telegram: "", contact: "https://github.com/tow3web3/talon/issues", github: "https://github.com/tow3web3/talon" },

  // Tokens run by other bots, one bot each, listed on the Tokens page next to the ones the bot at
  // `apiUrl` reports itself. Add one entry per token:
  //   { name: "talon", ticker: "$talon", mint: "<mint address>", apiUrl: "https://<that token's bot API>" }
  // Only list tokens whose fees really are routed to the bot.
  tokens: [],
};
