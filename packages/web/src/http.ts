import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, relative, resolve, isAbsolute } from "node:path";
import { OpError, ParseError, type Workspace } from "@cartograph/core";
import type { Hub } from "./hub.ts";
import type { WorkspaceInfo } from "./protocol.ts";
import { activity, toModelView } from "./viewmodel.ts";

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".map": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
};

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Cartograph</title>
<body style="font:16px system-ui;padding:40px">The web app is not built. Run <code>npm run build</code>.</body>`;

export interface WebOptions {
  readonly workspace: Workspace;
  readonly hub: Hub;
  /** Folder of the built app (index.html, app.js, app.css, assets/). */
  readonly assets: string;
  readonly port: number;
  readonly host?: string;
  /** When the port is taken, listen on a free one instead of failing. */
  readonly fallback?: boolean;
}

export interface WebServer {
  readonly url: string;
  readonly port: number;
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/**
 * Loopback only, and only for Host headers that name the loopback: a web page on another
 * origin cannot read the model through DNS rebinding. The API is read-only: the browser
 * renders the model, Claude and the tools change it.
 */
const hostAllowed = (req: IncomingMessage, port: number): boolean => {
  const host = (req.headers.host ?? "").toLowerCase();
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(host);
};

const listen = (server: Server, port: number, host: string): Promise<number> =>
  new Promise((ok, fail) => {
    const onError = (e: Error) => {
      server.off("listening", onListening);
      fail(e);
    };
    const onListening = () => {
      server.off("error", onError);
      ok((server.address() as AddressInfo).port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });

export const startWebServer = async (opts: WebOptions): Promise<WebServer> => {
  const { workspace: ws, hub } = opts;
  const host = opts.host ?? "127.0.0.1";
  const assets = resolve(opts.assets);
  let port = 0;

  const staticFile = async (res: ServerResponse, urlPath: string) => {
    const rel = decodeURIComponent(urlPath).replace(/^\/+/, "") || "index.html";
    let file = resolve(assets, rel);
    const r = relative(assets, file);
    if (r.startsWith("..") || isAbsolute(r)) return json(res, 404, { error: "not found" });
    // unknown paths are app routes: serve the app
    if (!existsSync(file) || !statSync(file).isFile()) file = join(assets, "index.html");
    if (!existsSync(file)) {
      res.writeHead(200, { "content-type": TYPES[".html"]! });
      return res.end(NOT_BUILT);
    }
    const hashed = /-[A-Z0-9]{8}\.[a-z0-9]+$/i.test(file);
    res.writeHead(200, {
      "content-type": TYPES[extname(file)] ?? "application/octet-stream",
      "cache-control": hashed ? "public, max-age=31536000, immutable" : "no-cache",
      "x-content-type-options": "nosniff",
    });
    res.end(await readFile(file));
  };

  const api = async (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
    if (parts[0] === "events" && parts.length === 1) return hub.attach(res);
    if (parts[0] === "workspace" && parts.length === 1) {
      const info: WorkspaceInfo = { root: ws.root, models: await ws.modelNames(), addons: ws.registry.addons.map((a) => a.id) };
      return json(res, 200, info);
    }
    if (parts[0] === "models" && parts.length >= 2) {
      const name = parts[1]!;
      if (!(await ws.modelNames()).includes(name)) return json(res, 404, { error: `no model "${name}"` });
      const { model, log } = await ws.load(name);
      if (parts.length === 2) return json(res, 200, toModelView(ws.registry, model));
      if (parts[2] === "activity" && parts.length === 3) {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 30) || 30));
        return json(res, 200, activity(ws.registry, name, log, limit));
      }
    }
    return json(res, 404, { error: "not found" });
  };

  const server = createServer(async (req, res) => {
    try {
      if (!hostAllowed(req, port)) return json(res, 403, { error: "host not allowed" });
      if (req.method !== "GET" && req.method !== "HEAD") return json(res, 405, { error: "read-only" });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return await api(req, res, url);
      return await staticFile(res, url.pathname);
    } catch (e) {
      const expected = e instanceof OpError || e instanceof ParseError;
      if (!expected) process.stderr.write(`[cartograph] web: ${e instanceof Error ? e.stack : String(e)}\n`);
      if (!res.headersSent) json(res, expected ? 422 : 500, { error: e instanceof Error ? e.message : String(e) });
      else res.end();
    }
  });

  try {
    port = await listen(server, opts.port, host);
  } catch (e) {
    if (!opts.fallback || (e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    port = await listen(server, 0, host);
  }
  const url = `http://${host === "::1" ? "[::1]" : host}:${port}/`;
  return {
    url,
    port,
    close: () =>
      new Promise<void>((ok) => {
        hub.close();
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
};
