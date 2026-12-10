import { type Edge, type Element, type Group, type Model, type Props, type Value, byKey, sortedIds } from "./model.ts";
import type { Envelope } from "./ops.ts";

/**
 * Canonical JSONL snapshot: one line per group, element or edge.
 *   - header first, then groups, elements, edges, each sorted by id (code-unit order)
 *   - keys in a fixed order per line, props sorted by key, empty props omitted
 *   - no whitespace, LF endings, final newline
 *   - no version and no timestamp: those would change on every save and conflict on every PR
 * Load then save of a canonical file is byte-identical.
 */

export const FORMAT_VERSION = 1;

const sortProps = (p: Props): Record<string, Value> => {
  const out: Record<string, Value> = {};
  for (const k of Object.keys(p).sort(byKey)) out[k] = p[k]!;
  return out;
};

const withProps = <T extends object>(base: T, p: Props): T & { props?: Record<string, Value> } =>
  Object.keys(p).length > 0 ? { ...base, props: sortProps(p) } : base;

export const serializeModel = (m: Model): string => {
  const lines: string[] = [JSON.stringify({ cartograph: FORMAT_VERSION, model: m.name })];
  for (const id of sortedIds(m.groups)) {
    const g = m.groups.get(id)!;
    lines.push(JSON.stringify({ t: "group", id: g.id, name: g.name, ...(g.parent !== undefined ? { parent: g.parent } : {}) }));
  }
  for (const id of sortedIds(m.elements)) {
    const e = m.elements.get(id)!;
    lines.push(
      JSON.stringify(
        withProps({ t: "el", id: e.id, kind: e.kind, name: e.name, ...(e.group !== undefined ? { group: e.group } : {}) }, e.props),
      ),
    );
  }
  for (const id of sortedIds(m.edges)) {
    const e = m.edges.get(id)!;
    lines.push(JSON.stringify(withProps({ t: "edge", id: e.id, kind: e.kind, from: e.from, to: e.to }, e.props)));
  }
  return lines.join("\n") + "\n";
};

export class ParseError extends Error {
  constructor(
    readonly line: number,
    message: string,
  ) {
    super(`line ${line}: ${message}`);
    this.name = "ParseError";
  }
}

const isValue = (v: unknown): v is Value =>
  typeof v === "string" || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v));

const readProps = (raw: unknown, line: number): Props => {
  if (raw === undefined) return {};
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ParseError(line, "props must be an object");
  const out: Record<string, Value> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!isValue(v)) throw new ParseError(line, `prop "${k}" must be a string, number or boolean`);
    out[k] = v;
  }
  return out;
};

const str = (o: Record<string, unknown>, k: string, line: number, optional = false): string | undefined => {
  const v = o[k];
  if (v === undefined && optional) return undefined;
  if (typeof v !== "string" || v.length === 0) throw new ParseError(line, `"${k}" must be a non-empty string`);
  return v;
};

export const parseModel = (text: string): Model => {
  const rows = text.split("\n");
  let name: string | undefined;
  const groups = new Map<string, Group>();
  const elements = new Map<string, Element>();
  const edges = new Map<string, Edge>();
  const seen = new Set<string>();

  rows.forEach((raw, i) => {
    const line = i + 1;
    const row = raw.replace(/\r$/, "");
    if (row.trim() === "") return;
    let o: Record<string, unknown>;
    try {
      o = JSON.parse(row);
    } catch {
      throw new ParseError(line, "not valid JSON");
    }
    if (typeof o !== "object" || o === null || Array.isArray(o)) throw new ParseError(line, "expected an object");
    if (name === undefined) {
      if (o.cartograph !== FORMAT_VERSION) throw new ParseError(line, `expected header {"cartograph":${FORMAT_VERSION},...}`);
      name = str(o, "model", line)!;
      return;
    }
    const id = str(o, "id", line)!;
    if (seen.has(id)) throw new ParseError(line, `duplicate id "${id}"`);
    seen.add(id);
    switch (o.t) {
      case "group": {
        const parent = str(o, "parent", line, true);
        groups.set(id, { id, name: str(o, "name", line)!, ...(parent !== undefined ? { parent } : {}) });
        return;
      }
      case "el": {
        const group = str(o, "group", line, true);
        elements.set(id, {
          id,
          kind: str(o, "kind", line)!,
          name: str(o, "name", line)!,
          ...(group !== undefined ? { group } : {}),
          props: readProps(o.props, line),
        });
        return;
      }
      case "edge":
        edges.set(id, {
          id,
          kind: str(o, "kind", line)!,
          from: str(o, "from", line)!,
          to: str(o, "to", line)!,
          props: readProps(o.props, line),
        });
        return;
      default:
        throw new ParseError(line, `unknown record type "${String(o.t)}"`);
    }
  });

  if (name === undefined) throw new ParseError(1, "empty file: missing header");
  for (const e of elements.values())
    if (e.group !== undefined && !groups.has(e.group)) throw new ParseError(0, `element "${e.id}" is in unknown group "${e.group}"`);
  for (const g of groups.values())
    if (g.parent !== undefined && !groups.has(g.parent)) throw new ParseError(0, `group "${g.id}" has unknown parent "${g.parent}"`);
  for (const e of edges.values())
    if (!elements.has(e.from) || !elements.has(e.to)) throw new ParseError(0, `edge "${e.id}" points at a missing element`);

  return { name, version: 0, groups, elements, edges };
};

/** The op log: one envelope per line, append-only. Not committed to Git. */
export const serializeEnvelope = (e: Envelope): string =>
  JSON.stringify({ seq: e.seq, opId: e.opId, txId: e.txId, baseVersion: e.baseVersion, author: e.author, at: e.at, op: e.op });

export const parseLog = (text: string): Envelope[] => {
  const out: Envelope[] = [];
  text.split("\n").forEach((raw, i) => {
    if (raw.trim() === "") return;
    let e: Envelope;
    try {
      e = JSON.parse(raw) as Envelope;
    } catch {
      throw new ParseError(i + 1, "op log line is not valid JSON");
    }
    if (typeof e.seq !== "number" || e.seq !== out.length + 1) throw new ParseError(i + 1, `expected seq ${out.length + 1}`);
    out.push(e);
  });
  return out;
};
