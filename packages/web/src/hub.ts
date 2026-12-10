import { randomBytes } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { LiveChannel, PeerState, PresenceEvent } from "@cartograph/core";
import { z } from "zod";
import type { ServerEvent } from "./protocol.ts";

const Id = z.string().min(1).max(200);
const Coord = z.number().finite().min(-1e7).max(1e7);

/** What a browser may say about itself. `agent` is not in it: only the server's own agents are agents. */
export const PeerPatch = z
  .object({
    name: z.string().trim().min(1).max(40),
    color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
    model: Id.nullable(),
    cursor: z.union([z.object({ x: Coord, y: Coord }).strict(), z.null()]),
    view: z.union([z.object({ x: Coord, y: Coord, zoom: z.number().min(0.01).max(10) }).strict(), z.null()]),
    selection: z.array(Id).max(200),
    editing: z.union([z.object({ id: Id, key: z.string().min(1).max(120) }).strict(), z.null()]),
    following: Id.nullable(),
  })
  .partial()
  .strict();
export type PeerPatch = z.infer<typeof PeerPatch>;

export const LaserBatch = z
  .object({ model: Id, points: z.array(z.tuple([Coord, Coord])).min(1).max(120) })
  .strict();

interface Peer {
  state: PeerState;
  /** The stream this peer joined with; agents have none and expire instead. */
  stream?: ServerResponse;
  seen: number;
}

const PALETTE = ["#ff5c8a", "#16b88a", "#f59e0b", "#a855f7", "#06b6d4", "#ef4444", "#84cc16", "#ec4899"];

/**
 * The room: every open browser, the presence of everyone in it, and the fan-out of model changes.
 *
 * Down is server-sent events, up is small JSON posts. A browser that joins gets a peer id and a
 * secret token in its first event; it says who it is and where it looks by posting patches under
 * that token. Its presence ends with its stream, so a closed tab leaves without a timeout.
 * Agents (Claude) have no stream: their presence fades after `agentTtlMs` without a tool call.
 *
 * It is also the workspace's LiveChannel, so Claude's highlights and the agent presence that the
 * tools publish travel the same pipe, and never touch the model or the log.
 */
export class Hub implements LiveChannel {
  private readonly clients = new Set<ServerResponse>();
  private readonly peers = new Map<string, Peer>();
  private readonly tokens = new Map<string, string>();
  private readonly timer: NodeJS.Timeout;
  private joined = 0;

  constructor(
    keepAliveMs = 25_000,
    private readonly agentTtlMs = 90_000,
  ) {
    // a comment line keeps proxies and idle sockets from closing the stream; the same tick expires quiet agents
    this.timer = setInterval(
      () => {
        this.write(": ping\n\n");
        this.expire();
      },
      Math.min(keepAliveMs, agentTtlMs / 3),
    );
    this.timer.unref();
  }

  /** Open streams, joined or not. */
  get size(): number {
    return this.clients.size;
  }

  /** Everyone present, by peer id. */
  get present(): ReadonlyMap<string, PeerState> {
    return new Map([...this.peers].map(([id, p]) => [id, p.state]));
  }

  /**
   * Opens a stream. A plain listener only hears changes; with `join` the stream is a participant:
   * it gets its id and token, then everyone already here.
   */
  attach(res: ServerResponse, join?: { name?: string; color?: string }): string | undefined {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write("retry: 1500\n\n");
    this.clients.add(res);
    let peer: string | undefined;
    if (join) {
      peer = `p-${randomBytes(4).toString("hex")}`;
      const token = randomBytes(18).toString("base64url");
      this.tokens.set(token, peer);
      const color = join.color && /^#[0-9a-f]{6}$/i.test(join.color) ? join.color : PALETTE[this.joined++ % PALETTE.length]!;
      const name = (join.name ?? "").trim().slice(0, 40) || "Guest";
      this.peers.set(peer, { state: { name, color }, stream: res, seen: Date.now() });
      this.sendTo(res, { type: "hello", peer, token });
      this.sendTo(res, { type: "peers", peers: Object.fromEntries(this.present) });
      this.broadcastState(peer);
      res.on("close", () => {
        this.tokens.delete(token);
        this.leave(peer!);
      });
    }
    res.on("close", () => this.clients.delete(res));
    return peer;
  }

  /** The peer a token belongs to, if it is still here. */
  peerOf(token: string | undefined): string | undefined {
    const p = token ? this.tokens.get(token) : undefined;
    return p && this.peers.has(p) ? p : undefined;
  }

  stateOf(peer: string): PeerState | undefined {
    return this.peers.get(peer)?.state;
  }

  /** A browser saying where it is now. Fields it leaves out keep their value; null clears one. */
  patch(peer: string, patch: PeerPatch): void {
    const p = this.peers.get(peer);
    if (!p) return;
    const next: Record<string, unknown> = { ...p.state };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete next[k];
      else next[k] = v;
    }
    // following yourself, or an id nobody has, means not following
    if (next.following === peer || (typeof next.following === "string" && !this.peers.has(next.following))) delete next.following;
    p.state = next as unknown as PeerState;
    p.seen = Date.now();
    this.broadcastState(peer);
  }

  laser(peer: string, model: string, points: readonly (readonly [number, number])[]): void {
    if (!this.peers.has(peer)) return;
    this.send({ type: "presence", event: { type: "laser", peer, model, points } });
  }

  send(event: ServerEvent): void {
    this.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  /**
   * Presence from inside the process (Claude's tools) or relayed by another Cartograph process
   * on this workspace. A state without a stream is an agent's, and expires.
   */
  publish(event: PresenceEvent): void {
    switch (event.type) {
      case "state": {
        const cur = this.peers.get(event.peer);
        if (cur?.stream) return; // a relay cannot speak for a browser
        this.peers.set(event.peer, { state: { ...event.state, agent: true }, seen: Date.now() });
        this.broadcastState(event.peer);
        return;
      }
      case "leave":
        if (!this.peers.get(event.peer)?.stream) this.leave(event.peer);
        return;
      default:
        this.send({ type: "presence", event });
    }
  }

  close(): void {
    clearInterval(this.timer);
    for (const c of this.clients) c.end();
    this.clients.clear();
    this.peers.clear();
    this.tokens.clear();
  }

  private leave(peer: string): void {
    if (!this.peers.delete(peer)) return;
    for (const [id, p] of this.peers)
      if (p.state.following === peer) {
        const { following: _, ...rest } = p.state;
        p.state = rest;
        this.broadcastState(id);
      }
    this.send({ type: "presence", event: { type: "leave", peer } });
  }

  private expire(): void {
    const cutoff = Date.now() - this.agentTtlMs;
    for (const [id, p] of this.peers) if (!p.stream && p.seen < cutoff) this.leave(id);
  }

  private broadcastState(peer: string): void {
    const p = this.peers.get(peer);
    if (p) this.send({ type: "presence", event: { type: "state", peer, state: p.state } });
  }

  private sendTo(res: ServerResponse, event: ServerEvent): void {
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
  }

  private write(chunk: string): void {
    for (const c of this.clients) c.write(chunk);
  }
}
