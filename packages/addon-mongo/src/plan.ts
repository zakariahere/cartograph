import { type Element, type Model, type RuleCtx, byKey } from "@cartograph/core";
import { K, fields } from "./kinds.ts";

/**
 * A small query planner for designs, after the Equality, Sort, Range guideline: an index serves a
 * query well when its keys hold the equality fields first, then the sort, then the ranges. It is
 * a design-time estimate, not MongoDB's planner: it says which declared index a query can use and
 * what it costs, so a missing or misordered index shows up before anyone runs explain().
 */

export interface Key {
  readonly field: string;
  readonly dir: 1 | -1 | "hashed";
}

export const parseKeys = (s: unknown): Key[] =>
  fields(s).map((k) => {
    const [field, d] = k.split(":").map((x) => x.trim());
    return { field: field!, dir: d === "hashed" ? "hashed" : d === "-1" ? -1 : 1 };
  });

export const showKeys = (ks: readonly Key[]) => ks.map((k) => `${k.field}:${k.dir}`).join(",");

export interface Shape {
  readonly eq: readonly string[];
  readonly sort: readonly Key[];
  readonly range: readonly string[];
}

export const shapeOf = (ctx: RuleCtx, q: Element): Shape => {
  const p = ctx.props(q);
  return { eq: fields(p.eq), sort: parseKeys(p.sort), range: fields(p.range) };
};

export interface Plan {
  /** The index used; undefined for a collection scan. The implicit _id index has id "_id_". */
  readonly index?: string;
  readonly keys: readonly Key[];
  readonly eqUsed: number;
  readonly sortInIndex: boolean;
  readonly rangeUsed: number;
  /** Why the index serves the query less well than it could, in ESR words. */
  readonly problems: readonly string[];
  /** Smaller costs: equality fields checked on fetched documents. */
  readonly notes: readonly string[];
}

const ID_INDEX: Key[] = [{ field: "_id", dir: 1 }];

/** How well one index serves one query shape, or undefined when the query cannot use it at all. */
export const planWith = (shape: Shape, keys: readonly Key[], index: string): Plan | undefined => {
  const used = new Set([...shape.eq, ...shape.sort.map((s) => s.field), ...shape.range]);
  if (keys.length === 0 || !used.has(keys[0]!.field)) return undefined;
  let i = 0;
  while (i < keys.length && shape.eq.includes(keys[i]!.field)) i++;
  const eqUsed = i;
  let sortInIndex = shape.sort.length === 0;
  if (shape.sort.length > 0) {
    const slice = keys.slice(i, i + shape.sort.length);
    const sameFields = slice.length === shape.sort.length && slice.every((k, j) => k.field === shape.sort[j]!.field && k.dir !== "hashed");
    // An index walked backwards serves the inverted sort too: {a:1,b:-1} serves a:-1,b:1, not a:1,b:1.
    const forward = slice.every((k, j) => k.dir === shape.sort[j]!.dir);
    const backward = slice.every((k, j) => k.dir !== shape.sort[j]!.dir);
    sortInIndex = sameFields && (forward || backward);
    if (sortInIndex) i += shape.sort.length;
  }
  let rangeUsed = 0;
  while (i < keys.length && shape.range.includes(keys[i]!.field)) {
    rangeUsed++;
    i++;
  }
  const problems: string[] = [];
  const pos = (f: string) => keys.findIndex((k) => k.field === f);
  const firstRange = Math.min(...shape.range.map(pos).filter((p) => p >= 0));
  // Equality fields in the index but behind something else: the index reads every value of them.
  const lateEq = shape.eq.filter((f) => pos(f) > eqUsed);
  if (lateEq.length) {
    const blocker = keys[eqUsed]!.field;
    problems.push(
      shape.range.includes(blocker)
        ? `range ${blocker} comes before equality ${lateEq.join(",")}: it walks the whole range for every value`
        : `${shape.sort.some((k) => k.field === blocker) ? "sort" : "key"} ${blocker} comes before equality ${lateEq.join(",")}: it reads the entries of every ${lateEq.join(",")} and drops most`,
    );
  }
  if (!sortInIndex) {
    const s = shape.sort.map((k) => k.field);
    const rangeBeforeSort = s.some((f) => pos(f) > firstRange);
    problems.push(rangeBeforeSort ? `range ${keys[firstRange]!.field} comes before the sort: the sort happens in memory` : `the sort on ${s.join(",")} is not in index order: it happens in memory`);
  }
  const notes: string[] = [];
  const missing = shape.eq.filter((f) => pos(f) < 0);
  if (missing.length && eqUsed === 0 && rangeUsed === 0)
    problems.push(`equality ${missing.join(",")} is not in the index: it walks the whole index and checks every document`);
  else if (missing.length) notes.push(`equality ${missing.join(",")} not in the index: checked on fetched documents`);
  return { index, keys, eqUsed, sortInIndex, rangeUsed, problems, notes };
};

const score = (p: Plan) => p.eqUsed * 4 + (p.sortInIndex ? 3 : 0) + p.rangeUsed - p.problems.length * 0.5;

export const indexesOf = (m: Model, collection: string): Element[] =>
  [...m.edges.values()]
    .filter((e) => e.kind === K.indexes && e.to === collection)
    .map((e) => m.elements.get(e.from)!)
    .sort((a, b) => byKey(a.id, b.id));

export const queriesOf = (m: Model, collection: string): Element[] =>
  [...m.edges.values()]
    .filter((e) => e.kind === K.reads && e.to === collection)
    .map((e) => m.elements.get(e.from)!)
    .sort((a, b) => byKey(a.id, b.id));

export const collectionOf = (m: Model, query: string): Element | undefined => {
  const e = [...m.edges.values()].find((x) => x.kind === K.reads && x.from === query);
  return e ? m.elements.get(e.to) : undefined;
};

/** The best plan over the collection's declared indexes and its implicit _id index; a scan when none applies. */
export const bestPlan = (m: Model, ctx: RuleCtx, q: Element, collection: string): Plan => {
  const shape = shapeOf(ctx, q);
  const candidates = [
    planWith(shape, ID_INDEX, "_id_"),
    ...indexesOf(m, collection).map((ix) => planWith(shape, parseKeys(ctx.props(ix).keys), ix.id)),
  ].filter((p): p is Plan => p !== undefined);
  if (candidates.length === 0) return { keys: [], eqUsed: 0, sortInIndex: false, rangeUsed: 0, problems: [], notes: [] };
  return candidates.reduce((a, b) => (score(b) > score(a) ? b : a));
};

/** One line per query: the index it gets and what that costs. */
export const describePlan = (q: Element, shape: Shape, p: Plan): string => {
  const what = [shape.eq.length ? `eq ${shape.eq.join(",")}` : "", shape.sort.length ? `sort ${showKeys(shape.sort)}` : "", shape.range.length ? `range ${shape.range.join(",")}` : ""]
    .filter(Boolean)
    .join("; ");
  if (!p.index) return `${q.id} (${what || "no filter"}): COLLSCAN, no index starts with a field it uses`;
  const tail = p.problems.length ? `, but ${p.problems.join("; ")}` : p.notes.length ? `, ${p.notes.join("; ")}` : ", ESR order, nothing in memory";
  return `${q.id} (${what}): IXSCAN ${p.index} {${showKeys(p.keys)}}${tail}`;
};
