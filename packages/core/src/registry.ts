import { z } from "zod";
import type { AddOn, EdgeStyle, EdgeType, ElementType, Finding, KindStyle, Rule, RuleCtx, ToolSpec } from "./addon.ts";
import type { Element, Model, Props, Value } from "./model.ts";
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
      for (const t of a.tools ?? [])
        if (!t.name.startsWith(`${a.id}_`)) throw new Error(`add-on "${a.id}": tool "${t.name}" must start with "${a.id}_"`);
    }
    // Drop the namespace in output when the bare name is unambiguous.
    const all = [...this.elementTypes.keys(), ...this.edgeTypes.keys()];
    const bare = (k: string) => k.slice(k.indexOf(".") + 1);
    for (const k of all) {
      const clash = all.filter((o) => bare(o) === bare(k)).length > 1;
      this.shortKinds.set(k, clash ? k : bare(k));
    }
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

  /** Props with schema defaults applied; raw props if they do not validate. */
  resolve(el: Element): Props {
    const t = this.elementTypes.get(el.kind);
    if (!t) return el.props;
    const r = t.props.safeParse(el.props);
    return r.success ? (r.data as Props) : el.props;
  }

  /** Which props of the element are filled in from defaults. */
  defaulted(el: Element): string[] {
    const resolved = this.resolve(el);
    return Object.keys(resolved).filter((k) => !(k in el.props));
  }

  get ruleCtx(): RuleCtx {
    return { props: (el) => this.resolve(el) };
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
        return this.checkProps(op.id, t.props, op.props);
      }
      case "set": {
        const el = m.elements.get(op.id);
        const ed = m.edges.get(op.id);
        const schema = el ? this.elementTypes.get(el.kind)?.props : ed ? this.edgeTypes.get(ed.kind)?.props : undefined;
        const base = el?.props ?? ed?.props;
        if (!base) return [];
        if (!schema) return [`${op.id}: kind is not enabled in this workspace`];
        const next: Record<string, Value> = { ...base };
        if (op.value === null) delete next[op.key];
        else next[op.key] = op.value;
        return this.checkProps(op.id, schema, next);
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
        if (t.props) errs.push(...this.checkProps(op.id, t.props, op.props ?? {}));
        else if (op.props && Object.keys(op.props).length > 0) errs.push(`${op.id}: ${op.kind} takes no props`);
        return errs;
      }
      default:
        return [];
    }
  }

  private checkProps(id: string, schema: z.ZodObject, props: Props): string[] {
    const r = schema.strict().safeParse(props);
    return r.success ? [] : formatIssues(id, r.error);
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
