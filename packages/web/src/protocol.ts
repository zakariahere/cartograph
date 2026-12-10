/**
 * What the browser receives. Plain JSON, no Maps, no zod: the app bundles this file,
 * so it must not import anything that runs only in Node.
 */

export type Scalar = string | number | boolean;
export type Severity = "error" | "warn" | "info";

export interface KindInfo {
  readonly kind: string;
  /** Kind without its namespace when unambiguous, as the tools print it. */
  readonly short: string;
  /** Label shown on the box, from the add-on's render hints. */
  readonly label: string;
  readonly doc: string;
  readonly addon: string;
  readonly shape: "rectangle" | "ellipse" | "diamond";
  readonly fill?: string;
  readonly stroke?: string;
}

export interface EdgeKindInfo {
  readonly kind: string;
  readonly short: string;
  readonly label: string;
  readonly doc: string;
  readonly addon: string;
  /** Data flows from `to` to `from`: the arrow is drawn the other way. */
  readonly reverse: boolean;
  readonly dashed: boolean;
}

export interface PropView {
  readonly key: string;
  /** Short key of the compact line format, when the add-on declares one. */
  readonly short?: string;
  readonly value: Scalar;
  /** Filled in from the schema default, not stored in the model. */
  readonly defaulted: boolean;
}

export interface ElementView {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly group?: string;
  readonly props: readonly PropView[];
}

export interface EdgeView {
  readonly id: string;
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  readonly props: readonly PropView[];
}

export interface GroupView {
  readonly id: string;
  readonly name: string;
  readonly parent?: string;
}

export interface FindingView {
  readonly severity: Severity;
  readonly rule: string;
  readonly subjects: readonly string[];
  readonly message: string;
  readonly fix?: string;
}

export type Tone = "good" | "warn" | "bad" | "info";

export interface BadgeView {
  readonly text: string;
  readonly tone: Tone;
  readonly title?: string;
}

export interface ScoreItemView {
  readonly label: string;
  readonly status: "pass" | "fail" | "n/a";
  readonly ref?: string;
  readonly detail?: string;
  readonly subjects?: readonly string[];
}

export interface ScorecardView {
  readonly id: string;
  readonly title: string;
  /** 0..1 */
  readonly score: number;
  readonly grade: string;
  readonly subjects: readonly string[];
  readonly items: readonly ScoreItemView[];
}

/** What one add-on draws over the model: badges by element or edge id, and graded scorecards. */
export interface OverlayView {
  readonly addon: string;
  readonly title: string;
  readonly badges: Readonly<Record<string, readonly BadgeView[]>>;
  readonly scorecards: readonly ScorecardView[];
}

export interface ModelView {
  readonly name: string;
  readonly version: number;
  readonly groups: readonly GroupView[];
  readonly elements: readonly ElementView[];
  readonly edges: readonly EdgeView[];
  readonly findings: readonly FindingView[];
  readonly overlays: readonly OverlayView[];
  readonly kinds: Readonly<Record<string, KindInfo>>;
  readonly edgeKinds: Readonly<Record<string, EdgeKindInfo>>;
  readonly addons: readonly { id: string; doc: string }[];
}

export interface ActivityEntry {
  readonly version: number;
  readonly from: number;
  readonly author: string;
  readonly at: string;
  readonly lines: readonly string[];
  readonly touched: readonly string[];
}

export interface WorkspaceInfo {
  readonly root: string;
  readonly models: readonly string[];
  readonly addons: readonly string[];
}

/** Server-sent events on /api/events. The event name is `type`. */
export type ServerEvent =
  | { type: "change"; model: string; version: number; entries: readonly ActivityEntry[] }
  | { type: "problem"; model: string; message: string }
  | { type: "presence"; event: Presence };

/** Mirrors core's PresenceEvent; live-only, never saved. */
export type Presence =
  | { type: "highlight"; by: string; model: string; ids: readonly string[] }
  | { type: "cursor"; by: string; model: string; x: number; y: number }
  | { type: "laser"; by: string; model: string; points: readonly [number, number][] }
  | { type: "selection"; by: string; model: string; ids: readonly string[] }
  | { type: "follow"; by: string; model: string; target: string | null };
