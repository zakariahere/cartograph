import { useEffect, useRef, useState } from "react";
import type { ActivityEntry, ClaudeEvent, ModelView, PeerState, Presence, ServerEvent, ThreadView, WorkspaceInfo } from "../src/protocol.ts";

const getJson = async <T,>(path: string): Promise<T> => {
  const r = await fetch(path, { cache: "no-store" });
  const body = await r.json();
  if (!r.ok) throw new Error(body?.error ?? `${r.status}`);
  return body as T;
};

export const api = {
  workspace: () => getJson<WorkspaceInfo>("/api/workspace"),
  model: (name: string) => getJson<ModelView>(`/api/models/${encodeURIComponent(name)}`),
  activity: (name: string, limit = 40) => getJson<ActivityEntry[]>(`/api/models/${encodeURIComponent(name)}/activity?limit=${limit}`),
  comments: (name: string) => getJson<ThreadView[]>(`/api/models/${encodeURIComponent(name)}/comments`),
};

export type Connection = "connecting" | "live" | "offline";

export interface LiveHandlers {
  onChange(e: Extract<ServerEvent, { type: "change" }>): void;
  onProblem(e: Extract<ServerEvent, { type: "problem" }>): void;
  /** Every presence event lands here; the app decides which kinds it draws. */
  onPresence(p: Presence): void;
  /** The stream came back after a drop: anything may have changed meanwhile. */
  onReconnect(): void;
  /** This tab joined the room (again, after a drop): its id and token, and who is already here. */
  onHello(peer: string, token: string): void;
  onPeers(peers: Readonly<Record<string, PeerState>>): void;
  onComments(model: string): void;
  /** Claude at work in the room. */
  onClaude(e: ClaudeEvent): void;
}

/**
 * One EventSource for the page, joined to the room as `who`. The browser reconnects by itself;
 * each reconnect is a new join with a new id, so the app says again where it is.
 */
export const useLive = (handlers: LiveHandlers, who: () => { name: string; color: string }): Connection => {
  const [state, setState] = useState<Connection>("connecting");
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const me = who();
    const es = new EventSource(`/api/events?join=1&name=${encodeURIComponent(me.name)}&color=${encodeURIComponent(me.color)}`);
    let dropped = false;
    es.onopen = () => {
      setState("live");
      if (dropped) ref.current.onReconnect();
      dropped = false;
    };
    es.onerror = () => {
      dropped = true;
      setState(es.readyState === EventSource.CLOSED ? "offline" : "connecting");
    };
    const on = <T extends ServerEvent["type"]>(type: T, f: (e: Extract<ServerEvent, { type: T }>) => void) =>
      es.addEventListener(type, (m) => f(JSON.parse((m as MessageEvent<string>).data)));
    on("change", (e) => ref.current.onChange(e));
    on("problem", (e) => ref.current.onProblem(e));
    on("presence", (e) => ref.current.onPresence(e.event));
    on("hello", (e) => ref.current.onHello(e.peer, e.token));
    on("peers", (e) => ref.current.onPeers(e.peers));
    on("comments", (e) => ref.current.onComments(e.model));
    on("claude", (e) => ref.current.onClaude(e.event));
    return () => es.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return state;
};
