import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { extname, join, normalize, sep } from "node:path";
import type { Runtime } from "./core/runtime";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".glb": "model/gltf-binary",
};

/** What the server serves when the bot trades several tokens. */
export interface Hub {
  /** The runtime for a token; with no token named, the default one. Undefined when there is none. */
  runtime(mint?: string | null): Runtime | undefined;
  /** The list of connected tokens. */
  summary(): unknown;
  /** Connects a token. The answer is sent to the caller as it is, with `status` as the HTTP status when it failed. */
  add(mint: string): Promise<{ ok: true } | { ok: false; error: string; status: number }>;
}

export interface ServerOptions {
  /** One token: its runtime. */
  runtime?: Runtime;
  /** Several tokens. */
  hub?: Hub;
  port: number;
  webDir?: string;
  /**
   * Requests to connect a token, per caller and in all, in any one hour. A request made on
   * the machine itself, not through a proxy, is the operator's and is not limited.
   */
  addLimits?: { perCaller: number; total: number };
  now?: () => number;
}

const HOUR = 3_600_000;
const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const MAX_STREAMS = 2_000;
const MAX_STREAMS_PER_CALLER = 20;
const MAX_BODY = 2_000;

/**
 * Serves the bot's public state:
 *   GET  /api/state    the full snapshot as JSON (`?mint=` picks a token when the bot trades several)
 *   GET  /api/stream   server-sent events: a snapshot on connect, then every tick, trade, claim and log entry
 *   GET  /api/health   answers as long as the process runs
 * and, when the bot trades several tokens:
 *   GET  /api/tokens   the connected tokens
 *   POST /api/tokens   {"mint": "..."} connects a token whose creator fees are routed to the bot's wallet
 * plus, for convenience, the website's static files from `webDir`.
 * Connecting a token is the only request that changes anything, and what it can change is
 * decided by the chain: a token is taken on only if its fees really reach the wallet.
 */
export function startServer(options: ServerOptions): Server {
  const { port, webDir } = options;
  const single = options.runtime;
  const hub = options.hub;
  const runtimeFor = (mint: string | null) => (hub ? hub.runtime(mint) : single);
  const now = options.now ?? Date.now;
  const limits = options.addLimits ?? { perCaller: 6, total: 300 };
  const streams = new Set<ServerResponse>();
  /** How many live streams each caller holds open. */
  const watching = new Map<string, number>();
  /** When each caller, and everyone together, last asked to connect a token. */
  const asked = new Map<string, number[]>();

  // Comment frames keep idle connections open through proxies.
  setInterval(() => {
    for (const stream of streams) stream.write(": keep-alive\n\n");
  }, 25_000).unref();

  const json = (res: ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { "content-type": TYPES[".json"], "cache-control": "no-store" });
    res.end(JSON.stringify(body));
  };

  /** True when this caller may ask again. Counts the request. `null` is the operator, on the machine itself. */
  const allowed = (caller: string | null): boolean => {
    if (caller === null) return true;
    const since = now() - HOUR;
    const recent = (key: string) => (asked.get(key) ?? []).filter((t) => t > since);
    const mine = recent(caller);
    const all = recent("*");
    if (mine.length >= limits.perCaller || all.length >= limits.total) return false;
    asked.set(caller, [...mine, now()]);
    asked.set("*", [...all, now()]);
    if (asked.size > 5_000) for (const key of asked.keys()) if (key !== "*" && !recent(key).length) asked.delete(key);
    return true;
  };

  const server = createServer((req, res) => {
    // Whatever a caller sends, the answer is a refusal at worst: a request must never be able to stop the bot.
    try {
      handle(req, res);
    } catch {
      if (res.headersSent) res.destroy();
      else res.writeHead(400, { "content-type": "text/plain; charset=utf-8" }).end("Bad request");
    }
  });

  const handle = (req: IncomingMessage, res: ServerResponse): void => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("access-control-allow-origin", "*");

    if (req.method === "OPTIONS") {
      res.writeHead(204, { "access-control-allow-methods": "GET, POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400" }).end();
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/tokens" && hub) {
      const caller = callerOf(req);
      readBody(req).then(
        async (body) => {
          let mint: unknown;
          try {
            mint = (JSON.parse(body) as { mint?: unknown }).mint;
          } catch {
            mint = undefined;
          }
          // Only a request the bot would have to look into counts against the limits: one that is
          // not even an address costs nothing, and must not use up anybody's turn.
          if (typeof mint !== "string" || !ADDRESS.test(mint.trim())) {
            json(res, 400, { ok: false, error: 'Send {"mint": "<the token\'s address>"}.' });
            return;
          }
          if (!allowed(caller)) {
            json(res, 429, { ok: false, error: "Too many requests to connect a token. Nothing is lost: the fees wait. Try again in an hour." });
            return;
          }
          try {
            const result = await hub.add(mint.trim());
            json(res, result.ok ? 200 : result.status, result);
          } catch {
            json(res, 500, { ok: false, error: "The bot could not look at that token right now. Try again in a moment." });
          }
        },
        () => json(res, 413, { ok: false, error: "That request is too large." }),
      );
      return;
    }

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: hub ? "GET, HEAD, POST" : "GET, HEAD" }).end();
      return;
    }

    if (url.pathname === "/api/health") {
      json(res, 200, { ok: true });
      return;
    }

    if (url.pathname === "/api/tokens" && hub) {
      json(res, 200, hub.summary());
      return;
    }

    if (url.pathname === "/api/state") {
      const runtime = runtimeFor(url.searchParams.get("mint"));
      if (!runtime) {
        json(res, 404, { error: "The bot does not trade that token." });
        return;
      }
      json(res, 200, runtime.snapshot());
      return;
    }

    if (url.pathname === "/api/stream") {
      const runtime = runtimeFor(url.searchParams.get("mint"));
      if (!runtime) {
        json(res, 404, { error: "The bot does not trade that token." });
        return;
      }
      // Each open stream holds a connection: a caller gets a few, and all callers together a set number.
      const caller = callerOf(req);
      const mine = caller === null ? 0 : (watching.get(caller) ?? 0);
      if (caller !== null && (mine >= MAX_STREAMS_PER_CALLER || streams.size >= MAX_STREAMS)) {
        res.setHeader("retry-after", "30");
        json(res, 503, { error: "Too many live connections. The board still loads: it is read again every few seconds instead." });
        return;
      }
      if (caller !== null) watching.set(caller, mine + 1);
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(runtime.snapshot())}\n\n`);
      const off = runtime.on((event) => res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`));
      streams.add(res);
      req.on("close", () => {
        off();
        streams.delete(res);
        if (caller === null) return;
        const left = (watching.get(caller) ?? 1) - 1;
        if (left > 0) watching.set(caller, left);
        else watching.delete(caller);
      });
      return;
    }

    if (webDir) {
      const relative = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
      const file = join(webDir, relative || "index.html");
      // Files and folders whose name starts with a dot are settings, never pages.
      const hidden = relative.split(/[/\\]/).some((part) => part.startsWith("."));
      // Refuse anything that resolves outside the site folder.
      if (!hidden && (file === webDir || file.startsWith(webDir + sep)) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, {
          "content-type": TYPES[extname(file)] ?? "application/octet-stream",
          "cache-control": "no-cache",
        });
        createReadStream(file).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
  };

  server.listen(port);
  return server;
}

/**
 * Who is asking, for rate limiting. Behind a proxy that is the last address the proxy
 * added: earlier entries in the header are whatever the caller chose to send.
 */
function callerOf(req: IncomingMessage): string | null {
  const forwarded = req.headers["x-forwarded-for"];
  const chain = (Array.isArray(forwarded) ? forwarded.join(",") : (forwarded ?? "")).split(",").map((part) => part.trim()).filter(Boolean);
  const direct = req.socket.remoteAddress ?? "unknown";
  // No proxy in between and the connection comes from this machine: the operator.
  if (!chain.length && (direct === "127.0.0.1" || direct === "::1" || direct === "::ffff:127.0.0.1")) return null;
  return chain.at(-1) ?? direct;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((done, fail) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      // Past the limit nothing more is kept; far past it the connection is dropped.
      if (size > MAX_BODY * 32) req.destroy();
      else if (size <= MAX_BODY) chunks.push(chunk);
    });
    req.on("end", () => (size > MAX_BODY ? fail(new Error("too large")) : done(Buffer.concat(chunks).toString("utf8"))));
    req.on("error", fail);
  });
}
