import { timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { networkInterfaces } from "node:os";
import { extname, join, relative, resolve, isAbsolute } from "node:path";
import { MAX_COMMENT, type Op, OpError, ParseError, type Workspace } from "@cartograph/core";
import { z } from "zod";
import { type Hub, LaserBatch, PeerPatch } from "./hub.ts";
import type { ClaudeAsk, ClaudeState, WorkspaceInfo } from "./protocol.ts";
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
  /**
   * Names a person cannot take in the room: the agents' (Claude's) and the log's own authors.
   * Names are not authentication on a local tool, but nobody should be able to speak as Claude.
   */
  readonly reservedNames?: readonly string[];
  /** Secret other Cartograph processes on this workspace present to relay their agent's presence. */
  readonly roomToken?: string;
  /**
   * Open to the local network: listen on every interface, and let in a machine that is not this
   * one only after it opened the join link carrying this token.
   */
  readonly lan?: { readonly token: string };
  /** Claude in the room, when this process runs its own agent loop (packages/claude). */
  readonly assistant?: AssistantPort;
}

/**
 * The web view's side of Claude in the room: the agent loop itself lives in packages/claude and
 * is wired at the composition root, so this package never depends on the Claude API.
 * Its events reach the browsers through the hub, as `claude` server events.
 */
export interface AssistantPort {
  /** `canAsk`: whether the browser asking may start runs. */
  state(canAsk: boolean): ClaudeState;
  /** Starts a run for `by`, or says why not (busy, empty prompt). */
  ask(by: string, req: ClaudeAsk): { run: string } | { status: number; error: string };
  /** Stops the run in progress. False when there was none. */
  stop(): boolean;
  /** Clears the conversation. Refused while a run is in progress. */
  reset(): { ok: true } | { ok: false; error: string };
}

export interface WebServer {
  readonly url: string;
  readonly port: number;
  /** The link to give people on the network, when opened with `lan`. */
  readonly lanUrl?: string;
  close(): Promise<void>;
}

const json = (res: ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
};

/**
 * Loopback only by default, and only for Host headers that name this machine: a web page on
 * another origin cannot read the model through DNS rebinding. With `lan`, the machine's own
 * network addresses are accepted too.
 */
const hostAllowed = (req: IncomingMessage, port: number, names: ReadonlySet<string>): boolean => {
  const host = (req.headers.host ?? "").toLowerCase();
  return [...names].some((n) => host === `${n}:${port}`);
};

const originAllowed = (origin: string, port: number, names: ReadonlySet<string>): boolean => {
  try {
    const u = new URL(origin);
    return names.has(u.hostname) && u.port === String(port);
  } catch {
    return false;
  }
};

const LOOPBACK_NAMES = ["127.0.0.1", "localhost", "[::1]"];
const lanAddresses = (): string[] =>
  Object.values(networkInterfaces())
    .flat()
    .filter((a) => a && !a.internal && a.family === "IPv4")
    .map((a) => a!.address);

const isLoopback = (req: IncomingMessage): boolean => {
  const a = req.socket.remoteAddress ?? "";
  return a === "127.0.0.1" || a === "::1" || a === "::ffff:127.0.0.1";
};

const sameSecret = (a: string | undefined, b: string): boolean => {
  if (!a) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

const cookie = (req: IncomingMessage, name: string): string | undefined =>
  (req.headers.cookie ?? "")
    .split(";")
    .map((c) => c.trim().split("="))
    .find(([k]) => k === name)?.[1];

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const MAX_BODY = 64 * 1024;

/** What a display name may hold: letters (any script), digits, spaces and . ' _ - */
const NAME = /^[\p{L}\p{N} .'_-]{1,40}$/u;

const readJson = (req: IncomingMessage): Promise<unknown> =>
  new Promise((ok, fail) => {
    let size = 0;
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        fail(new HttpError(413, "body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        ok(JSON.parse(Buffer.concat(chunks).toString("utf8") || "null"));
      } catch {
        fail(new HttpError(400, "body is not JSON"));
      }
    });
    req.on("error", fail);
  });

const parse = <T>(schema: z.ZodType<T>, body: unknown): T => {
  const r = schema.safeParse(body);
  if (!r.success) throw new HttpError(400, r.error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; "));
  return r.data;
};

const Scalar = z.union([z.string().max(2000), z.number().finite(), z.boolean()]);
const Id = z.string().min(1).max(200);
const Name = z.string().trim().min(1).max(120);
const PropMap = z.record(z.string().min(1).max(120), Scalar);
/**
 * The page writes the same ops as Claude's tools: the registry checks kinds, schemas and which kinds
 * an edge may join, the core checks the structure, and baseVersion turns a race into a 409.
 * 200 ops leaves room for removing a busy element with all its edges.
 */
const PageOps = z
  .object({
    baseVersion: z.number().int().min(0),
    ops: z
      .array(
        z.discriminatedUnion("op", [
          z.object({ op: z.literal("set"), id: Id, key: z.string().min(1).max(120), value: Scalar.nullable() }).strict(),
          z.object({ op: z.literal("rename"), id: Id, name: Name }).strict(),
          z.object({ op: z.literal("put"), id: Id, kind: z.string().min(1).max(120), name: Name, props: PropMap, group: Id.optional() }).strict(),
          z
            .object({ op: z.literal("link"), id: z.string().min(1).max(450), kind: z.string().min(1).max(120), from: Id, to: Id, props: PropMap.optional() })
            .strict()
            .refine((l) => l.id === `${l.from}>${l.kind}>${l.to}`, "a link's id is from>kind>to"),
          z.object({ op: z.literal("remove"), id: z.string().min(1).max(450) }).strict(),
          z.object({ op: z.literal("group"), id: Id, name: Name, parent: Id.optional() }).strict(),
        ]),
      )
      .min(1)
      .max(200),
  })
  .strict();
/** Narrower than the core's rule: the name becomes a file name, so nothing Windows reads as more than one. */
const NewModel = z.object({ name: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,59}$/, "letters, digits, dashes and underscores") }).strict();
const NewComment = z.object({ text: z.string().min(1).max(MAX_COMMENT), on: z.string().min(1).max(200).optional() }).strict();
const ReplyBody = z.object({ text: z.string().min(1).max(MAX_COMMENT) }).strict();
const ResolveBody = z.object({ resolved: z.boolean() }).strict();
const Ask = z
  .object({
    prompt: z.string().trim().min(1).max(8000),
    model: z.string().min(1).max(200).optional(),
    selection: z.array(z.string().min(1).max(200)).max(50).optional(),
  })
  .strict();
const Relay = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state"), peer: z.string().regex(/^agent:[\w.-]{1,60}$/), state: z.object({ name: z.string().min(1).max(40), color: z.string() }).passthrough() }),
  z.object({ type: z.literal("leave"), peer: z.string().regex(/^agent:[\w.-]{1,60}$/) }),
  z.object({ type: z.literal("highlight"), by: z.string().min(1).max(60), model: z.string().min(1).max(200), ids: z.array(z.string().max(200)).max(50) }),
]);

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

  const modelOf = async (name: string) => {
    if (!(await ws.modelNames()).includes(name)) throw new HttpError(404, `no model "${name}"`);
    return ws.load(name);
  };

  // Compared as skeletons: compatibility-normalized, lowercase, letters and digits only, so
  // "C l a u d e", "ｃｌａｕｄｅ" or a zero-width joiner do not slip through. Names may only use
  // letters, digits, spaces and . ' _ - anyway (PeerPatch), and the page never sets the agent flag.
  const skeleton = (n: string) => n.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const reserved = new Set(["claude", "import", "external", ...(opts.reservedNames ?? [])].map(skeleton));
  const isReserved = (name: string | undefined) => !!name && (reserved.has(skeleton(name)) || !NAME.test(name.normalize("NFKC").trim()));

  /** The participant a post comes from: its stream must be open. */
  const who = (req: IncomingMessage) => {
    const peer = hub.peerOf(req.headers["x-cartograph-peer"] as string | undefined);
    if (!peer) throw new HttpError(401, "join the room first: open /api/events?join=1");
    return { peer, name: hub.stateOf(peer)!.name };
  };

  /**
   * Who may spend the host's API key: this machine only. A guest who came in through the LAN join
   * link sees Claude work, and cannot start it.
   */
  const claudeFor = (req: IncomingMessage) => {
    if (!opts.assistant) throw new HttpError(404, "no assistant in this view");
    return { assistant: opts.assistant, canAsk: isLoopback(req) };
  };

  const get = async (req: IncomingMessage, res: ServerResponse, url: URL, parts: string[]) => {
    if (parts[0] === "claude" && parts.length === 1) {
      const { assistant, canAsk } = claudeFor(req);
      return json(res, 200, assistant.state(canAsk));
    }
    if (parts[0] === "events" && parts.length === 1) {
      const asked = url.searchParams.get("name") ?? undefined;
      const join = url.searchParams.has("join")
        ? { ...(asked && !isReserved(asked) ? { name: asked } : {}), ...(url.searchParams.get("color") ? { color: url.searchParams.get("color")! } : {}) }
        : undefined;
      hub.attach(res, join);
      return;
    }
    if (parts[0] === "workspace" && parts.length === 1) {
      const info: WorkspaceInfo = { root: ws.root, models: await ws.modelNames(), addons: ws.registry.addons.map((a) => a.id) };
      return json(res, 200, info);
    }
    if (parts[0] === "models" && parts.length >= 2) {
      const name = parts[1]!;
      const { model, log } = await modelOf(name);
      if (parts.length === 2) return json(res, 200, toModelView(ws.registry, model));
      if (parts[2] === "activity" && parts.length === 3) {
        const limit = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 30) || 30));
        return json(res, 200, activity(ws.registry, name, log, limit));
      }
      if (parts[2] === "comments" && parts.length === 3) return json(res, 200, await ws.comments.threads(name));
    }
    return json(res, 404, { error: "not found" });
  };

  const post = async (req: IncomingMessage, res: ServerResponse, parts: string[]) => {
    if (parts[0] === "claude" && parts.length <= 2) {
      const { assistant, canAsk } = claudeFor(req);
      const { name } = who(req);
      if (!canAsk) throw new HttpError(403, "only the machine that runs Cartograph can ask the assistant here");
      if (parts.length === 1) {
        const r = assistant.ask(name, parse(Ask, await readJson(req)));
        return "run" in r ? json(res, 202, r) : json(res, r.status, { error: r.error });
      }
      if (parts[1] === "stop") return json(res, 200, { stopped: assistant.stop() });
      if (parts[1] === "reset") {
        const r = assistant.reset();
        return json(res, r.ok ? 200 : 409, r.ok ? { ok: true } : { error: r.error });
      }
    }
    if (parts[0] === "relay" && parts.length === 1) {
      // another Cartograph process on this workspace: a program, not a page
      if (!opts.roomToken || req.headers.origin !== undefined || !sameSecret((req.headers.authorization ?? "").replace(/^Bearer /, ""), opts.roomToken))
        throw new HttpError(403, "not a member of this room");
      hub.publish(parse(Relay, await readJson(req)) as never);
      return json(res, 200, { ok: true });
    }
    if (parts[0] === "presence" && parts.length === 1) {
      const { peer } = who(req);
      const patch = parse(PeerPatch, await readJson(req));
      if (isReserved(patch.name)) throw new HttpError(400, `"${patch.name}" is taken: it names an agent or the log itself`);
      hub.patch(peer, patch);
      res.writeHead(204).end();
      return;
    }
    if (parts[0] === "laser" && parts.length === 1) {
      const { peer } = who(req);
      const b = parse(LaserBatch, await readJson(req));
      hub.laser(peer, b.model, b.points);
      res.writeHead(204).end();
      return;
    }
    if (parts[0] === "models" && parts.length === 1) {
      who(req);
      const m = await ws.create(parse(NewModel, await readJson(req)).name);
      return json(res, 201, { name: m.name, version: m.version });
    }
    if (parts[0] === "models" && parts.length >= 3) {
      const name = parts[1]!;
      const { name: author } = who(req);
      const { model } = await modelOf(name);
      if (parts[2] === "ops" && parts.length === 3) {
        const b = parse(PageOps, await readJson(req));
        // a put on an existing element moves it; changing its kind would strand its edges and props
        for (const op of b.ops)
          if (op.op === "put" && model.elements.has(op.id) && model.elements.get(op.id)!.kind !== op.kind)
            throw new HttpError(422, `"${op.id}" is a ${model.elements.get(op.id)!.kind}: remove it and add a ${op.kind} instead`);
        const r = await ws.commit(name, b.ops as Op[], author, b.baseVersion);
        if (r.ok) return json(res, 200, { ok: true, version: r.model.version });
        return json(res, r.version !== b.baseVersion ? 409 : 422, { ok: false, version: r.version, errors: r.errors });
      }
      if (parts[2] === "comments") {
        if (parts.length === 3) {
          const b = parse(NewComment, await readJson(req));
          let pin: { on: string; name?: string } | undefined;
          if (b.on) {
            const target = model.elements.get(b.on) ?? model.groups.get(b.on);
            const edge = model.edges.get(b.on);
            if (!target && !edge) throw new HttpError(422, `nothing to pin to at "${b.on}"`);
            const label = target ? target.name : `${model.elements.get(edge!.from)?.name ?? edge!.from} → ${model.elements.get(edge!.to)?.name ?? edge!.to}`;
            pin = { on: b.on, name: label };
          }
          return json(res, 201, await ws.comments.add(name, author, b.text, pin));
        }
        const thread = parts[3]!;
        if (parts.length === 4) return json(res, 201, await ws.comments.reply(name, author, thread, parse(ReplyBody, await readJson(req)).text));
        if (parts.length === 5 && parts[4] === "resolve")
          return json(res, 200, await ws.comments.resolve(name, author, thread, parse(ResolveBody, await readJson(req)).resolved));
      }
    }
    return json(res, 404, { error: "not found" });
  };

  const names = new Set(LOOPBACK_NAMES);
  if (opts.lan) for (const a of lanAddresses()) names.add(a);
  const JOIN_COOKIE = "cg_room";

  const server = createServer(async (req, res) => {
    try {
      if (!hostAllowed(req, port, names)) return json(res, 403, { error: "host not allowed" });
      const url = new URL(req.url ?? "/", `http://${req.headers.host}`);
      // another machine: only with the join link, which leaves a cookie behind
      if (opts.lan && !isLoopback(req)) {
        const offered = url.searchParams.get("join");
        if (offered !== null && sameSecret(offered, opts.lan.token)) {
          url.searchParams.delete("join");
          res.writeHead(302, {
            "set-cookie": `${JOIN_COOKIE}=${opts.lan.token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`,
            location: url.pathname + url.search,
          });
          return res.end();
        }
        if (!sameSecret(cookie(req, JOIN_COOKIE), opts.lan.token)) return json(res, 403, { error: "ask the host for the join link" });
      }
      const isApi = url.pathname === "/api" || url.pathname.startsWith("/api/");
      const parts = url.pathname.split("/").filter(Boolean).slice(1); // drop "api"
      if (req.method === "GET" || req.method === "HEAD") return isApi ? await get(req, res, url, parts) : await staticFile(res, url.pathname);
      if (req.method !== "POST" || !isApi) return json(res, 405, { error: "method not allowed" });
      // A page on another site may post to 127.0.0.1 with a form or a "simple" fetch. Asking for JSON
      // forces a CORS preflight, which this server never answers; the origin check covers the rest.
      if (!(req.headers["content-type"] ?? "").startsWith("application/json")) return json(res, 415, { error: "send application/json" });
      if (req.headers.origin !== undefined && !originAllowed(req.headers.origin, port, names)) return json(res, 403, { error: "origin not allowed" });
      return await post(req, res, parts);
    } catch (e) {
      const expected = e instanceof OpError || e instanceof ParseError || e instanceof HttpError;
      if (!expected) process.stderr.write(`[cartograph] web: ${e instanceof Error ? e.stack : String(e)}\n`);
      const status = e instanceof HttpError ? e.status : expected ? 422 : 500;
      if (!res.headersSent) json(res, status, { error: e instanceof Error ? e.message : String(e) });
      else res.end();
    }
  });

  try {
    port = await listen(server, opts.port, host);
  } catch (e) {
    if (!opts.fallback || (e as NodeJS.ErrnoException).code !== "EADDRINUSE") throw e;
    port = await listen(server, 0, host);
  }
  const url = `http://${host === "::1" ? "[::1]" : host === "0.0.0.0" ? "127.0.0.1" : host}:${port}/`;
  const lanIp = opts.lan ? lanAddresses()[0] : undefined;
  return {
    url,
    port,
    ...(opts.lan && lanIp ? { lanUrl: `http://${lanIp}:${port}/?join=${opts.lan.token}` } : {}),
    close: () =>
      new Promise<void>((ok) => {
        hub.close();
        server.closeAllConnections();
        server.close(() => ok());
      }),
  };
};
