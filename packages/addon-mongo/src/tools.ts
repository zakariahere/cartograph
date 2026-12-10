import { type Model, OpError, type RuleCtx, type ToolSpec } from "@cartograph/core";
import { z } from "zod";
import { K } from "./kinds.ts";
import { bestPlan, describePlan, indexesOf, queriesOf, shapeOf, showKeys, parseKeys } from "./plan.ts";
import { docSize } from "./rules.ts";

/**
 * Why a MongoDB tool at all: "is this collection indexed for how we read it?" needs every access
 * pattern, every index and the ESR guideline put together. With generic tools that is a model_get
 * per query and per index, and the reasoning is left to the reader.
 */
export const planCollection = (m: Model, ctx: RuleCtx, collectionId: string): string => {
  const c = m.elements.get(collectionId);
  if (!c || c.kind !== K.collection) throw new OpError(`not a collection: ${collectionId}`);
  const queries = queriesOf(m, c.id);
  const indexes = indexesOf(m, c.id);
  const size = docSize(m, ctx, c.id);
  const lines = [
    `${c.id}: ${queries.length} access pattern(s), ${indexes.length} index(es) + _id${size.kb > 0 ? `, ~${size.kb >= 1024 ? `${(size.kb / 1024).toFixed(1)} MB` : `${Math.round(size.kb)} KB`}${size.known ? "" : "+"} per document` : ""}`,
  ];
  const used = new Set<string>();
  for (const q of queries) {
    const p = bestPlan(m, ctx, q, c.id);
    if (p.index) used.add(p.index);
    const mark = !p.index ? "SCAN" : p.problems.length ? "slow" : "ok  ";
    lines.push(`${mark} [${ctx.props(q).rate}] ${describePlan(q, shapeOf(ctx, q), p)}`);
  }
  for (const ix of indexes) {
    const ip = ctx.props(ix);
    if (used.has(ix.id)) continue;
    const why = ip.unique === true ? "unique: enforces a constraint" : ip.ttl !== undefined ? `ttl ${ip.ttl}: expires documents` : "no access pattern uses it";
    lines.push(`idle ${ix.id} {${showKeys(parseKeys(ip.keys))}}: ${why}`);
  }
  if (queries.length === 0) lines.push("no access patterns modelled: add mongo.query elements that read this collection to check its indexes");
  return lines.join("\n");
};

export const tools: ToolSpec[] = [
  {
    name: "mongo_plan",
    description:
      "MongoDB only. For one collection: which index each modelled access pattern gets (IXSCAN or COLLSCAN), whether the sort happens in memory, " +
      "where the keys break the Equality, Sort, Range order, which indexes nothing uses, and the estimated document size. " +
      "Use it instead of reading each query and index with model_get when the question is whether a collection is indexed for its reads.",
    input: { collection: z.string().describe("Collection id."), model: z.string().optional() },
    readOnly: true,
    run: async (a, { workspace: ws }) => {
      try {
        return { text: planCollection(await ws.model(a.model as string | undefined), ws.registry.ruleCtx, a.collection as string) };
      } catch (e) {
        if (e instanceof OpError) return { text: e.message, isError: true };
        throw e;
      }
    },
  },
];
