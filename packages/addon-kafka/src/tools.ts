import type { Model, RuleCtx, ToolSpec } from "@cartograph/core";
import { OpError } from "@cartograph/core";
import { z } from "zod";
import { K } from "./kinds.ts";
import { dlqsOf, keyOf, readersOf, writersOf } from "./rules.ts";

/**
 * Why a Kafka tool at all: answering "does per-key ordering hold on this topic?" with generic
 * tools takes four or five calls (topic, each writer's key, its stability and idempotence, each
 * reader's failure handling) plus Kafka knowledge to combine them. This is one call and a verdict.
 */
export const checkOrdering = (m: Model, ctx: RuleCtx, topicId: string): string => {
  const t = m.elements.get(topicId);
  if (!t || t.kind !== K.topic) throw new OpError(`not a topic: ${topicId}`);
  const tp = ctx.props(t);
  const lines: string[] = [];
  const problems: string[] = [];
  const readerRisks: string[] = [];
  const required = tp.ordering === "per-key";

  for (const w of writersOf(m, t.id)) {
    const key = keyOf(ctx, w, t);
    const wp = ctx.props(w);
    if (!key) {
      lines.push(`err  ${w.id} no key: records go round-robin, no order between them`);
      problems.push(w.id);
      continue;
    }
    if (w.kind === K.producer && wp["key.stable"] === false) {
      lines.push(`err  ${w.id} key=${key} changes over time: one entity spans partitions`);
      problems.push(w.id);
      continue;
    }
    if (w.kind === K.producer && wp["enable.idempotence"] === false) {
      lines.push(`warn ${w.id} key=${key} but idempotence off: a retry can reorder unless max.in.flight=1`);
      problems.push(w.id);
      continue;
    }
    const src = w.kind === K.producer && wp["key.strategy"] ? "" : " (topic key)";
    lines.push(`ok   ${w.id} key=${key}${src}`);
  }

  for (const r of readersOf(m, t.id)) {
    if (r.kind !== K.group) {
      lines.push(`ok   ${r.id} reads in partition order`);
      continue;
    }
    const rp = ctx.props(r);
    const poison = rp["poison.strategy"];
    const dlq = dlqsOf(m, r.id).length > 0;
    if (poison === "skip" || dlq || poison === "retry-then-dlq") {
      readerRisks.push(r.id);
      lines.push(`warn ${r.id} parks or skips failed records (${dlq ? "DLQ" : `poison=${poison}`}): later records of that key overtake them`);
    } else lines.push(`ok   ${r.id} members=${rp.members} reads in partition order`);
  }

  const head = `${t.id} order=${tp.ordering} key=${tp.key ?? "-"} p=${tp.partitions}`;
  const verdict = problems.length
    ? `verdict: ${required ? "BROKEN" : "not guaranteed"} by ${problems.join(", ")}${required ? "" : " (ordering=none, so nobody relies on it)"}`
    : readerRisks.length
      ? `verdict: writers keep per-key order; ${readerRisks.join(", ")} can process a key out of order after a failed record`
      : `verdict: per-key order holds from writers to readers${required ? "" : " (not required: ordering=none)"}`;
  return [head, verdict, ...lines, `note: adding partitions remaps keys; order breaks for keys in flight`].join("\n");
};

export const tools: ToolSpec[] = [
  {
    name: "kafka_check_ordering",
    description:
      "Kafka only. Does per-key ordering hold on a topic, end to end? Checks each writer's key, key stability and idempotence, and each " +
      "consumer group's failure handling, then gives a verdict. Use it instead of chaining model_get calls when ordering is the question.",
    input: { topic: z.string().describe("Topic id."), model: z.string().optional() },
    readOnly: true,
    run: async (a, { workspace: ws }) => {
      try {
        return { text: checkOrdering(await ws.model(a.model as string | undefined), ws.registry.ruleCtx, a.topic as string) };
      } catch (e) {
        if (e instanceof OpError) return { text: e.message, isError: true };
        throw e;
      }
    },
  },
];

