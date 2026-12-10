/**
 * Live-only state: presence, never part of the model, never written to disk or Git.
 *
 * Presence is awareness, not data: each participant owns one small state object and the last
 * write wins. Nothing here needs merging, so nothing here needs a CRDT. The model keeps its own,
 * stronger story (server-ordered ops with a base version); presence only says who is looking at what.
 */

/** Where a participant points: a spot in model coordinates, or an element (an agent has no mouse). */
export type CursorAt = { readonly x: number; readonly y: number } | { readonly at: string };

/** What a viewer sees: the centre of their viewport in model coordinates, and their zoom. */
export interface ViewAt {
  readonly x: number;
  readonly y: number;
  readonly zoom: number;
}

export interface PeerState {
  readonly name: string;
  /** "#rrggbb", picked by the participant. */
  readonly color: string;
  /** An agent (Claude) rather than a person at a browser. */
  readonly agent?: boolean;
  /** The model on screen. */
  readonly model?: string;
  readonly cursor?: CursorAt | null;
  readonly view?: ViewAt | null;
  /** Ids selected, or for an agent the ids its last tool call touched. */
  readonly selection?: readonly string[];
  /** A field being edited: an element or edge id, and the prop key (or "name"). */
  readonly editing?: { readonly id: string; readonly key: string } | null;
  /** Peer id this participant's view follows. */
  readonly following?: string | null;
  /** A word on what an agent is doing: reading, editing, pointing, checking, commenting. */
  readonly doing?: string | null;
}

export type PresenceEvent =
  /** The whole state of one participant: joined or changed. */
  | { type: "state"; peer: string; state: PeerState }
  | { type: "leave"; peer: string }
  /** Points drawn by a laser since the last batch, in model coordinates. They fade on screen. */
  | { type: "laser"; peer: string; model: string; points: readonly (readonly [number, number])[] }
  /** Claude pointing at elements while it explains (model_highlight). */
  | { type: "highlight"; by: string; model: string; ids: readonly string[] };

export interface LiveChannel {
  publish(event: PresenceEvent): void;
}

export const noopLiveChannel: LiveChannel = { publish: () => {} };

/** The peer id of an agent writing as `author`, e.g. "agent:claude". */
export const agentPeer = (author: string): string => `agent:${author}`;
