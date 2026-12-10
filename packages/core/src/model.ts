/**
 * The domain-free model: elements, edges and groups, nothing else.
 * A kind is an opaque namespaced string ("acme.widget"); the core never looks inside it.
 */

export type Value = string | number | boolean;
export type Props = Readonly<Record<string, Value>>;

export interface Element {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly group?: string;
  readonly props: Props;
}

export interface Edge {
  readonly id: string;
  readonly kind: string;
  readonly from: string;
  readonly to: string;
  readonly props: Props;
}

export interface Group {
  readonly id: string;
  readonly name: string;
  readonly parent?: string;
}

export interface Model {
  readonly name: string;
  /** Sequence number of the last applied op. Lives in the op log, never in the snapshot file. */
  readonly version: number;
  readonly groups: ReadonlyMap<string, Group>;
  readonly elements: ReadonlyMap<string, Element>;
  readonly edges: ReadonlyMap<string, Edge>;
}

export const emptyModel = (name: string): Model => ({
  name,
  version: 0,
  groups: new Map(),
  elements: new Map(),
  edges: new Map(),
});

/** Ids are short, stable and safe to print unquoted in the line format. */
export const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
export const isValidId = (id: string): boolean => ID_PATTERN.test(id) && id.length <= 120;

/** Edge ids are derived, so they read well in a diff and never collide by accident. */
export const edgeId = (from: string, kind: string, to: string): string => `${from}>${kind}>${to}`;

/** Code-unit order: identical on every machine and locale. */
export const byKey = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export const sortedIds = <T>(m: ReadonlyMap<string, T>): string[] => [...m.keys()].sort(byKey);

export const incoming = (m: Model, id: string): Edge[] =>
  [...m.edges.values()].filter((e) => e.to === id).sort((a, b) => byKey(a.id, b.id));

export const outgoing = (m: Model, id: string): Edge[] =>
  [...m.edges.values()].filter((e) => e.from === id).sort((a, b) => byKey(a.id, b.id));

export const incident = (m: Model, id: string): Edge[] =>
  [...m.edges.values()].filter((e) => e.from === id || e.to === id).sort((a, b) => byKey(a.id, b.id));

/** Ids of a group and all its descendants. */
export const groupClosure = (m: Model, groupId: string): Set<string> => {
  const out = new Set<string>([groupId]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of m.groups.values()) {
      if (g.parent && out.has(g.parent) && !out.has(g.id)) {
        out.add(g.id);
        grew = true;
      }
    }
  }
  return out;
};

export const propsEqual = (a: Props, b: Props): boolean => {
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && a[k] === b[k]);
};
