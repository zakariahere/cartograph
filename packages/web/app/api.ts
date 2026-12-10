import { useEffect, useRef, useState } from "react";
import type { ActivityEntry, ModelView, Presence, ServerEvent, WorkspaceInfo } from "../src/protocol.ts";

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
};

export type Connection = "connecting" | "live" | "offline";

export interface LiveHandlers {
  onChange(e: Extract<ServerEvent, { type: "change" }>): void;
  onProblem(e: Extract<ServerEvent, { type: "problem" }>): void;
  /** Every presence event lands here; the app decides which kinds it draws. */
  onPresence(p: Presence): void;
  /** The stream came back after a drop: anything may have changed meanwhile. */
  onReconnect(): void;
}

/** One EventSource for the page. The browser reconnects by itself; we only report the state. */
export const useLive = (handlers: LiveHandlers): Connection => {
  const [state, setState] = useState<Connection>("connecting");
  const ref = useRef(handlers);
  ref.current = handlers;
  useEffect(() => {
    const es = new EventSource("/api/events");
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
    return () => es.close();
  }, []);
  return state;
};
