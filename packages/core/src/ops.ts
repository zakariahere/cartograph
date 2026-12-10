import {
  type Edge,
  type Element,
  type Group,
  type Model,
  type Props,
  type Value,
  groupClosure,
  incident,
  isValidId,
} from "./model.ts";

/**
 * Every change is one of six element-scoped operations.
 * They are small on purpose: each touches one element, edge or group, so two ops on
 * different ids always commute, which is what a server-ordered live sync needs later.
 */
export type Op =
  | { op: "put"; id: string; kind: string; name: string; props: Props; group?: string }
  | { op: "set"; id: string; key: string; value: Value | null }
  | { op: "link"; id: string; kind: string; from: string; to: string; props?: Props }
  | { op: "remove"; id: string }
  | { op: "group"; id: string; name: string; parent?: string }
  | { op: "rename"; id: string; name: string };

export interface Envelope {
  /** Position in the log; the model version after this op. */
  readonly seq: number;
  /** Idempotency key: an op resent by a client applies once. */
  readonly opId: string;
  /** One tool call is one transaction, applied all or nothing. */
  readonly txId: string;
  /** The version the author was looking at. */
  readonly baseVersion: number;
  readonly author: string;
  /** ISO-8601, UTC. */
  readonly at: string;
  readonly op: Op;
}

export class OpError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OpError";
  }
}

const fail = (msg: string): never => {
  throw new OpError(msg);
};

const withMap = <T>(m: ReadonlyMap<string, T>, f: (copy: Map<string, T>) => void): Map<string, T> => {
  const copy = new Map(m);
  f(copy);
  return copy;
};

const assertFreeId = (m: Model, id: string, allow: "element" | "edge" | "group"): void => {
  if (!isValidId(id) && allow !== "edge") fail(`invalid id "${id}": use letters, digits, . _ : -`);
  if (allow !== "element" && m.elements.has(id)) fail(`id "${id}" is already an element`);
  if (allow !== "edge" && m.edges.has(id)) fail(`id "${id}" is already an edge`);
  if (allow !== "group" && m.groups.has(id)) fail(`id "${id}" is already a group`);
};

/**
 * Applies one op structurally (ids, references, no dangling edges).
 * Schema checks belong to the registry, which knows the add-ons; this function does not.
 */
export const applyOp = (m: Model, op: Op): Model => {
  switch (op.op) {
    case "put": {
      assertFreeId(m, op.id, "element");
      if (!op.kind) fail(`element "${op.id}" needs a kind`);
      if (op.group !== undefined && !m.groups.has(op.group)) fail(`unknown group "${op.group}"`);
      const el: Element = {
        id: op.id,
        kind: op.kind,
        name: op.name,
        ...(op.group !== undefined ? { group: op.group } : {}),
        props: { ...op.props },
      };
      return { ...m, elements: withMap(m.elements, (c) => c.set(op.id, el)) };
    }
    case "set": {
      const el = m.elements.get(op.id);
      const ed = m.edges.get(op.id);
      if (!el && !ed) fail(`no element or edge "${op.id}"`);
      const next = (p: Props): Props => {
        const copy: Record<string, Value> = { ...p };
        if (op.value === null) delete copy[op.key];
        else copy[op.key] = op.value;
        return copy;
      };
      if (el) return { ...m, elements: withMap(m.elements, (c) => c.set(op.id, { ...el, props: next(el.props) })) };
      return { ...m, edges: withMap(m.edges, (c) => c.set(op.id, { ...ed!, props: next(ed!.props) })) };
    }
    case "link": {
      assertFreeId(m, op.id, "edge");
      if (!m.elements.has(op.from)) fail(`unknown element "${op.from}"`);
      if (!m.elements.has(op.to)) fail(`unknown element "${op.to}"`);
      const ed: Edge = { id: op.id, kind: op.kind, from: op.from, to: op.to, props: { ...(op.props ?? {}) } };
      return { ...m, edges: withMap(m.edges, (c) => c.set(op.id, ed)) };
    }
    case "remove": {
      if (m.edges.has(op.id)) return { ...m, edges: withMap(m.edges, (c) => c.delete(op.id)) };
      if (m.elements.has(op.id)) {
        const edges = incident(m, op.id);
        if (edges.length > 0) fail(`remove the ${edges.length} edge(s) of "${op.id}" first`);
        return { ...m, elements: withMap(m.elements, (c) => c.delete(op.id)) };
      }
      if (m.groups.has(op.id)) {
        const used =
          [...m.elements.values()].some((e) => e.group === op.id) ||
          [...m.groups.values()].some((g) => g.parent === op.id);
        if (used) fail(`group "${op.id}" is not empty`);
        return { ...m, groups: withMap(m.groups, (c) => c.delete(op.id)) };
      }
      return fail(`nothing to remove at "${op.id}"`);
    }
    case "group": {
      assertFreeId(m, op.id, "group");
      if (op.parent !== undefined) {
        if (!m.groups.has(op.parent)) fail(`unknown parent group "${op.parent}"`);
        if (m.groups.has(op.id) && groupClosure(m, op.id).has(op.parent)) fail(`group cycle via "${op.parent}"`);
      }
      const g: Group = { id: op.id, name: op.name, ...(op.parent !== undefined ? { parent: op.parent } : {}) };
      return { ...m, groups: withMap(m.groups, (c) => c.set(op.id, g)) };
    }
    case "rename": {
      const el = m.elements.get(op.id);
      if (el) return { ...m, elements: withMap(m.elements, (c) => c.set(op.id, { ...el, name: op.name })) };
      const g = m.groups.get(op.id);
      if (g) return { ...m, groups: withMap(m.groups, (c) => c.set(op.id, { ...g, name: op.name })) };
      return fail(`no element or group "${op.id}"`);
    }
  }
};

/** Ops that remove an element together with its edges, edges first, so the log explains itself. */
export const removeCascade = (m: Model, id: string): Op[] => {
  if (!m.elements.has(id)) return [{ op: "remove", id }];
  return [...incident(m, id).map((e): Op => ({ op: "remove", id: e.id })), { op: "remove", id }];
};
