import { existsSync } from "node:fs";
import { readFile, rm } from "node:fs/promises";
import { request } from "node:http";
import { join, resolve } from "node:path";
import {
  type LiveChannel,
  type PeerState,
  type PresenceEvent,
  type ToolSpec,
  type Workspace,
  type WorkspaceConfig,
  agentPeer,
  readConfig,
  safeWriteFile,
} from "@cartograph/core";

/**
 * One room per workspace. The process that serves the web view writes where it listens into the
 * (gitignored) op log folder. A second Cartograph process on the same workspace, typically the one
 * Claude Code starts while `npm run view` already runs, finds it there and joins that room: it
 * relays its agent's presence instead of opening a second view nobody looks at. Model changes and
 * comments need no relay: they go through the files, which the serving process watches.
 */
export interface RoomInfo {
  readonly url: string;
  readonly token: string;
}

interface RoomFile extends RoomInfo {
  readonly pid: number;
  readonly root: string;
}

const roomPath = (root: string, config: WorkspaceConfig) => join(root, config.opLog, "room.json");

export const openRoom = async (ws: Workspace, info: RoomInfo): Promise<boolean> => {
  const file: RoomFile = { ...info, pid: process.pid, root: ws.root };
  await safeWriteFile(ws.root, roomPath(ws.root, ws.config), JSON.stringify(file, null, 2) + "\n");
  return true;
};

/** Removes the room file if it is still ours. */
export const closeRoom = async (ws: Workspace, token: string): Promise<void> => {
  const p = roomPath(ws.root, ws.config);
  if (!existsSync(p)) return;
  const cur = JSON.parse(await readFile(p, "utf8")) as Partial<RoomFile>;
  if (cur.token === token) await rm(p, { force: true });
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

const samePath = (a: string, b: string) => {
  const [x, y] = [resolve(a), resolve(b)];
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
};

const getJson = (url: string, timeoutMs: number): Promise<unknown> =>
  new Promise((ok, fail) => {
    const req = request(url, { timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c: string) => (body += c));
      res.on("end", () => {
        try {
          ok(res.statusCode === 200 ? JSON.parse(body) : undefined);
        } catch (e) {
          fail(e);
        }
      });
    });
    req.on("timeout", () => req.destroy(new Error("timeout")));
    req.on("error", fail);
    req.end();
  });

/** The live room of the workspace at `root`, if a Cartograph process serves one and answers. */
export const findRoom = async (root: string, timeoutMs = 1000): Promise<RoomInfo | undefined> => {
  const abs = resolve(root);
  const p = roomPath(abs, await readConfig(abs));
  if (!existsSync(p)) return undefined;
  try {
    const f = JSON.parse(await readFile(p, "utf8")) as RoomFile;
    if (typeof f.url !== "string" || typeof f.token !== "string" || !samePath(f.root ?? "", abs)) return undefined;
    if (typeof f.pid === "number" && f.pid !== process.pid && !alive(f.pid)) return undefined;
    const info = (await getJson(new URL("api/workspace", f.url).toString(), timeoutMs)) as { root?: string } | undefined;
    return info?.root && samePath(info.root, abs) ? { url: f.url, token: f.token } : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Presence for a room served by another process. Fire and forget: presence is a hint, and a
 * view that went away must never slow a tool call down or fail it.
 */
export class RelayChannel implements LiveChannel {
  private warned = false;
  constructor(private readonly room: RoomInfo) {}

  publish(event: PresenceEvent): void {
    const body = JSON.stringify(event);
    const req = request(new URL("api/relay", this.room.url), {
      method: "POST",
      timeout: 1500,
      headers: { "content-type": "application/json", authorization: `Bearer ${this.room.token}`, "content-length": Buffer.byteLength(body) },
    });
    req.on("response", (res) => res.resume());
    req.on("timeout", () => req.destroy());
    req.on("error", (e) => {
      if (!this.warned) process.stderr.write(`[cartograph] the shared view at ${this.room.url} stopped answering: ${e.message}\n`);
      this.warned = true;
    });
    req.end(body);
  }
}

const SKIP_KEYS = new Set(["model", "text", "kind", "name", "description", "where"]);

/** Every string in a tool call's arguments, outside keys that never hold an id. */
const strings = (v: unknown, out: string[] = [], key = ""): string[] => {
  if (SKIP_KEYS.has(key)) return out;
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) strings(x, out);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) strings(x, out, k);
  return out;
};

const doingOf = (tool: ToolSpec): string => {
  const n = tool.name;
  if (n === "model_highlight") return "pointing";
  if (n.startsWith("comment_")) return "commenting";
  if (n === "model_validate" || /_(check|trace|plan|score)/.test(n)) return "checking";
  return tool.readOnly ? "reading" : "editing";
};

export const AGENT_COLOR = "#0875ff";

/**
 * Claude as a participant: after each tool call, its cursor moves to what the call touched and
 * its selection rings those boxes, with a word on what it is doing. Ids come from the call's
 * arguments, kept only when they exist in the model after the call.
 */
export const agentPresence = (ws: Workspace, live: LiveChannel, author: string, display?: string) => {
  const peer = agentPeer(author);
  let state: PeerState = { name: display ?? (author === "claude" ? "Claude" : author), color: AGENT_COLOR, agent: true };
  const onCall = (tool: ToolSpec, args: Record<string, unknown>): void => {
    void (async () => {
      const name = await ws.resolveName(args.model as string | undefined);
      const m = (await ws.load(name)).model;
      const ids = [...new Set(strings(args))].filter((s) => m.elements.has(s) || m.edges.has(s) || m.groups.has(s));
      const at = [...ids].reverse().find((s) => m.elements.has(s) || m.groups.has(s)) ?? (ids.length ? ids[ids.length - 1] : undefined);
      state = {
        ...state,
        model: name,
        doing: doingOf(tool),
        ...(ids.length ? { selection: ids.slice(0, 50) } : state.model === name ? {} : { selection: [] }),
        ...(at ? { cursor: { at } } : state.model === name ? {} : { cursor: null }),
      };
      live.publish({ type: "state", peer, state });
    })().catch(() => undefined);
  };
  return {
    peer,
    onCall,
    leave: () => live.publish({ type: "leave", peer }),
  };
};
