import type { Finding } from "./addon.ts";
import {
  type Edge,
  type Element,
  type Model,
  type Props,
  type Value,
  byKey,
  groupClosure,
  incident,
  sortedIds,
} from "./model.ts";
import { replay } from "./oplog.ts";
import { type Envelope, type Op, applyOp } from "./ops.ts";
import type { Registry } from "./registry.ts";

/**
 * Compact line format, the only shape tools answer in:
 *   <id> <kind> ["name"] [@group] key=value ...
 * kind loses its namespace when unambiguous, the name is left out when it equals the id,
 * long prop keys use the add-on's short keys, strings are quoted only when they must be.
 */

export const fmtValue = (v: Value): string =>
  typeof v === "string" ? (/^[^\s"=,<>{}]+$/.test(v) ? v : JSON.stringify(v)) : String(v);

const fmtName = (id: string, name: string): string => (name === id ? "" : ` ${JSON.stringify(name)}`);

const orderedKeys = (reg: Registry, kind: string, props: Props): string[] => {
  const declared = reg.propOrder(kind).filter((k) => k in props);
  const rest = Object.keys(props)
    .filter((k) => !declared.includes(k))
    .sort(byKey);
  return [...declared, ...rest];
};

export const fmtProps = (reg: Registry, kind: string, props: Props, defaulted: readonly string[] = []): string =>
  orderedKeys(reg, kind, props)
    .map((k) => ` ${defaulted.includes(k) ? "~" : ""}${reg.shortKey(kind, k)}=${fmtValue(props[k]!)}`)
    .join("");

export interface LineOpts {
  props?: "none" | "stored" | "effective";
  group?: boolean;
}

export const elementLine = (reg: Registry, el: Element, opts: LineOpts = {}): string => {
  const mode = opts.props ?? "stored";
  let s = `${el.id} ${reg.shortKind(el.kind)}${fmtName(el.id, el.name)}`;
  if (opts.group && el.group) s += ` @${el.group}`;
  if (mode === "stored") s += fmtProps(reg, el.kind, el.props);
  if (mode === "effective") s += fmtProps(reg, el.kind, reg.resolve(el), reg.defaulted(el));
  return s;
};

const edgeProps = (reg: Registry, e: Edge): string => {
  const p = fmtProps(reg, e.kind, e.props).trim();
  return p ? ` {${p}}` : "";
};

export const edgeLine = (reg: Registry, e: Edge): string => `${e.from} >${reg.shortKind(e.kind)}> ${e.to}${edgeProps(reg, e)}`;

// ---------------------------------------------------------------- outline

export const inScope = (reg: Registry, m: Model, scope: string | undefined): ((el: Element) => boolean) => {
  if (!scope) return () => true;
  if (m.groups.has(scope)) {
    const ids = groupClosure(m, scope);
    return (el) => el.group !== undefined && ids.has(el.group);
  }
  const kind = reg.resolveKind(scope);
  if (reg.elementType(kind)) return (el) => el.kind === kind;
  const prefix = scope.endsWith(".") ? scope : `${scope}.`;
  return (el) => el.kind.startsWith(prefix) || el.id === scope;
};

export const outline = (reg: Registry, m: Model, scope?: string): string => {
  const keep = inScope(reg, m, scope);
  const els = sortedIds(m.elements)
    .map((id) => m.elements.get(id)!)
    .filter(keep);
  const ids = new Set(els.map((e) => e.id));
  const edges = [...m.edges.values()].filter((e) => ids.has(e.from) || ids.has(e.to)).length;
  const lines = [`${m.name} v${m.version} · ${els.length} elements · ${edges} edges${scope ? ` · scope ${scope}` : ""}`];

  const byGroup = new Map<string, Element[]>();
  for (const el of els) {
    const g = el.group ?? "";
    byGroup.set(g, [...(byGroup.get(g) ?? []), el]);
  }
  const groupOrder = [...byGroup.keys()].filter((g) => g !== "").sort(byKey);
  if (byGroup.has("")) groupOrder.push("");
  for (const g of groupOrder) {
    const grp = m.groups.get(g);
    lines.push(g === "" ? "[-]" : `[${g}]${fmtName(g, grp!.name)}${grp!.parent ? ` in ${grp!.parent}` : ""}`);
    const byKind = new Map<string, string[]>();
    for (const el of byGroup.get(g)!) {
      const k = reg.shortKind(el.kind);
      byKind.set(k, [...(byKind.get(k) ?? []), `${el.id}${fmtName(el.id, el.name)}`]);
    }
    for (const k of [...byKind.keys()].sort(byKey)) lines.push(` ${k}: ${byKind.get(k)!.join(", ")}`);
  }
  return lines.join("\n");
};

// ---------------------------------------------------------------- get

export const getElement = (reg: Registry, m: Model, id: string, depth = 1): string | undefined => {
  const edge = m.edges.get(id);
  if (edge) return `${edge.id} ${reg.shortKind(edge.kind)} ${edge.from} -> ${edge.to}${edgeProps(reg, edge)}`;
  const group = m.groups.get(id);
  if (group) {
    const members = sortedIds(m.elements).filter((e) => m.elements.get(e)!.group === id);
    const subs = sortedIds(m.groups).filter((g) => m.groups.get(g)!.parent === id);
    return [
      `[${id}]${fmtName(id, group.name)}${group.parent ? ` in ${group.parent}` : ""}`,
      ...(subs.length ? [` groups: ${subs.join(", ")}`] : []),
      ` elements: ${members.join(", ") || "-"}`,
    ].join("\n");
  }
  const root = m.elements.get(id);
  if (!root) return undefined;

  const lines = [elementLine(reg, root, { props: "effective", group: true })];
  const seen = new Set([id]);
  const walk = (at: string, d: number) => {
    if (d > depth) return;
    for (const e of incident(m, at)) {
      const out = e.from === at;
      const other = m.elements.get(out ? e.to : e.from)!;
      const dir = out ? ">" : "<";
      const pad = " ".repeat(d - 1);
      const label = `${pad}${dir} ${reg.shortKind(e.kind)}${edgeProps(reg, e)} `;
      if (seen.has(other.id)) {
        if (other.id !== at && d > 1) continue;
        lines.push(`${label}${other.id} (above)`);
        continue;
      }
      seen.add(other.id);
      lines.push(label + elementLine(reg, other));
      walk(other.id, d + 1);
    }
  };
  walk(id, 1);
  return lines.join("\n");
};

/** Ids that look like what the caller meant, for "not found" answers. */
export const suggestIds = (m: Model, id: string): string[] => {
  const needle = id.toLowerCase();
  return [...m.elements.keys(), ...m.groups.keys()].filter((k) => k.toLowerCase().includes(needle) || needle.includes(k.toLowerCase())).slice(0, 5);
};

// ---------------------------------------------------------------- query

export interface Query {
  kind?: string;
  group?: string;
  where?: Record<string, Value>;
  edge?: string;
  from?: string;
  to?: string;
}

export const query = (reg: Registry, m: Model, q: Query): string => {
  const plural = (n: number) => `${n} match${n === 1 ? "" : "es"}`;
  if (q.edge || q.from || q.to) {
    const kind = q.edge ? reg.resolveKind(q.edge) : undefined;
    const edges = [...m.edges.values()]
      .filter((e) => (!kind || e.kind === kind) && (!q.from || e.from === q.from) && (!q.to || e.to === q.to))
      .sort((a, b) => byKey(a.id, b.id));
    const lines = edges.map((e) => {
      if (q.to && !q.from) return elementLine(reg, m.elements.get(e.from)!) + (kind ? "" : ` (${reg.shortKind(e.kind)})`);
      if (q.from && !q.to) return elementLine(reg, m.elements.get(e.to)!) + (kind ? "" : ` (${reg.shortKind(e.kind)})`);
      return edgeLine(reg, e);
    });
    return [plural(lines.length), ...lines].join("\n");
  }

  const kind = q.kind ? reg.resolveKind(q.kind) : undefined;
  const groups = q.group ? groupClosure(m, q.group) : undefined;
  const where = Object.entries(q.where ?? {});
  const els = sortedIds(m.elements)
    .map((id) => m.elements.get(id)!)
    .filter((el) => {
      if (kind && el.kind !== kind) return false;
      if (groups && (el.group === undefined || !groups.has(el.group))) return false;
      if (where.length === 0) return true;
      const props = reg.resolve(el);
      return where.every(([k, want]) => {
        const full = longKey(reg, el.kind, k);
        return props[full] !== undefined && String(props[full]) === String(want);
      });
    });
  return [plural(els.length), ...els.map((el) => elementLine(reg, el))].join("\n");
};

const longKey = (reg: Registry, kind: string, key: string): string => {
  const short = reg.elementType(kind)?.short ?? {};
  for (const [full, s] of Object.entries(short)) if (s === key) return full;
  return key;
};

// ---------------------------------------------------------------- diff

const hhmm = (iso: string) => iso.slice(0, 16).replace("T", " ") + "Z";

const opLine = (reg: Registry, before: Model, op: Op): string => {
  switch (op.op) {
    case "put": {
      const el: Element = { id: op.id, kind: op.kind, name: op.name, props: op.props, ...(op.group ? { group: op.group } : {}) };
      return `${before.elements.has(op.id) ? "*" : "+"} ${elementLine(reg, el, { group: true })}`;
    }
    case "set": {
      const target = before.elements.get(op.id) ?? before.edges.get(op.id);
      const old = target?.props[op.key];
      const key = target ? reg.shortKey(target.kind, op.key) : op.key;
      return `~ ${op.id} ${key} ${old === undefined ? "-" : fmtValue(old)}->${op.value === null ? "-" : fmtValue(op.value)}`;
    }
    case "link":
      return `+ ${edgeLine(reg, { id: op.id, kind: op.kind, from: op.from, to: op.to, props: op.props ?? {} })}`;
    case "remove": {
      const e = before.edges.get(op.id);
      return e ? `- ${e.from} >${reg.shortKind(e.kind)}> ${e.to}` : `- ${op.id}`;
    }
    case "group":
      return `${before.groups.has(op.id) ? "*" : "+"} [${op.id}]${fmtName(op.id, op.name)}${op.parent ? ` in ${op.parent}` : ""}`;
    case "rename": {
      const old = before.elements.get(op.id)?.name ?? before.groups.get(op.id)?.name ?? "";
      return `~ ${op.id} name ${JSON.stringify(old)}->${JSON.stringify(op.name)}`;
    }
  }
};

/** One transaction of the log, its ops already in the line format. */
export interface HistoryEntry {
  /** Model version after the transaction. */
  readonly version: number;
  /** Version before it. */
  readonly from: number;
  readonly txId: string;
  readonly author: string;
  readonly at: string;
  readonly lines: readonly string[];
  /** Ids of the elements, edges and groups the transaction touched (edge ends included). */
  readonly touched: readonly string[];
}

/** Transactions after `since`, oldest first. */
export const history = (reg: Registry, name: string, log: readonly Envelope[], since: number): HistoryEntry[] => {
  const out: { version: number; from: number; txId: string; author: string; at: string; lines: string[]; touched: Set<string> }[] = [];
  let m = replay(name, log, since);
  for (const e of log) {
    if (e.seq <= since) continue;
    let cur = out[out.length - 1];
    if (!cur || cur.txId !== e.txId) {
      cur = { version: e.seq, from: e.seq - 1, txId: e.txId, author: e.author, at: e.at, lines: [], touched: new Set() };
      out.push(cur);
    }
    cur.version = e.seq;
    cur.lines.push(opLine(reg, m, e.op));
    cur.touched.add(e.op.id);
    if (e.op.op === "link") cur.touched.add(e.op.from).add(e.op.to);
    if (e.op.op === "remove") {
      const edge = m.edges.get(e.op.id);
      if (edge) cur.touched.add(edge.from).add(edge.to);
    }
    m = applyOp(m, e.op);
  }
  return out.map((t) => ({ ...t, touched: [...t.touched].sort(byKey) }));
};

export const diff = (reg: Registry, name: string, log: readonly Envelope[], since: number): string => {
  const version = log.length;
  if (since >= version) return `no changes since v${since} (now v${version})`;
  const lines = [`v${since}..v${version} · ${version - since} ops`];
  for (const tx of history(reg, name, log, since)) lines.push(`@v${tx.from + 1} ${tx.author} ${hhmm(tx.at)}`, ...tx.lines);
  return lines.join("\n");
};

// ---------------------------------------------------------------- findings

const SEV = { error: "E", warn: "W", info: "I" } as const;

export const findingsText = (fs: readonly Finding[]): string => {
  const count = (s: Finding["severity"]) => fs.filter((f) => f.severity === s).length;
  const head = `${count("error")} error · ${count("warn")} warn · ${count("info")} info`;
  return [
    head,
    ...fs.map((f) => `${SEV[f.severity]} ${f.rule} ${f.subjects.join(",")}: ${f.message}${f.fix ? ` fix: ${f.fix}` : ""}`),
  ].join("\n");
};
