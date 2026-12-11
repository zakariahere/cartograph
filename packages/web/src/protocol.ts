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
  /** Element kinds allowed at each end, as the add-on declares them: what a person may connect. */
  readonly from: readonly string[];
  readonly to: readonly string[];
}

/** One thing a person can add by hand: a kind and the props it starts with. */
export interface PaletteItem {
  readonly kind: string;
  readonly label: string;
  readonly hint: string;
  readonly props: Readonly<Record<string, Scalar>>;
}

/** What one add-on offers to add. */
export interface PaletteSection {
  readonly addon: string;
  readonly items: readonly PaletteItem[];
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
  /** What a person can add by hand, per enabled add-on. */
  readonly palette: readonly PaletteSection[];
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
  | { type: "presence"; event: Presence }
  /** First event of a stream that joined: who this tab is, and the token to post presence with. */
  | { type: "hello"; peer: string; token: string }
  /** Second event of a joined stream: everyone already here. */
  | { type: "peers"; peers: Readonly<Record<string, PeerState>> }
  /** The comments of a model changed: fetch them again. */
  | { type: "comments"; model: string }
  /** Claude working in the room on someone's request, as it streams. */
  | { type: "claude"; event: ClaudeEvent };

// Claude in the room: the web app's own agent loop on the Claude API (packages/claude).

export type ClaudeOutcome = "done" | "stopped" | "failed" | "refused" | "limit";

/**
 * One run is one request from one person: Claude's text, its thinking summaries and its tool calls
 * as they stream. A call's input arrives many times while Claude writes it (`done` false), then
 * once whole (`done` true), then its result.
 */
export type ClaudeEvent =
  | { kind: "start"; run: string; by: string; prompt: string; model?: string; at: string }
  /** The API has the prompt and Claude has started on it: the first response of the run began. */
  | { kind: "seen"; run: string }
  | { kind: "text"; run: string; delta: string }
  | { kind: "thinking"; run: string; delta: string }
  | { kind: "call"; run: string; call: string; tool: string; input: unknown; done: boolean }
  | { kind: "result"; run: string; call: string; ok: boolean; text: string }
  | { kind: "end"; run: string; outcome: ClaudeOutcome; message?: string; usage?: ClaudeUsage }
  /** The conversation was cleared: the next request starts fresh. */
  | { kind: "reset" };

export interface ClaudeUsage {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface ClaudeStatus {
  readonly model: string;
  readonly effort: string;
  /** The provider plugged in: "anthropic" (Claude) or "openai" (an OpenAI-compatible server). Absent means Claude. */
  readonly provider?: string;
  /** Who the room sees: "Claude", "Qwen". Absent means Claude. */
  readonly name?: string;
  /**
   * Where the API credentials come from. "none": nothing found yet, the panel says how to set them.
   * "local": a server on this machine that needs no key.
   */
  readonly credentials: "env" | "profile" | "local" | "none";
  /** The run in progress, if any: one at a time per room. */
  readonly busy?: { readonly run: string; readonly by: string };
  /** Whether this browser may start runs. Guests on the network watch: the host's key pays. */
  readonly canAsk: boolean;
}

/** GET /api/claude: the status, and the conversation so far for a page that just opened. */
export interface ClaudeState {
  readonly status: ClaudeStatus;
  readonly log: readonly ClaudeEvent[];
}

/** POST /api/claude */
export interface ClaudeAsk {
  readonly prompt: string;
  /** The model the person has open. */
  readonly model?: string;
  /** What they have selected, as context. */
  readonly selection?: readonly string[];
}

// Mirrors core's live.ts: live-only, never saved. Mirrored rather than imported, like the rest of this file.

export type CursorAt = { readonly x: number; readonly y: number } | { readonly at: string };

export interface PeerState {
  readonly name: string;
  readonly color: string;
  readonly agent?: boolean;
  readonly model?: string;
  readonly cursor?: CursorAt | null;
  readonly view?: { readonly x: number; readonly y: number; readonly zoom: number } | null;
  readonly selection?: readonly string[];
  readonly editing?: { readonly id: string; readonly key: string } | null;
  readonly following?: string | null;
  readonly doing?: string | null;
}

export type Presence =
  | { type: "state"; peer: string; state: PeerState }
  | { type: "leave"; peer: string }
  | { type: "laser"; peer: string; model: string; points: readonly (readonly [number, number])[] }
  | { type: "highlight"; by: string; model: string; ids: readonly string[] };

// Mirrors core's comments.ts.

export interface ReplyView {
  readonly id: string;
  readonly by: string;
  /** Written by an agent (Claude) through its tools: set by the server, never by a name. */
  readonly agent?: boolean;
  readonly at: string;
  readonly text: string;
}

export interface ThreadView extends ReplyView {
  readonly on?: string;
  readonly name?: string;
  readonly replies: readonly ReplyView[];
  readonly resolved: boolean;
  readonly resolvedBy?: string;
  readonly updated: string;
}

/**
 * Body of POST /api/models/:name/ops: the same ops Claude's tools write, under the editor's name and
 * against the version they looked at. A put may create an element or move one to another group,
 * never change its kind; a link's id is always from>kind>to, as the tools derive it.
 */
export type PageOp =
  | { op: "set"; id: string; key: string; value: Scalar | null }
  | { op: "rename"; id: string; name: string }
  | { op: "put"; id: string; kind: string; name: string; props: Readonly<Record<string, Scalar>>; group?: string }
  | { op: "link"; id: string; kind: string; from: string; to: string; props?: Readonly<Record<string, Scalar>> }
  | { op: "remove"; id: string }
  | { op: "group"; id: string; name: string; parent?: string };
