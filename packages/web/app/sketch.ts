import type { ClaudeEvent, ClaudeStatus, ClaudeUsage, EdgeView, ElementView, GroupView, ModelView, PropView, Scalar } from "../src/protocol.ts";

// ---------------------------------------------------------------- the conversation, folded

export interface CallView {
  readonly call: string;
  readonly tool: string;
  readonly input: unknown;
  /** Claude finished writing the input. */
  readonly done: boolean;
  readonly result?: { readonly ok: boolean; readonly text: string; readonly at: number };
}

export type Entry = { readonly type: "text" | "thinking"; readonly text: string } | { readonly type: "call"; readonly call: string };

export interface TurnView {
  readonly run: string;
  readonly by: string;
  readonly prompt: string;
  readonly model?: string;
  readonly at: string;
  readonly entries: readonly Entry[];
  readonly calls: Readonly<Record<string, CallView>>;
  /** Claude has the prompt and started on it. */
  readonly seen?: boolean;
  readonly outcome?: Extract<ClaudeEvent, { kind: "end" }>["outcome"];
  readonly message?: string;
  readonly usage?: ClaudeUsage;
  /** When it ended, by this page's clock. */
  readonly endedAt?: number;
}

export interface ClaudeUi {
  readonly status?: ClaudeStatus;
  readonly turns: readonly TurnView[];
}

/** Folds one event into the conversation. Pure: only the turn it touches is copied. */
export const applyClaude = (ui: ClaudeUi, e: ClaudeEvent, now = Date.now()): ClaudeUi => {
  if (e.kind === "reset") return { ...ui, turns: [] };
  if (e.kind === "start") {
    const turn: TurnView = { run: e.run, by: e.by, prompt: e.prompt, ...(e.model ? { model: e.model } : {}), at: e.at, entries: [], calls: {} };
    return {
      turns: [...ui.turns.filter((t) => t.run !== e.run), turn],
      ...(ui.status ? { status: { ...ui.status, busy: { run: e.run, by: e.by } } } : {}),
    };
  }
  const i = ui.turns.findIndex((t) => t.run === e.run);
  if (i < 0) return ui;
  const t = ui.turns[i]!;
  let next: TurnView = t;
  switch (e.kind) {
    case "seen":
      if (t.seen) return ui;
      next = { ...t, seen: true };
      break;
    case "text":
    case "thinking": {
      const last = t.entries[t.entries.length - 1];
      next =
        last && last.type === e.kind
          ? { ...t, entries: [...t.entries.slice(0, -1), { type: e.kind, text: last.text + e.delta }] }
          : { ...t, entries: [...t.entries, { type: e.kind, text: e.delta }] };
      break;
    }
    case "call": {
      const known = e.call in t.calls;
      next = {
        ...t,
        calls: { ...t.calls, [e.call]: { ...t.calls[e.call], call: e.call, tool: e.tool, input: e.input, done: e.done } },
        ...(known ? {} : { entries: [...t.entries, { type: "call", call: e.call }] }),
      };
      break;
    }
    case "result": {
      const c = t.calls[e.call];
      if (!c) return ui;
      next = { ...t, calls: { ...t.calls, [e.call]: { ...c, done: true, result: { ok: e.ok, text: e.text, at: now } } } };
      break;
    }
    case "end": {
      next = { ...t, outcome: e.outcome, ...(e.message ? { message: e.message } : {}), ...(e.usage ? { usage: e.usage } : {}), endedAt: now };
      const turns = ui.turns.map((x, j) => (j === i ? next : x));
      if (ui.status?.busy?.run === e.run) {
        const { busy: _, ...status } = ui.status;
        return { status, turns };
      }
      return { ...ui, turns };
    }
  }
  return { ...ui, turns: ui.turns.map((x, j) => (j === i ? next : x)) };
};

// ---------------------------------------------------------------- what Claude is drawing

const WRITES = new Set(["model_upsert", "model_link", "model_remove"]);
/** A rejected change stays on the map for this long, so people see what was refused. */
export const FAILED_MS = 2200;

export interface Sketch {
  /** The model with what Claude is writing drawn in. */
  readonly model: ModelView;
  /** New elements, groups and edges that exist only in the sketch. */
  readonly drawing: ReadonlySet<string>;
  /** Existing ones a write is changing. */
  readonly touching: ReadonlySet<string>;
  /** Existing ones a write removes. */
  readonly doomed: ReadonlySet<string>;
  /** Ones a write tried and the schema refused. */
  readonly failed: ReadonlySet<string>;
  /** Changes when the layout must: ids, groups and edges, never names or props. */
  readonly sig: string;
  /** The id Claude is writing right now. */
  readonly at?: string;
}

type Item = Record<string, unknown>;
const isItem = (v: unknown): v is Item => !!v && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.length > 0 ? v : undefined);

/**
 * A field of a partial object is whole once something comes after it: Claude writes JSON in order,
 * so `id` is complete when `kind` has started, and the last field of the last item only when the
 * call is done. Ids are only used whole, so a box never appears as "pay", then "paym".
 */
const wholeFields = (item: Item, last: boolean, done: boolean): Set<string> => {
  const keys = Object.keys(item);
  return new Set(done || !last ? keys : keys.slice(0, -1));
};

export const resolveKind = (m: ModelView, k: string | undefined): string | undefined => {
  if (!k) return undefined;
  if (k === "group") return "group";
  if (m.kinds[k]) return k;
  return Object.values(m.kinds).find((x) => x.short === k || x.kind.endsWith(`.${k}`))?.kind;
};
const resolveEdgeKind = (m: ModelView, k: string | undefined): string | undefined => {
  if (!k) return undefined;
  if (m.edgeKinds[k]) return k;
  return Object.values(m.edgeKinds).find((x) => x.short === k || x.kind.endsWith(`.${k}`))?.kind;
};

const propsOf = (p: unknown): PropView[] =>
  isItem(p)
    ? Object.entries(p)
        .filter((e): e is [string, Scalar] => ["string", "number", "boolean"].includes(typeof e[1]))
        .map(([key, value]) => ({ key, value, defaulted: false }))
    : [];

/** The calls that still belong on the map: being written, committed but not reloaded yet, or just refused. */
export const liveCalls = (turn: TurnView | undefined, modelName: string, version: number, now: number): CallView[] =>
  turn
    ? Object.values(turn.calls).filter((c) => {
        if (!WRITES.has(c.tool)) return false;
        const target = str((c.input as Item | undefined)?.model) ?? turn.model;
        if (target !== modelName) return false;
        if (!c.result) return !turn.outcome || turn.outcome === "done";
        if (!c.result.ok) return now - c.result.at < FAILED_MS;
        // "ok v27": keep drawing it until the page holds v27, so it never blinks out and back
        const v = /^ok v(\d+)/.exec(c.result.text);
        return v ? version < Number(v[1]) : false;
      })
    : [];

/**
 * What Claude is writing, drawn into the model: new boxes as sketches, names typing in, arrows
 * once both ends are known, removals marked. Derived from the streamed tool inputs alone; the
 * real elements replace it when the transaction commits and the model reloads.
 */
export const sketchOf = (m: ModelView, calls: readonly CallView[]): Sketch => {
  const elements = new Map(m.elements.map((e) => [e.id, e]));
  const groups = new Map(m.groups.map((g) => [g.id, g]));
  const edges = new Map(m.edges.map((e) => [e.id, e]));
  const drawing = new Set<string>();
  const touching = new Set<string>();
  const doomed = new Set<string>();
  const failed = new Set<string>();
  let at: string | undefined;

  const mark = (c: CallView, id: string, existed: boolean) => {
    if (c.result && !c.result.ok) failed.add(id);
    else if (existed) touching.add(id);
    else drawing.add(id);
    at = id;
  };

  for (const c of calls) {
    const input = isItem(c.input) ? c.input : {};
    if (c.tool === "model_remove") {
      const ids = Array.isArray(input.ids) ? input.ids : [];
      ids.forEach((id, i) => {
        const s = str(id);
        if (s && (c.done || i < ids.length - 1) && (elements.has(s) || edges.has(s) || groups.has(s))) {
          doomed.add(s);
          if (c.result && !c.result.ok) failed.add(s);
          at = s;
        }
      });
      continue;
    }
    const items = (Array.isArray(input.items) ? input.items : []).filter(isItem);
    items.forEach((it, i) => {
      const whole = wholeFields(it, i === items.length - 1, c.done);
      if (c.tool === "model_upsert") {
        const id = whole.has("id") ? str(it.id) : undefined;
        if (!id) return;
        const rawKind = whole.has("kind") ? str(it.kind) : undefined;
        const group = whole.has("group") ? str(it.group) : undefined;
        const name = str(it.name);
        if (rawKind === "group" || (groups.has(id) && !elements.has(id))) {
          const cur = groups.get(id);
          const parent = group ?? cur?.parent;
          const g: GroupView = { id, name: name ?? cur?.name ?? id, ...(parent && parent !== id ? { parent } : {}) };
          groups.set(id, g);
          mark(c, id, !!cur);
          return;
        }
        const cur = elements.get(id);
        const kind = resolveKind(m, rawKind) ?? cur?.kind ?? rawKind ?? "…";
        const props = propsOf(it.props);
        const merged = cur ? [...cur.props.filter((p) => !props.some((q) => q.key === p.key || q.key === p.short)), ...props] : props;
        const el: ElementView = {
          id,
          kind,
          name: name ?? cur?.name ?? id,
          ...((group ?? cur?.group) ? { group: (group ?? cur?.group)! } : {}),
          props: merged,
        };
        elements.set(id, el);
        mark(c, id, !!cur);
      } else if (c.tool === "model_link") {
        const from = whole.has("from") ? str(it.from) : undefined;
        const to = whole.has("to") ? str(it.to) : undefined;
        const kind = whole.has("kind") ? resolveEdgeKind(m, str(it.kind)) : undefined;
        if (!from || !to || !kind) return;
        const id = `${from}>${kind}>${to}`;
        const cur = edges.get(id);
        edges.set(id, { id, kind, from, to, props: cur ? cur.props : propsOf(it.props) });
        mark(c, id, !!cur);
      }
    });
  }

  // a group or an edge can only be drawn where its ends are
  for (const [id, g] of groups) if (g.parent && !groups.has(g.parent)) groups.set(id, { id: g.id, name: g.name });
  for (const [id, e] of elements)
    if (e.group && !groups.has(e.group)) {
      const { group: _, ...rest } = e;
      elements.set(id, rest);
    }
  for (const [id, e] of edges) if (!elements.has(e.from) || !elements.has(e.to)) edges.delete(id);

  const model: ModelView = { ...m, elements: [...elements.values()], groups: [...groups.values()], edges: [...edges.values()] };
  const sig = [
    m.name,
    m.version,
    [...elements.values()].map((e) => `${e.id}@${e.group ?? ""}`).join(","),
    [...groups.values()].map((g) => `${g.id}@${g.parent ?? ""}`).join(","),
    [...edges.keys()].join(","),
  ].join("|");
  return { model, drawing, touching, doomed, failed, sig, ...(at ? { at } : {}) };
};

/** Nothing is being drawn: the sketch is the model itself. */
export const noSketch = (m: ModelView): Sketch => ({
  model: m,
  drawing: new Set(),
  touching: new Set(),
  doomed: new Set(),
  failed: new Set(),
  sig: `${m.name}|${m.version}`,
});
