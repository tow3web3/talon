import { Connection } from "@solana/web3.js";

/** How long an endpoint that refused a request is left alone before it is tried again. */
export const REST_MS = 60_000;

type Fetch = typeof fetch;

export interface AcrossOptions {
  fetch?: Fetch;
  now?: () => number;
  log?: (line: string) => void;
}

/** An answer that says the endpoint will not serve us: out of credits, rate-limited, key refused, or down. */
function refused(status: number): boolean {
  return status === 429 || status === 401 || status === 403 || status >= 500;
}

/** The part of an endpoint's address that is safe to print: its host, never the API key in its path or query. */
export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "an RPC endpoint";
  }
}

/**
 * One `fetch` over several RPC endpoints. The first is the main one; the others stand in
 * when it refuses or cannot be reached, so a spent API plan or an outage does not leave
 * the bot blind in the middle of a fall. An endpoint that refused rests for a minute, then
 * gets the next request again. An error the network itself reports (HTTP 200 with an
 * error in the body) is an answer, and is passed on as it is.
 */
export function fetchAcross(urls: string[], options: AcrossOptions = {}): Fetch {
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const restingUntil = urls.map(() => 0);
  let inUse = 0;

  return async (_input, init) => {
    const awake = urls.map((_, index) => index).filter((index) => restingUntil[index]! <= now());
    // With every endpoint resting, try them all again: no answer is the worst outcome.
    const order = awake.length ? awake : urls.map((_, index) => index);
    let lastResponse: Response | undefined;
    let lastError: unknown;
    let why = "";

    for (const index of order) {
      try {
        const response = await send(urls[index]!, init);
        if (!refused(response.status)) {
          if (index !== inUse) {
            options.log?.(index > inUse ? `RPC: ${hostOf(urls[inUse]!)} is not answering${why ? ` (${why})` : ""}, using ${hostOf(urls[index]!)}` : `RPC: back on ${hostOf(urls[index]!)}`);
            inUse = index;
          }
          return response;
        }
        lastResponse = response;
        why = `HTTP ${response.status}`;
      } catch (error) {
        lastError = error;
        why = "unreachable";
      }
      restingUntil[index] = now() + REST_MS;
    }

    // Nobody answered. Hand back what the last endpoint said, so the caller reports it as usual.
    if (lastResponse) return lastResponse;
    throw lastError ?? new Error("no RPC endpoint is configured");
  };
}

/** Reads `RPC_BACKUP_URL`: one address or several, separated by commas. */
export function backupUrls(raw: string | undefined): string[] {
  const urls = (raw ?? "")
    .split(",")
    .map((url) => url.trim())
    .filter(Boolean);
  for (const url of urls) {
    let ok = false;
    try {
      ok = /^https?:$/.test(new URL(url).protocol);
    } catch {
      // Falls through to the error below.
    }
    if (!ok) throw new Error(`RPC_BACKUP_URL holds something that is not an http(s) address (${url.slice(0, 24)}).`);
  }
  return urls;
}

/** A connection to Solana through the main endpoint, with the backups standing by. */
export function connect(urls: string[], log?: (line: string) => void): Connection {
  const [main, ...backups] = urls;
  if (!main) throw new Error("no RPC endpoint is configured");
  if (!backups.length) return new Connection(main, { commitment: "confirmed" });
  return new Connection(main, { commitment: "confirmed", fetch: fetchAcross(urls, { log }) });
}
