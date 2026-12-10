import { type Element, type Finding, type Model, type Rule, type RuleCtx, type Severity, byKey } from "@cartograph/core";
import { K } from "./kinds.ts";
import { bestPlan, collectionOf, indexesOf, parseKeys, queriesOf, shapeOf } from "./plan.ts";

export const els = (m: Model, kind: string): Element[] => [...m.elements.values()].filter((e) => e.kind === kind).sort((a, b) => byKey(a.id, b.id));

const children = (m: Model, id: string): Element[] =>
  [...m.edges.values()]
    .filter((e) => e.kind === K.embeds && e.from === id)
    .map((e) => m.elements.get(e.to)!)
    .sort((a, b) => byKey(a.id, b.id));

export const parentsOf = (m: Model, id: string): Element[] =>
  [...m.edges.values()]
    .filter((e) => e.kind === K.embeds && e.to === id)
    .map((e) => m.elements.get(e.from)!)
    .sort((a, b) => byKey(a.id, b.id));

/** The cluster a collection names, if it exists. */
export const clusterOf = (m: Model, ctx: RuleCtx, coll: Element): Element | undefined => {
  const id = ctx.props(coll).cluster;
  const c = typeof id === "string" ? m.elements.get(id) : undefined;
  return c?.kind === K.cluster ? c : undefined;
};

/** Copies of the data that survive a node loss. Unknown cluster: undefined. */
export const replicasOf = (m: Model, ctx: RuleCtx, coll: Element): number | undefined => {
  const c = clusterOf(m, ctx, coll);
  if (!c) return undefined;
  const p = ctx.props(c);
  return p.topology === "standalone" ? 1 : Number(p.members);
};

const LIMIT_KB = 16 * 1024;
const FEW = 20;

/** Estimated KB of one document with everything it embeds; undefined when a size is unknown or unbounded. */
export const docSize = (m: Model, ctx: RuleCtx, id: string, seen = new Set<string>()): { kb: number; known: boolean } => {
  if (seen.has(id)) return { kb: 0, known: false };
  seen.add(id);
  const el = m.elements.get(id)!;
  const p = ctx.props(el);
  const own = el.kind === K.collection ? p["doc.kb"] : p["item.kb"];
  let kb = typeof own === "number" ? own : 0;
  let known = typeof own === "number";
  for (const c of children(m, id)) {
    const cp = ctx.props(c);
    const items = cp["max.items"] !== undefined ? Number(cp["max.items"]) : cp.cardinality === "one" ? 1 : cp.cardinality === "few" ? FEW : undefined;
    const inner = docSize(m, ctx, c.id, seen);
    if (items === undefined || !inner.known) known = false;
    kb += (items ?? 0) * inner.kb;
  }
  return { kb, known };
};

const MONOTONIC = /^_id$|(^|[._])(ts|timestamp)$|(At|Date|Time|_at|_date|_time)$|^(created|updated|inserted)/i;

const sevFor = (rate: unknown, hot: Severity, warm: Severity, cold: Severity): Severity => (rate === "hot" ? hot : rate === "cold" ? cold : warm);

export const rules: Rule[] = [
  {
    id: "mongo.unbounded-array",
    doc: "An embedded array that grows without a cap makes documents grow forever: every write rewrites more, and the 16 MB limit waits at the end.",
    check: (m, ctx) =>
      els(m, K.embedded).flatMap((e): Finding[] => {
        const p = ctx.props(e);
        if (p["max.items"] !== undefined || (p.cardinality !== "unbounded" && p.cardinality !== "many")) return [];
        const parents = parentsOf(m, e.id);
        return [
          {
            severity: p.cardinality === "unbounded" ? "error" : "warn",
            rule: "mongo.unbounded-array",
            subjects: [e.id, ...parents.map((x) => x.id)],
            message: `${e.id} embeds ${p.cardinality} items in ${parents.map((x) => x.id).join(", ") || "its parent"} with no cap: the document grows with every one`,
            fix: "reference it instead (its own collection, holding the parent id), or cap it (max.items) and keep the rest elsewhere (subset or bucket pattern)",
          },
        ];
      }),
  },
  {
    id: "mongo.doc-size",
    doc: "A document over 16 MB is refused; one over 1 MB is read whole into cache on every access.",
    check: (m, ctx) =>
      els(m, K.collection).flatMap((c): Finding[] => {
        const { kb, known } = docSize(m, ctx, c.id);
        if (kb <= 1024) return [];
        const mb = (kb / 1024).toFixed(1);
        return [
          {
            severity: kb > LIMIT_KB ? "error" : "warn",
            rule: "mongo.doc-size",
            subjects: [c.id],
            message:
              kb > LIMIT_KB
                ? `a ${c.id} document reaches ${known ? "" : "at least "}${mb} MB: MongoDB refuses documents over 16 MB`
                : `a ${c.id} document reaches ${known ? "" : "at least "}${mb} MB: every read pulls all of it into cache`,
            fix: "move the large or growing parts to their own collection, or embed only a summary",
          },
        ];
      }),
  },
  {
    id: "mongo.shared-embed",
    doc: "Embedded data that changes on its own, or is copied into several documents, has to be updated everywhere it lives.",
    check: (m, ctx) =>
      els(m, K.embedded).flatMap((e): Finding[] => {
        const parents = parentsOf(m, e.id);
        const own = ctx.props(e)["updated.separately"] === true;
        if (!own && parents.length < 2) return [];
        return [
          {
            severity: own ? "warn" : "info",
            rule: "mongo.shared-embed",
            subjects: [e.id, ...parents.map((x) => x.id)],
            message: own
              ? `${e.id} is embedded in ${parents.map((x) => x.id).join(", ")} but changes on its own: each change rewrites ${parents.length > 1 ? "every copy" : "the parent document"}, and copies drift`
              : `${e.id} is copied into ${parents.map((x) => x.id).join(", ")}: fine while it never changes`,
            fix: "reference it, and embed only the fields that never change (extended reference)",
          },
        ];
      }),
  },
  {
    id: "mongo.query-no-index",
    doc: "An access pattern no index serves scans the whole collection.",
    check: (m, ctx) =>
      els(m, K.query).flatMap((q): Finding[] => {
        const c = collectionOf(m, q.id);
        if (!c || bestPlan(m, ctx, q, c.id).index) return [];
        const s = shapeOf(ctx, q);
        const keys = [...s.eq.map((f) => `${f}:1`), ...s.sort.map((k) => `${k.field}:${k.dir}`), ...s.range.map((f) => `${f}:1`)];
        return [
          {
            severity: sevFor(ctx.props(q).rate, "error", "warn", "info"),
            rule: "mongo.query-no-index",
            subjects: [q.id, c.id],
            message: `${q.id} reads ${c.id} with no index to use: a collection scan${ctx.props(c).docs ? ` over ${ctx.props(c).docs} documents` : ""}`,
            fix: keys.length ? `an index on ${c.id} {${keys.join(", ")}} (equality, sort, range)` : "give the query a filter, or accept the scan for a batch job",
          },
        ];
      }),
  },
  {
    id: "mongo.esr",
    doc: "An index that holds the query's fields out of Equality, Sort, Range order sorts in memory or walks too much of itself.",
    check: (m, ctx) =>
      els(m, K.query).flatMap((q): Finding[] => {
        const c = collectionOf(m, q.id);
        if (!c) return [];
        const plan = bestPlan(m, ctx, q, c.id);
        const real = plan.problems;
        if (!plan.index || real.length === 0) return [];
        const s = shapeOf(ctx, q);
        const keys = [...s.eq.map((f) => `${f}:1`), ...s.sort.map((k) => `${k.field}:${k.dir}`), ...s.range.map((f) => `${f}:1`)];
        return [
          {
            severity: sevFor(ctx.props(q).rate, "warn", "info", "info"),
            rule: "mongo.esr",
            subjects: [q.id, plan.index === "_id_" ? c.id : plan.index, c.id],
            message: `${q.id} uses ${plan.index}, but ${real.join("; ")}`,
            fix: `keys in Equality, Sort, Range order: {${keys.join(", ")}}`,
          },
        ];
      }),
  },
  {
    id: "mongo.unused-index",
    doc: "An index no modelled access pattern uses still costs every write and memory. Unique and TTL indexes earn their keep anyway.",
    check: (m, ctx) =>
      els(m, K.collection).flatMap((c) => {
        const queries = queriesOf(m, c.id);
        if (queries.length === 0) return [];
        const used = new Set(queries.map((q) => bestPlan(m, ctx, q, c.id).index));
        return indexesOf(m, c.id)
          .filter((ix) => !used.has(ix.id) && ctx.props(ix).unique !== true && ctx.props(ix).ttl === undefined)
          .map(
            (ix): Finding => ({
              severity: "info",
              rule: "mongo.unused-index",
              subjects: [ix.id, c.id],
              message: `no access pattern of ${c.id} uses ${ix.id}: it slows every write for nothing, or a query is missing from the model`,
              fix: "drop it, or model the query that needs it",
            }),
          );
      }),
  },
  {
    id: "mongo.shard-key",
    doc: "On a sharded cluster a collection needs a shard key that spreads writes, and hot queries should target one shard.",
    check: (m, ctx) =>
      els(m, K.collection).flatMap((c): Finding[] => {
        const cl = clusterOf(m, ctx, c);
        if (!cl || ctx.props(cl).topology !== "sharded") return [];
        const key = parseKeys(ctx.props(c)["shard.key"]);
        if (key.length === 0)
          return [
            {
              severity: "info",
              rule: "mongo.shard-key",
              subjects: [c.id],
              message: `${c.id} is not sharded: all of it lives on one shard`,
              fix: "fine for a small collection; otherwise a shard.key with high cardinality that the hot queries filter on",
            },
          ];
        const out: Finding[] = [];
        const first = key[0]!;
        if (first.dir !== "hashed" && MONOTONIC.test(first.field))
          out.push({
            severity: "warn",
            rule: "mongo.shard-key",
            subjects: [c.id],
            message: `${c.id} is range-sharded on ${first.field}, which only grows: every insert lands on the last chunk, one shard takes all the writes`,
            fix: `shard.key=${first.field}:hashed, or lead with a field that spreads (e.g. a tenant or partner id)`,
          });
        for (const q of queriesOf(m, c.id).filter((x) => ctx.props(x).rate === "hot")) {
          if (shapeOf(ctx, q).eq.includes(first.field)) continue;
          out.push({
            severity: "warn",
            rule: "mongo.shard-key",
            subjects: [q.id, c.id],
            message: `hot ${q.id} does not filter on the shard key ${first.field}: it asks every shard`,
            fix: `add ${first.field} to the query, or shard on a field it filters on`,
          });
        }
        return out;
      }),
  },
  {
    id: "mongo.durability",
    doc: "A critical collection must survive losing a node: three data-bearing members and writes acknowledged by a majority.",
    check: (m, ctx) =>
      els(m, K.collection).flatMap((c): Finding[] => {
        const p = ctx.props(c);
        if (p.critical !== true) return [];
        const out: Finding[] = [];
        const cl = clusterOf(m, ctx, c);
        const r = replicasOf(m, ctx, c);
        if (cl && r !== undefined && r < 3)
          out.push({
            severity: "error",
            rule: "mongo.durability",
            subjects: [c.id, cl.id],
            message: `critical ${c.id} lives on ${ctx.props(cl).topology === "standalone" ? "a standalone server" : `${r} data-bearing member(s)`}: one node loss away from losing data or writes`,
            fix: "a replica set of 3 data-bearing members",
          });
        if (p["write.concern"] !== "majority")
          out.push({
            severity: "error",
            rule: "mongo.durability",
            subjects: [c.id],
            message: `critical ${c.id} is written with w=${p["write.concern"]}: a failover rolls back writes that were acknowledged`,
            fix: "write.concern=majority",
          });
        if (cl && ctx.props(cl).arbiter === true)
          out.push({
            severity: "warn",
            rule: "mongo.durability",
            subjects: [c.id, cl.id],
            message: `${cl.id} has an arbiter: with a data member down, majority writes stall, and the default write concern can fall back to w=1`,
            fix: "replace the arbiter with a data-bearing member",
          });
        return out;
      }),
  },
];
