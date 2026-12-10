/**
 * Live-only state: presence, never part of the model, never written to disk or Git.
 * Phase 1 ships the interface and a no-op channel; the web app will plug a WebSocket
 * fan-out in here without touching the model or the op log.
 */
export type PresenceEvent =
  | { type: "highlight"; by: string; model: string; ids: readonly string[] }
  | { type: "cursor"; by: string; model: string; x: number; y: number }
  | { type: "laser"; by: string; model: string; points: readonly [number, number][] }
  | { type: "selection"; by: string; model: string; ids: readonly string[] }
  | { type: "follow"; by: string; model: string; target: string | null };

export interface LiveChannel {
  publish(event: PresenceEvent): void;
}

export const noopLiveChannel: LiveChannel = { publish: () => {} };
