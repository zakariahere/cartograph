import { type Element, type Envelope, type Model, type Props, type Registry, byKey, history, sortedIds } from "@cartograph/core";
import type { ActivityEntry, EdgeKindInfo, KindInfo, ModelView, PropView } from "./protocol.ts";

const propViews = (reg: Registry, kind: string, props: Props, defaulted: readonly string[] = []): PropView[] => {
  const declared = reg.propOrder(kind).filter((k) => k in props);
  const rest = Object.keys(props)
    .filter((k) => !declared.includes(k))
    .sort(byKey);
  return [...declared, ...rest].map((key) => {
    const short = reg.shortKey(kind, key);
    return { key, ...(short !== key ? { short } : {}), value: props[key]!, defaulted: defaulted.includes(key) };
  });
};

const addonOf = (kind: string) => kind.slice(0, kind.indexOf("."));

/**
 * The model as the browser draws it: effective props (schema defaults marked), findings,
 * and what the enabled add-ons say about each kind. Domain-free: every word comes from the registry.
 */
export const toModelView = (reg: Registry, m: Model): ModelView => {
  const kinds: Record<string, KindInfo> = {};
  for (const kind of reg.kinds) {
    const style = reg.kindStyle(kind);
    kinds[kind] = {
      kind,
      short: reg.shortKind(kind),
      label: style.label ?? reg.shortKind(kind),
      doc: reg.elementType(kind)?.doc ?? "",
      addon: addonOf(kind),
      shape: style.shape ?? "rectangle",
      ...(style.fill ? { fill: style.fill } : {}),
      ...(style.stroke ? { stroke: style.stroke } : {}),
    };
  }
  const edgeKinds: Record<string, EdgeKindInfo> = {};
  for (const kind of reg.edgeKinds) {
    const style = reg.edgeStyle(kind);
    edgeKinds[kind] = {
      kind,
      short: reg.shortKind(kind),
      label: style.label ?? reg.shortKind(kind),
      doc: reg.edgeType(kind)?.doc ?? "",
      addon: addonOf(kind),
      reverse: style.reverse ?? false,
      dashed: style.dashed ?? false,
      from: reg.edgeType(kind)?.from ?? [],
      to: reg.edgeType(kind)?.to ?? [],
    };
  }
  const element = (el: Element) => ({
    id: el.id,
    kind: el.kind,
    name: el.name,
    ...(el.group !== undefined ? { group: el.group } : {}),
    props: propViews(reg, el.kind, reg.resolve(el), reg.defaulted(el)),
  });
  const findings = reg.validate(m);
  return {
    name: m.name,
    version: m.version,
    groups: sortedIds(m.groups).map((id) => {
      const g = m.groups.get(id)!;
      return { id, name: g.name, ...(g.parent !== undefined ? { parent: g.parent } : {}) };
    }),
    elements: sortedIds(m.elements).map((id) => element(m.elements.get(id)!)),
    edges: sortedIds(m.edges).map((id) => {
      const e = m.edges.get(id)!;
      return { id, kind: e.kind, from: e.from, to: e.to, props: propViews(reg, e.kind, e.props) };
    }),
    findings: findings.map((f) => ({
      severity: f.severity,
      rule: f.rule,
      subjects: f.subjects,
      message: f.message,
      ...(f.fix ? { fix: f.fix } : {}),
    })),
    overlays: reg.overlays(m, findings),
    kinds,
    edgeKinds,
    addons: reg.addons.map((a) => ({ id: a.id, doc: a.doc })),
    palette: reg.palette.map((p) => ({
      addon: p.addon,
      items: p.entries.map((e) => ({
        kind: e.kind,
        label: e.label ?? kinds[e.kind]?.label ?? reg.shortKind(e.kind),
        hint: e.hint ?? reg.elementType(e.kind)?.doc ?? "",
        props: { ...(e.props ?? {}) },
      })),
    })),
  };
};

/** The last `limit` transactions, newest first. */
export const activity = (reg: Registry, name: string, log: readonly Envelope[], limit = 30, since?: number): ActivityEntry[] => {
  const all = history(reg, name, log, since ?? 0);
  return all
    .slice(-limit)
    .reverse()
    .map((t) => ({ version: t.version, from: t.from, author: t.author, at: t.at, lines: t.lines, touched: t.touched }));
};
