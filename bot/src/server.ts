import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer, type Server, type ServerResponse } from "node:http";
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

/**
 * Serves the bot's public, read-only state:
 *   GET /api/state   the full snapshot as JSON
 *   GET /api/stream  server-sent events: a snapshot on connect, then every tick, trade, claim and log entry
 * and, for convenience, the website's static files from `webDir`.
 * There is no endpoint that changes anything.
 */
export function startServer(options: { runtime: Runtime; port: number; webDir?: string }): Server {
  const { runtime, port, webDir } = options;
  const streams = new Set<ServerResponse>();

  runtime.on((event) => {
    if (streams.size === 0) return;
    const frame = `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
    for (const stream of streams) stream.write(frame);
  });

  // Comment frames keep idle connections open through proxies.
  setInterval(() => {
    for (const stream of streams) stream.write(": keep-alive\n\n");
  }, 25_000).unref();

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("access-control-allow-origin", "*");

    if (req.method !== "GET" && req.method !== "HEAD") {
      res.writeHead(405, { allow: "GET, HEAD" }).end();
      return;
    }

    if (url.pathname === "/api/state") {
      res.writeHead(200, { "content-type": TYPES[".json"], "cache-control": "no-store" });
      res.end(JSON.stringify(runtime.snapshot()));
      return;
    }

    if (url.pathname === "/api/stream") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-store",
        connection: "keep-alive",
      });
      res.write(`event: snapshot\ndata: ${JSON.stringify(runtime.snapshot())}\n\n`);
      streams.add(res);
      req.on("close", () => streams.delete(res));
      return;
    }

    if (webDir) {
      const relative = normalize(decodeURIComponent(url.pathname)).replace(/^([/\\])+/, "");
      const file = join(webDir, relative || "index.html");
      // Refuse anything that resolves outside the site folder.
      if ((file === webDir || file.startsWith(webDir + sep)) && existsSync(file) && statSync(file).isFile()) {
        res.writeHead(200, {
          "content-type": TYPES[extname(file)] ?? "application/octet-stream",
          "cache-control": "no-cache",
        });
        createReadStream(file).pipe(res);
        return;
      }
    }

    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" }).end("Not found");
  });

  server.listen(port);
  return server;
}
