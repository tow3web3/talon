// Everything you need to change at launch lives here. No rebuild needed.
window.TALON = {
  name: "talon",
  ticker: "$talon",

  // This site's own token: its mint address. Leave empty until the token is live.
  contract: "",

  // The public wallet that receives creator fees and does all the trading.
  // It is shown on the "Add your token" page as the wallet to route fees to.
  // Leave it empty until the live bot is running: an address here opens the service.
  wallet: "",

  // Where the bot's public API is served, e.g. "https://api.example.com".
  // Empty means "same address as this page". If nothing answers, the home page runs its built-in demo.
  apiUrl: "",

  // contact: where token creators reach you (a t.me, x.com or mailto: link).
  // github: the public source code, linked from "Run it yourself".
  links: { buy: "", x: "", telegram: "", contact: "", github: "https://github.com/tow3web3/talon" },

  // Tokens the bot runs on, listed on the Tokens page. Add one entry per token:
  //   { name: "talon", ticker: "$talon", mint: "<mint address>", apiUrl: "https://<that token's bot API>" }
  // Only list tokens whose fees really are routed to the bot.
  tokens: [],
};
