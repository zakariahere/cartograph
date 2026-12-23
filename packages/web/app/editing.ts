import type { EdgeView, ElementView, ModelView, PageOp, PaletteItem, Scalar } from "../src/protocol.ts";

/**
 * Hand editing, as data: what a person's gesture means in ops. Nothing here draws or fetches, so all of
 * it is tested without a browser. The ops are the ones Claude's tools write; the server checks them the
 * same way, so this file only has to be helpful, never trusted.
 */

type Props = Readonly<Record<string, Scalar>>;

/** "Order Service" -> "order-service". Ids stay in Git diffs forever, so they come from the name, not a counter. */
export const slug = (name: string, fallback = "element"): string =>
  name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "") || fallback;

const taken = (m: ModelView): Set<string> => new Set([...m.elements.map((e) => e.id), ...m.edges.map((e) => e.id), ...m.groups.map((g) => g.id)]);

/** An id from the name that nothing in the model uses yet: "orders", then "orders-2". */
export const freeId = (m: ModelView, name: string): string => {
  const used = taken(m);
  const base = slug(name);
  if (!used.has(base)) return base;
  for (let n = 2; ; n++) if (!used.has(`${base}-${n}`)) return `${base}-${n}`;
};

/** Edge ids are derived, exactly as the model_link tool derives them. */
export const edgeIdOf = (from: string, kind: string, to: string): string => `${from}>${kind}>${to}`;

/** What is stored, without the schema defaults the view fills in. */
export const storedProps = (x: ElementView | EdgeView): Record<string, Scalar> =>
  Object.fromEntries(x.props.filter((p) => !p.defaulted).map((p) => [p.key, p.value]));

export const addElement = (m: ModelView, item: PaletteItem, name: string, group?: string): { id: string; ops: PageOp[] } => {
  const id = freeId(m, name);
  return { id, ops: [{ op: "put", id, kind: item.kind, name: name.trim(), props: { ...item.props }, ...(group ? { group } : {}) }] };
};

export const addGroup = (m: ModelView, name: string, parent?: string): { id: string; ops: PageOp[] } => {
  const id = freeId(m, name);
  return { id, ops: [{ op: "group", id, name: name.trim(), ...(parent ? { parent } : {}) }] };
};

/** A connection a person can draw, in the model's own direction (from, to) and in words. */
export interface Candidate {
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  /** "Checkout produces Orders" */
  readonly sentence: string;
  readonly doc: string;
}

/**
 * The edge kinds that may join a and b when a person drags from a to b. The drag follows the data,
 * as the arrows on the map do: for a kind drawn reversed (a group consumes a topic, the data flows
 * topic to group) dragging topic -> group means from=group, to=topic. When nothing fits that way,
 * the other way round is offered: people drag "uses" as often as they drag "flows to".
 */
export const candidates = (m: ModelView, a: string, b: string): { list: Candidate[]; flipped: boolean } => {
  const direct = fits(m, a, b);
  if (direct.length > 0 || a === b) return { list: direct, flipped: false };
  const back = fits(m, b, a);
  return { list: back, flipped: back.length > 0 };
};

const fits = (m: ModelView, a: string, b: string): Candidate[] => {
  const ea = m.elements.find((e) => e.id === a);
  const eb = m.elements.find((e) => e.id === b);
  if (!ea || !eb) return [];
  const existing = new Set(m.edges.map((e) => e.id));
  const out: Candidate[] = [];
  for (const k of Object.values(m.edgeKinds)) {
    const [from, to] = k.reverse ? [eb, ea] : [ea, eb];
    if (!k.from.includes(from.kind) || !k.to.includes(to.kind)) continue;
    if (existing.has(edgeIdOf(from.id, k.kind, to.id))) continue;
    out.push({ kind: k.kind, from: from.id, to: to.id, sentence: `${from.name} ${k.label} ${to.name}`, doc: k.doc });
  }
  return out;
};

/**
 * Why a box has nothing to connect to: the kinds the add-ons let it join, none of which is in the model.
 * "producer" -> ["topic"]. Empty when it has partners on the map, or when no edge kind takes it at all.
 */
export const missingPartners = (m: ModelView, id: string): string[] => {
  const el = m.elements.find((e) => e.id === id);
  if (!el) return [];
  const kinds = new Set<string>();
  for (const k of Object.values(m.edgeKinds)) {
    if (k.from.includes(el.kind)) k.to.forEach((t) => kinds.add(t));
    if (k.to.includes(el.kind)) k.from.forEach((f) => kinds.add(f));
  }
  if (m.elements.some((e) => e.id !== id && kinds.has(e.kind))) return [];
  return [...kinds].map((k) => m.kinds[k]?.label ?? k).sort();
};

/** "a topic", "a topic or a consumer group", "an MCP server or an LLM" */
export const anyOf = (labels: readonly string[]): string => {
  const a = (l: string) => (/^[aeiou]|^(LLM|MCP|A2A)/i.test(l) && !/^u[^n]/i.test(l) ? `an ${l}` : `a ${l}`);
  return labels.length <= 1 ? labels.map(a).join("") : `${labels.slice(0, -1).map(a).join(", ")} or ${a(labels.at(-1)!)}`;
};

export const linkOps = (c: Candidate): PageOp[] => [{ op: "link", id: edgeIdOf(c.from, c.kind, c.to), kind: c.kind, from: c.from, to: c.to }];

/** Removing an element takes its edges with it, edges first, as model_remove does. */
export const removeOps = (m: ModelView, id: string): PageOp[] => {
  if (m.elements.some((e) => e.id === id))
    return [
      ...m.edges
        .filter((e) => e.from === id || e.to === id)
        .map((e) => e.id)
        .sort()
        .map((e): PageOp => ({ op: "remove", id: e })),
      { op: "remove", id },
    ];
  return [{ op: "remove", id }];
};

/** Why a group cannot go yet, or nothing when it can. The core refuses a non-empty group anyway. */
export const groupBusy = (m: ModelView, id: string): string | undefined => {
  const els = m.elements.filter((e) => e.group === id).length;
  const subs = m.groups.filter((g) => g.parent === id).length;
  if (!els && !subs) return undefined;
  const what = [els ? `${els} element${els === 1 ? "" : "s"}` : "", subs ? `${subs} group${subs === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ");
  return `it still holds ${what}: move or delete them first`;
};

/** Moving is a put of the same element, kind and props unchanged, into another group (or none). */
export const moveOps = (m: ModelView, id: string, group: string | undefined): PageOp[] => {
  const el = m.elements.find((e) => e.id === id);
  if (!el || (el.group ?? undefined) === group) return [];
  return [{ op: "put", id, kind: el.kind, name: el.name, props: storedProps(el), ...(group ? { group } : {}) }];
};

// ---------------------------------------------------------------- undo

interface El {
  kind: string;
  name: string;
  group?: string;
  props: Record<string, Scalar>;
}
interface Ed {
  kind: string;
  from: string;
  to: string;
  props: Record<string, Scalar>;
}
interface Gr {
  name: string;
  parent?: string;
}

/**
 * The ops that take a batch back, computed against the model the person was looking at. Each op is
 * replayed on a small copy so a batch that touches the same thing twice still inverts correctly, and
 * the inverses run in reverse order: an element comes back before the edges that need it.
 */
export const inverse = (m: ModelView, ops: readonly PageOp[]): PageOp[] => {
  const els = new Map<string, El>(m.elements.map((e) => [e.id, { kind: e.kind, name: e.name, ...(e.group ? { group: e.group } : {}), props: storedProps(e) }]));
  const eds = new Map<string, Ed>(m.edges.map((e) => [e.id, { kind: e.kind, from: e.from, to: e.to, props: storedProps(e) }]));
  const grs = new Map<string, Gr>(m.groups.map((g) => [g.id, { name: g.name, ...(g.parent ? { parent: g.parent } : {}) }]));
  const back: PageOp[] = [];
  const putOf = (id: string, e: El): PageOp => ({ op: "put", id, kind: e.kind, name: e.name, props: { ...e.props }, ...(e.group ? { group: e.group } : {}) });
  const groupOf = (id: string, g: Gr): PageOp => ({ op: "group", id, name: g.name, ...(g.parent ? { parent: g.parent } : {}) });
  for (const op of ops) {
    switch (op.op) {
      case "put": {
        const old = els.get(op.id);
        back.push(old ? putOf(op.id, old) : { op: "remove", id: op.id });
        els.set(op.id, { kind: op.kind, name: op.name, ...(op.group ? { group: op.group } : {}), props: { ...op.props } });
        break;
      }
      case "set": {
        const target = els.get(op.id) ?? eds.get(op.id);
        if (!target) break;
        const old = target.props[op.key];
        back.push({ op: "set", id: op.id, key: op.key, value: old ?? null });
        if (op.value === null) delete target.props[op.key];
        else target.props[op.key] = op.value;
        break;
      }
      case "rename": {
        const target = els.get(op.id) ?? grs.get(op.id);
        if (!target) break;
        back.push({ op: "rename", id: op.id, name: target.name });
        target.name = op.name;
        break;
      }
      case "link":
        back.push({ op: "remove", id: op.id });
        eds.set(op.id, { kind: op.kind, from: op.from, to: op.to, props: { ...(op.props ?? {}) } });
        break;
      case "remove": {
        const ed = eds.get(op.id);
        const el = els.get(op.id);
        const gr = grs.get(op.id);
        if (ed) {
          back.push({ op: "link", id: op.id, kind: ed.kind, from: ed.from, to: ed.to, ...(Object.keys(ed.props).length ? { props: { ...ed.props } } : {}) });
          eds.delete(op.id);
        } else if (el) {
          back.push(putOf(op.id, el));
          els.delete(op.id);
        } else if (gr) {
          back.push(groupOf(op.id, gr));
          grs.delete(op.id);
        }
        break;
      }
      case "group": {
        const old = grs.get(op.id);
        back.push(old ? groupOf(op.id, old) : { op: "remove", id: op.id });
        grs.set(op.id, { name: op.name, ...(op.parent ? { parent: op.parent } : {}) });
        break;
      }
    }
  }
  return back.reverse();
};

/** One step of a person's own history: what they did, and how to take it back. */
export interface Step {
  readonly model: string;
  /** "Add Orders", "Delete Checkout": shown on the undo button. */
  readonly label: string;
  readonly forward: readonly PageOp[];
  readonly backward: readonly PageOp[];
}

/**
 * Undo and redo of this tab's own edits. Never Claude's or a colleague's: their work is theirs, and
 * undoing it from here would be a silent revert in a shared room. A new edit clears the redo side.
 */
export class History {
  private done: Step[] = [];
  private undone: Step[] = [];
  constructor(private readonly limit = 100) {}

  record(step: Step): void {
    this.done.push(step);
    if (this.done.length > this.limit) this.done.shift();
    this.undone = [];
  }

  /** The step to undo in a model, if any; call `undid` once it went in. */
  peekUndo(model: string): Step | undefined {
    const s = this.done.at(-1);
    return s?.model === model ? s : undefined;
  }

  peekRedo(model: string): Step | undefined {
    const s = this.undone.at(-1);
    return s?.model === model ? s : undefined;
  }

  undid(): void {
    const s = this.done.pop();
    if (s) this.undone.push(s);
  }

  redid(): void {
    const s = this.undone.pop();
    if (s) this.done.push(s);
  }

  /** A step that can no longer apply (someone removed what it needs) is dropped, not retried forever. */
  dropUndo(): void {
    this.done.pop();
  }

  dropRedo(): void {
    this.undone.pop();
  }

  /** Switching models starts a fresh history: an undo must never reach into a model off screen. */
  clear(): void {
    this.done = [];
    this.undone = [];
  }
}
