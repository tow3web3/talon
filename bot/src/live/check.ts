import { describe, openChain, readLiveSettings } from "./setup";

// A read-only look at everything live mode depends on. Sends nothing, signs nothing.
try {
  process.loadEnvFile();
} catch {
  // No .env file: configuration comes from the environment alone.
}

try {
  const settings = readLiveSettings({ ...process.env, LIVE_SEND: undefined });
  const { chain, first } = await openChain(settings, (line) => console.log(line));
  for (const line of describe(settings, chain, first)) console.log(line);

  const waiting = chain.feeRoute === "none" ? 0 : await chain.claimable();
  console.log(`fees waiting  ${waiting.toFixed(4)} SOL`);
  if (waiting > 0 && first && first.walletSol > 0.01) {
    const claim = await chain.claim("simulate");
    console.log(`              collecting them: ${claim.error ? `simulation FAILED: ${claim.error}` : `simulation ok, ${claim.change!.sol.toFixed(4)} SOL would reach the wallet`}`);
  }

  if (!first) {
    console.log("\nNo market to price an order against right now.");
  } else {
    // Price a small order both ways. If the wallet could pay for it, also ask the network
    // whether it would accept the buy and the sell, in one simulated transaction.
    const size = Math.min(0.05, settings.maxOrderSol);
    const buy = await chain.buy(size, "build");
    const sell = await chain.sell(buy.quote.tokens, "build");
    console.log(`\nbuy ${size} SOL  would get ${Math.round(buy.quote.tokens).toLocaleString("en-US")} tokens for ${buy.quote.sol.toFixed(4)} SOL, plus up to ${settings.slippagePct}% slippage`);
    console.log(`sell them     would return ${sell.quote.sol.toFixed(4)} SOL`);
    console.log(`round trip    costs ${(((buy.quote.sol - sell.quote.sol) / buy.quote.sol) * 100).toFixed(2)}% in fees and price impact`);

    if (first.walletSol > size + 0.01) {
      const trip = await chain.roundTrip(size);
      console.log(`simulation    ${trip.error ? `FAILED: ${trip.error}` : `ok, the network would accept both orders (wallet change ${trip.change!.sol.toFixed(5)} SOL, ${Math.round(trip.change!.tokens)} tokens)`}`);
    } else {
      console.log(`simulation    skipped: the wallet holds less than the ${size} SOL needed to try an order`);
    }
  }
  console.log("\nNothing was sent.");
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}
