import { useSyncExternalStore } from "react";
import type { PageOp, PeerState, ThreadView } from "../src/protocol.ts";

// ---------------------------------------------------------------- who am I

export interface Identity {
  readonly name: string;
  readonly color: string;
}

/** Hues that read on graphite and on cool white, and stay clear of the brand's electric blue (Claude's). */
export const PEER_COLORS = ["#ff5c8a", "#16b88a", "#f59e0b", "#a855f7", "#06b6d4", "#ef4444", "#84cc16", "#ec4899"];

const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);

export const loadIdentity = (): Identity & { known: boolean } => {
  const name = localStorage.getItem("cartograph.name");
  const color = localStorage.getItem("cartograph.color");
  return {
    name: name ?? "Guest",
    color: color && /^#[0-9a-f]{6}$/i.test(color) ? color : PEER_COLORS[hash(name ?? String(Math.random())) % PEER_COLORS.length]!,
    known: !!name,
  };
};

export const saveIdentity = (id: Identity) => {
  localStorage.setItem("cartograph.name", id.name);
  localStorage.setItem("cartograph.color", id.color);
};

export const initials = (name: string) =>
  name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join("") || "?";

// ---------------------------------------------------------------- the others

type Patch = { [K in keyof PeerState]?: PeerState[K] | null };

/**
 * Everyone else in the room. Cursors move 25 times a second, so they live outside React state:
 * the cursor layer reads the full map, the rest of the app reads `meta`, which only changes when
 * something other than a cursor did (selection, editing, view, who is here).
 */
class PeerStore {
  private all: Readonly<Record<string, PeerState>> = {};
  private metaSnap: Readonly<Record<string, PeerState>> = {};
  private metaKey = "";
  private readonly subs = new Set<() => void>();

  readonly subscribe = (f: () => void) => {
    this.subs.add(f);
    return () => this.subs.delete(f);
  };
  readonly peers = () => this.all;
  readonly meta = () => this.metaSnap;

  reset(peers: Record<string, PeerState>) {
    this.all = { ...peers };
    this.changed();
  }
  set(peer: string, state: PeerState) {
    this.all = { ...this.all, [peer]: state };
    this.changed();
  }
  remove(peer: string) {
    if (!(peer in this.all)) return;
    const { [peer]: _, ...rest } = this.all;
    this.all = rest;
    this.changed();
  }

  private changed() {
    const meta = Object.fromEntries(Object.entries(this.all).map(([id, { cursor: _, ...s }]) => [id, s as PeerState]));
    const key = JSON.stringify(meta);
    if (key !== this.metaKey) {
      this.metaKey = key;
      this.metaSnap = meta;
    }
    for (const f of this.subs) f();
  }
}

export const peerStore = new PeerStore();
export const usePeers = () => useSyncExternalStore(peerStore.subscribe, peerStore.peers);
export const usePeerMeta = () => useSyncExternalStore(peerStore.subscribe, peerStore.meta);

// ---------------------------------------------------------------- laser trails

export interface Trail {
  color: string;
  points: { x: number; y: number; t: number }[];
}

export const LASER_FADE_MS = 1100;

/** Laser points by peer (and "me"), in model coordinates, with the time they were drawn. */
class LaserStore {
  readonly trails = new Map<string, Trail>();
  private readonly subs = new Set<() => void>();
  subscribe(f: () => void) {
    this.subs.add(f);
    return () => this.subs.delete(f);
  }
  add(peer: string, color: string, points: readonly (readonly [number, number])[]) {
    const now = performance.now();
    const t = this.trails.get(peer) ?? { color, points: [] };
    t.color = color;
    // a batch spans ~50 ms: spread its points over it so the trail fades smoothly, not in steps
    points.forEach(([x, y], i) => t.points.push({ x, y, t: now - (points.length - 1 - i) * (50 / points.length) }));
    this.trails.set(peer, t);
    for (const f of this.subs) f();
  }
  /** Drops faded points; true while anything is left to draw. */
  prune(now: number): boolean {
    for (const [k, t] of this.trails) {
      t.points = t.points.filter((p) => now - p.t < LASER_FADE_MS);
      if (!t.points.length) this.trails.delete(k);
    }
    return this.trails.size > 0;
  }
}

export const laserStore = new LaserStore();

// ---------------------------------------------------------------- talking to the room

export interface PostResult<T> {
  readonly ok: boolean;
  readonly status: number;
  readonly body: T & { error?: string; errors?: string[]; version?: number };
}

/**
 * This tab's voice in the room. Presence patches are merged and sent at most every 40 ms;
 * laser points go in batches every 50 ms. Everything waits for the token of the first event.
 */
class RoomClient {
  token = "";
  peer = "";
  private pending: Patch = {};
  private timer: number | undefined;
  private laserBuf: [number, number][] = [];
  private laserModel = "";
  private laserTimer: number | undefined;

  joined(peer: string, token: string) {
    this.peer = peer;
    this.token = token;
  }

  patch(p: Patch) {
    Object.assign(this.pending, p);
    if (this.timer === undefined) this.timer = window.setTimeout(() => this.flush(), 40);
  }

  private flush() {
    this.timer = undefined;
    if (!this.token || Object.keys(this.pending).length === 0) return;
    const body = this.pending;
    this.pending = {};
    void this.post("/api/presence", body);
  }

  laser(model: string, x: number, y: number) {
    this.laserModel = model;
    this.laserBuf.push([Math.round(x), Math.round(y)]);
    if (this.laserTimer === undefined)
      this.laserTimer = window.setTimeout(() => {
        this.laserTimer = undefined;
        const points = this.laserBuf.splice(0, 120);
        if (points.length && this.token) void this.post("/api/laser", { model: this.laserModel, points });
      }, 50);
  }

  async post<T = Record<string, never>>(path: string, body: unknown): Promise<PostResult<T>> {
    const r = await fetch(path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-cartograph-peer": this.token },
      body: JSON.stringify(body),
    });
    const text = await r.text();
    return { ok: r.ok, status: r.status, body: text ? JSON.parse(text) : {} };
  }

  private m = (model: string) => `/api/models/${encodeURIComponent(model)}`;
  create = (name: string) => this.post<{ name: string; version: number }>("/api/models", { name });
  comment = (model: string, text: string, on?: string) => this.post<ThreadView>(`${this.m(model)}/comments`, on ? { text, on } : { text });
  reply = (model: string, thread: string, text: string) => this.post<ThreadView>(`${this.m(model)}/comments/${encodeURIComponent(thread)}`, { text });
  resolve = (model: string, thread: string, resolved: boolean) => this.post<ThreadView>(`${this.m(model)}/comments/${encodeURIComponent(thread)}/resolve`, { resolved });
  ops = (model: string, baseVersion: number, ops: PageOp[]) => this.post<{ version: number }>(`${this.m(model)}/ops`, { baseVersion, ops });
}

export const room = new RoomClient();
