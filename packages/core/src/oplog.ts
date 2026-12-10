import { type Model, type Props, byKey, emptyModel, propsEqual, sortedIds } from "./model.ts";
import { type Envelope, type Op, applyOp } from "./ops.ts";

/** Rebuilds a model from its log. The snapshot on disk must always equal this. */
export const replay = (name: string, log: readonly Envelope[], upTo = Number.POSITIVE_INFINITY): Model => {
  let m = emptyModel(name);
  for (const e of log) {
    if (e.seq > upTo) break;
    m = { ...applyOp(m, e.op), version: e.seq };
  }
  return m;
};

const groupDepth = (m: Model, id: string): number => {
  let d = 0;
  let g = m.groups.get(id);
  while (g?.parent !== undefined && d < 64) {
    d++;
    g = m.groups.get(g.parent);
  }
  return d;
};

/**
 * The ops that turn `a` into `b`, in an order that always applies cleanly.
 * Used when the snapshot changed outside Cartograph (a git pull, a hand edit):
 * the difference enters the log as ordinary ops, so replay(log) == snapshot still holds.
 */
export const diffModels = (a: Model, b: Model): Op[] => {
  const ops: Op[] = [];

  // 1. edges that disappear or change their endpoints
  for (const id of sortedIds(a.edges)) {
    const ea = a.edges.get(id)!;
    const eb = b.edges.get(id);
    if (!eb || eb.from !== ea.from || eb.to !== ea.to || eb.kind !== ea.kind) ops.push({ op: "remove", id });
  }

  // 2. groups that are new or changed, parents first
  const groups = sortedIds(b.groups).sort((x, y) => groupDepth(b, x) - groupDepth(b, y));
  for (const id of groups) {
    const gb = b.groups.get(id)!;
    const ga = a.groups.get(id);
    if (!ga || ga.parent !== gb.parent) {
      ops.push({ op: "group", id, name: gb.name, ...(gb.parent !== undefined ? { parent: gb.parent } : {}) });
    } else if (ga.name !== gb.name) ops.push({ op: "rename", id, name: gb.name });
  }

  // 3. elements that are new or changed
  for (const id of sortedIds(b.elements)) {
    const xb = b.elements.get(id)!;
    const xa = a.elements.get(id);
    if (!xa || xa.kind !== xb.kind || xa.group !== xb.group) {
      ops.push({
        op: "put",
        id,
        kind: xb.kind,
        name: xb.name,
        props: xb.props,
        ...(xb.group !== undefined ? { group: xb.group } : {}),
      });
      continue;
    }
    if (xa.name !== xb.name) ops.push({ op: "rename", id, name: xb.name });
    ops.push(...propOps(id, xa.props, xb.props));
  }

  // 4. elements that disappear (their edges went in step 1)
  for (const id of sortedIds(a.elements)) if (!b.elements.has(id)) ops.push({ op: "remove", id });

  // 5. groups that disappear, deepest first
  const gone = sortedIds(a.groups)
    .filter((id) => !b.groups.has(id))
    .sort((x, y) => groupDepth(a, y) - groupDepth(a, x));
  for (const id of gone) ops.push({ op: "remove", id });

  // 6. edges that are new or have new props
  for (const id of sortedIds(b.edges)) {
    const eb = b.edges.get(id)!;
    const ea = a.edges.get(id);
    const same = ea && ea.from === eb.from && ea.to === eb.to && ea.kind === eb.kind;
    if (!same) ops.push({ op: "link", id, kind: eb.kind, from: eb.from, to: eb.to, props: eb.props });
    else if (!propsEqual(ea.props, eb.props)) ops.push(...propOps(id, ea.props, eb.props));
  }
  return ops;
};

const propOps = (id: string, pa: Props, pb: Props): Op[] => {
  const keys = [...new Set([...Object.keys(pa), ...Object.keys(pb)])].sort(byKey);
  const out: Op[] = [];
  for (const k of keys) {
    const va = pa[k];
    const vb = pb[k];
    if (va === vb) continue;
    out.push({ op: "set", id, key: k, value: vb === undefined ? null : vb });
  }
  return out;
};
