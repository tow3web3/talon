// Everything you need to change at launch lives here. No rebuild needed.
window.TALON = {
  name: "talon",
  ticker: "$talon",

  // This site's own token: its mint address. Leave empty until the token is live.
  contract: "",

  // The public wallet that receives creator fees and does all the trading. Shown on the home
  // page with a link to its history. Leave it empty until the token is live.
  wallet: "",

  // Opens the hosted service on "Add your token": the wallet above is then offered as the address
  // other creators route their fees to, for good. Keep it false until you really run the bot on
  // other people's tokens. It also needs `wallet` and `links.contact`.
  serviceOpen: false,

  // Where the bot's public API is served, e.g. "https://api.example.com".
  // Empty means "same address as this page". If nothing answers, the home page runs its built-in demo.
  apiUrl: "",

  // Optional: a Solana RPC endpoint that "Add your token" reads the chain through. It is visible
  // to every visitor, so only put one here that is restricted to this site's address. Empty
  // means a public endpoint.
  rpcUrl: "",

  // contact: where token creators reach you (a t.me, x.com or mailto: link).
  // github: the public source code, linked from "Run it yourself".
  links: { buy: "", x: "", telegram: "", contact: "", github: "https://github.com/tow3web3/talon" },

  // Tokens the bot runs on, listed on the Tokens page. Add one entry per token:
  //   { name: "talon", ticker: "$talon", mint: "<mint address>", apiUrl: "https://<that token's bot API>" }
  // Only list tokens whose fees really are routed to the bot.
  tokens: [],
};
