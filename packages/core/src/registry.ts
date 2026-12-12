import { z } from "zod";
import {
  type AddOn,
  type EdgeStyle,
  type EdgeType,
  type ElementType,
  type Facet,
  type Finding,
  type KindStyle,
  type Overlay,
  type PaletteEntry,
  type Rule,
  type RuleCtx,
  type ToolSpec,
  FACET_SEP,
  splitFacetKey,
} from "./addon.ts";
import type { Edge, Element, Model, Props, Value } from "./model.ts";
import type { Op } from "./ops.ts";

const SEVERITY_ORDER = { error: 0, warn: 1, info: 2 } as const;

const formatIssues = (where: string, err: z.ZodError): string[] =>
  err.issues.map((i) => {
    if (i.code === "unrecognized_keys") return `${where}: unknown prop(s) ${i.keys.join(", ")}`;
    const path = i.path.length > 0 ? i.path.join(".") : "props";
    return `${where}.${path}: ${i.message}`;
  });

/**
 * Everything the enabled add-ons declare, merged. Built once per workspace.
 * Only enabled add-ons are here, so disabled ones cannot be written to or expose tools.
 */
export class Registry {
  readonly addons: readonly AddOn[];
  private readonly elementTypes = new Map<string, ElementType>();
  private readonly edgeTypes = new Map<string, EdgeType>();
  private readonly shortKinds = new Map<string, string>();
  private readonly facets = new Map<string, Facet>();
  private readonly palettes: { readonly addon: string; readonly entries: readonly PaletteEntry[] }[] = [];

  constructor(addons: readonly AddOn[]) {
    this.addons = addons;
    for (const a of addons) {
      const prefix = `${a.id}.`;
      for (const t of a.elementTypes) {
        if (!t.kind.startsWith(prefix)) throw new Error(`add-on "${a.id}": kind "${t.kind}" must start with "${prefix}"`);
        if (this.elementTypes.has(t.kind)) throw new Error(`kind "${t.kind}" declared twice`);
        this.elementTypes.set(t.kind, t);
      }
      for (const t of a.edgeTypes) {
        if (!t.kind.startsWith(prefix)) throw new Error(`add-on "${a.id}": edge kind "${t.kind}" must start with "${prefix}"`);
        if (this.edgeTypes.has(t.kind)) throw new Error(`edge kind "${t.kind}" declared twice`);
        this.edgeTypes.set(t.kind, t);
      }
      for (const t of [...a.elementTypes, ...a.edgeTypes])
        for (const k of Object.keys(t.props?.shape ?? {}))
          if (k.includes(FACET_SEP)) throw new Error(`kind "${t.kind}": prop "${k}" must not contain "${FACET_SEP}", which marks facet props`);
      if (a.facet) this.facets.set(a.id, a.facet);
      for (const t of a.tools ?? [])
        if (!t.name.startsWith(`${a.id}_`)) throw new Error(`add-on "${a.id}": tool "${t.name}" must start with "${a.id}_"`);
    }
    for (const a of addons) this.palettes.push({ addon: a.id, entries: this.paletteOf(a) });
    // Drop the namespace in output when the bare name is unambiguous.
    const all = [...this.elementTypes.keys(), ...this.edgeTypes.keys()];
    const bare = (k: string) => k.slice(k.indexOf(".") + 1);
    for (const k of all) {
      const clash = all.filter((o) => bare(o) === bare(k)).length > 1;
      this.shortKinds.set(k, clash ? k : bare(k));
    }
  }

  /**
   * An add-on's palette in the order it declares its kinds: its own entries for a kind (several make
   * variants, e.g. a ReAct agent and a router), else one bare entry when the schema needs nothing.
   */
  private paletteOf(a: AddOn): PaletteEntry[] {
    for (const p of a.palette ?? []) {
      const t = this.elementTypes.get(p.kind);
      if (!t || !a.elementTypes.includes(t)) throw new Error(`add-on "${a.id}": palette kind "${p.kind}" is not one of its element kinds`);
      const errs = this.checkProps(p.kind, t.props, p.props ?? {});
      if (errs.length > 0) throw new Error(`add-on "${a.id}": palette entry ${p.label ?? p.kind} is refused by its own schema: ${errs.join("; ")}`);
    }
    return a.elementTypes.flatMap((t) => {
      const listed = (a.palette ?? []).filter((p) => p.kind === t.kind);
      if (listed.length > 0) return listed;
      return t.props.strict().safeParse({}).success ? [{ kind: t.kind }] : [];
    });
  }

  /** What a person can add by hand, per enabled add-on. Add-ons with nothing to add are left out. */
  get palette(): readonly { readonly addon: string; readonly entries: readonly PaletteEntry[] }[] {
    return this.palettes.filter((p) => p.entries.length > 0);
  }

  elementType(kind: string): ElementType | undefined {
    return this.elementTypes.get(kind);
  }

  edgeType(kind: string): EdgeType | undefined {
    return this.edgeTypes.get(kind);
  }

  get kinds(): string[] {
    return [...this.elementTypes.keys()];
  }

  get edgeKinds(): string[] {
    return [...this.edgeTypes.keys()];
  }

  /** "acme.widget" -> "widget" when unambiguous. */
  shortKind(kind: string): string {
    return this.shortKinds.get(kind) ?? kind;
  }

  /** Accepts a short or a full kind and returns the full one. */
  resolveKind(kind: string): string {
    if (this.elementTypes.has(kind) || this.edgeTypes.has(kind)) return kind;
    for (const [full, short] of this.shortKinds) if (short === kind) return full;
    return kind;
  }

  shortKey(kind: string, key: string): string {
    return this.elementTypes.get(kind)?.short?.[key] ?? key;
  }

  /** Declared prop order of a kind, for stable, readable output. */
  propOrder(kind: string): string[] {
    const t = this.elementTypes.get(kind) ?? this.edgeTypes.get(kind);
    return t?.props ? Object.keys(t.props.shape) : [];
  }

  /** Props with schema defaults applied, facet props kept as stored; raw props if they do not validate. */
  resolve(el: Element): Props {
    const t = this.elementTypes.get(el.kind);
    if (!t) return el.props;
    const { own, facets } = splitProps(el.props);
    const r = t.props.safeParse(own);
    return r.success ? { ...(r.data as Props), ...facets } : el.props;
  }

  /** The facet an add-on declares, if it is enabled. */
  facet(addon: string): Facet | undefined {
    return this.facets.get(addon);
  }

  /** One add-on's facet props on an element or edge, keys without the namespace. */
  facetProps(target: Element | Edge, addon: string): Props {
    const out: Record<string, Value> = {};
    for (const [k, v] of Object.entries(target.props)) {
      const f = splitFacetKey(k);
      if (f?.addon === addon) out[f.key] = v;
    }
    return out;
  }

  /** Which props of the element are filled in from defaults. */
  defaulted(el: Element): string[] {
    const resolved = this.resolve(el);
    return Object.keys(resolved).filter((k) => !(k in el.props));
  }

  get ruleCtx(): RuleCtx {
    return { props: (el) => this.resolve(el), facet: (t, addon) => this.facetProps(t, addon) };
  }

  get rules(): Rule[] {
    return this.addons.flatMap((a) => a.rules);
  }

  get tools(): ToolSpec[] {
    return this.addons.flatMap((a) => a.tools ?? []);
  }

  kindStyle(kind: string): KindStyle {
    for (const a of this.addons) {
      const s = a.render?.kinds?.[kind];
      if (s) return s;
    }
    return {};
  }

  edgeStyle(kind: string): EdgeStyle {
    for (const a of this.addons) {
      const s = a.render?.edges?.[kind];
      if (s) return s;
    }
    return {};
  }

  /** Schema checks for one op against the current model. Empty list = valid. */
  validateOp(m: Model, op: Op): string[] {
    switch (op.op) {
      case "put": {
        const t = this.elementTypes.get(op.kind);
        if (!t) return [`${op.id}: unknown kind "${op.kind}". Known: ${this.kinds.map((k) => this.shortKind(k)).join(", ")}`];
        return this.checkAll(op.id, op.kind, t.props, op.props, m.elements.get(op.id)?.props);
      }
      case "set": {
        const el = m.elements.get(op.id);
        const ed = m.edges.get(op.id);
        const target = el ?? ed;
        if (!target) return [];
        const known = el ? this.elementTypes.get(target.kind) : this.edgeTypes.get(target.kind);
        if (!known) return [`${op.id}: kind is not enabled in this workspace`];
        const next: Record<string, Value> = { ...target.props };
        if (op.value === null) delete next[op.key];
        else next[op.key] = op.value;
        return this.checkAll(op.id, target.kind, known.props, next, target.props);
      }
      case "link": {
        const t = this.edgeTypes.get(op.kind);
        if (!t) return [`unknown edge kind "${op.kind}". Known: ${this.edgeKinds.map((k) => this.shortKind(k)).join(", ")}`];
        const from = m.elements.get(op.from);
        const to = m.elements.get(op.to);
        const errs: string[] = [];
        if (from && !t.from.includes(from.kind))
          errs.push(`${op.kind} cannot start at ${this.shortKind(from.kind)} "${op.from}"; allowed: ${t.from.map((k) => this.shortKind(k)).join(", ")}`);
        if (to && !t.to.includes(to.kind))
          errs.push(`${op.kind} cannot end at ${this.shortKind(to.kind)} "${op.to}"; allowed: ${t.to.map((k) => this.shortKind(k)).join(", ")}`);
        errs.push(...this.checkAll(op.id, op.kind, t.props, op.props ?? {}, m.edges.get(op.id)?.props));
        return errs;
      }
      default:
        return [];
    }
  }

  /**
   * A kind's own props against its schema, each facet's props against that facet.
   * Facet props of an add-on that is not enabled ride along untouched, so turning a lens off
   * never locks the elements it annotated; only changing them is refused.
   */
  private checkAll(id: string, kind: string, schema: z.ZodObject | undefined, props: Props, before: Props = {}): string[] {
    const { own, facets } = splitProps(props);
    const errs: string[] = [];
    if (schema) errs.push(...this.checkProps(id, schema, own));
    // say what to drop, and that facets stay: a model reading "no props" literally stops putting the facets back
    else if (Object.keys(own).length > 0)
      errs.push(`${id}: ${kind} takes no props of its own; drop ${Object.keys(own).join(", ")} (namespaced facet props such as reliability:… are still allowed)`);
    const byAddon = new Map<string, Record<string, Value>>();
    for (const [k, v] of Object.entries(facets)) {
      const f = splitFacetKey(k)!;
      byAddon.set(f.addon, { ...(byAddon.get(f.addon) ?? {}), [f.key]: v });
    }
    for (const [addon, p] of byAddon) {
      const facet = this.facets.get(addon);
      if (!facet) {
        const changed = Object.entries(p).some(([k, v]) => before[`${addon}${FACET_SEP}${k}`] !== v);
        if (changed) errs.push(`${id}: no enabled add-on "${addon}" declares "${addon}${FACET_SEP}" props`);
        continue;
      }
      if (!facet.on.includes(kind)) {
        errs.push(`${id}: ${addon}${FACET_SEP} props do not apply to ${this.shortKind(kind)}`);
        continue;
      }
      errs.push(...this.checkProps(id, facet.props, p).map((e) => e.replace(`${id}.`, `${id}.${addon}${FACET_SEP}`).replace("unknown prop(s) ", `unknown ${addon}${FACET_SEP} prop(s) `)));
    }
    return errs;
  }

  private checkProps(id: string, schema: z.ZodObject, props: Props): string[] {
    const r = schema.strict().safeParse(props);
    return r.success ? [] : formatIssues(id, r.error);
  }

  /** What each enabled add-on draws over the model, given the findings of all of them. */
  overlays(m: Model, findings: readonly Finding[] = this.validate(m)): (Overlay & { addon: string })[] {
    const ctx = this.ruleCtx;
    return this.addons.flatMap((a) => (a.overlay ? [{ addon: a.id, ...a.overlay(m, ctx, findings) }] : []));
  }

  /** Runs every enabled rule; findings sorted by severity, rule, subject. */
  validate(m: Model): Finding[] {
    const ctx = this.ruleCtx;
    const out = this.rules.flatMap((r) => r.check(m, ctx));
    return [...out].sort(
      (a, b) =>
        SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] ||
        (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0) ||
        ((a.subjects[0] ?? "") < (b.subjects[0] ?? "") ? -1 : (a.subjects[0] ?? "") > (b.subjects[0] ?? "") ? 1 : 0),
    );
  }
}

/** Splits stored props into the kind's own and the facet ones ("addon:key"). */
export const splitProps = (p: Props): { own: Props; facets: Props } => {
  const own: Record<string, Value> = {};
  const facets: Record<string, Value> = {};
  for (const [k, v] of Object.entries(p)) (splitFacetKey(k) ? facets : own)[k] = v;
  return { own, facets };
};
