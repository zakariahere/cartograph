import type { Element, Finding, Model, Rule, RuleCtx } from "@cartograph/core";
import { K } from "./kinds.ts";

const els = (m: Model, kind: string): Element[] => [...m.elements.values()].filter((e) => e.kind === kind).sort((a, b) => (a.id < b.id ? -1 : 1));
const ends = (m: Model, edgeKind: string, side: "from" | "to", id: string): Element[] =>
  [...m.edges.values()]
    .filter((e) => e.kind === edgeKind && e[side === "from" ? "to" : "from"] === id)
    .map((e) => m.elements.get(side === "from" ? e.from : e.to)!)
    .sort((a, b) => (a.id < b.id ? -1 : 1));

/** Elements writing to a topic. */
export const writersOf = (m: Model, topic: string) => ends(m, K.produces, "from", topic);
/** Topics an element writes to. */
export const writesTo = (m: Model, id: string) => ends(m, K.produces, "to", id);
/** Elements reading a topic. */
export const readersOf = (m: Model, topic: string) => ends(m, K.consumes, "from", topic);
/** Topics an element reads. */
export const readsFrom = (m: Model, id: string) => ends(m, K.consumes, "to", id);
/** DLQ topics of a consumer. */
export const dlqsOf = (m: Model, consumer: string) => ends(m, K.dlqFor, "from", consumer);

const num = (v: unknown) => Number(v);

/** The key a writer puts on records for a topic, if any. */
export const keyOf = (ctx: RuleCtx, writer: Element, topic: Element): string | undefined => {
  const own = writer.kind === K.producer ? (ctx.props(writer)["key.strategy"] as string | undefined) : undefined;
  return own ?? (ctx.props(topic).key as string | undefined);
};

const isTransactional = (ctx: RuleCtx, e: Element): boolean =>
  (e.kind === K.producer && ctx.props(e)["transactional.id"] !== undefined) ||
  (e.kind === K.streams && ctx.props(e)["processing.guarantee"] === "exactly_once_v2");

export const rules: Rule[] = [
  {
    id: "kafka.idle-members",
    doc: "A consumer group has more members than the partitions it reads: the extra members get no partition and sit idle.",
    check: (m, ctx) =>
      els(m, K.group).flatMap((g): Finding[] => {
        const topics = readsFrom(m, g.id);
        if (topics.length === 0) return [];
        const partitions = topics.reduce((s, t) => s + num(ctx.props(t).partitions), 0);
        const members = num(ctx.props(g).members);
        if (members <= partitions) return [];
        return [
          {
            severity: "warn",
            rule: "kafka.idle-members",
            subjects: [g.id, ...topics.map((t) => t.id)],
            message: `${members} members for ${partitions} partition(s) of ${topics.map((t) => t.id).join("+")}: ${members - partitions} member(s) idle`,
            fix: `members=${partitions}, or partitions>=${members} if the throughput needs it`,
          },
        ];
      }),
  },
  {
    id: "kafka.min-isr-vs-rf",
    doc: "min.insync.replicas >= replication factor: losing one replica stops every acks=all write.",
    check: (m, ctx) =>
      els(m, K.topic).flatMap((t): Finding[] => {
        const p = ctx.props(t);
        const isr = num(p["min.insync.replicas"]);
        const rf = num(p["replication.factor"]);
        if (isr < rf) return [];
        return [
          {
            severity: "error",
            rule: "kafka.min-isr-vs-rf",
            subjects: [t.id],
            message: `min.insync.replicas=${isr} >= rf=${rf}: one broker down and acks=all producers get NotEnoughReplicas`,
            fix: rf >= 3 ? `min.insync.replicas=${rf - 1}` : "rf=3 with min.insync.replicas=2",
          },
        ];
      }),
  },
  {
    id: "kafka.critical-durability",
    doc: "Something marked critical must survive a broker loss: topics need rf >= 3, producers need acks=all.",
    check: (m, ctx) => {
      const out: Finding[] = [];
      for (const t of els(m, K.topic)) {
        const p = ctx.props(t);
        if (p.critical === true && num(p["replication.factor"]) < 3)
          out.push({
            severity: "error",
            rule: "kafka.critical-durability",
            subjects: [t.id],
            message: `critical topic with rf=${p["replication.factor"]}: one broker loss away from losing data or availability`,
            fix: "rf=3, min.insync.replicas=2",
          });
      }
      for (const w of els(m, K.producer)) {
        const p = ctx.props(w);
        if (p.acks === "all") continue;
        const criticalTopics = writesTo(m, w.id).filter((t) => ctx.props(t).critical === true);
        if (p.critical !== true && criticalTopics.length === 0) continue;
        const why = p.critical === true ? "critical producer" : `writes to critical ${criticalTopics.map((t) => t.id).join(",")}`;
        out.push({
          severity: "error",
          rule: "kafka.critical-durability",
          subjects: [w.id, ...criticalTopics.map((t) => t.id)],
          message: `${why} with acks=${p.acks}: a leader failover silently drops acknowledged records`,
          fix: "acks=all, enable.idempotence=true",
        });
      }
      return out;
    },
  },
  {
    id: "kafka.ordering-key",
    doc: "A topic whose consumers rely on per-key order needs every writer to set a key, and that key must not change over time.",
    check: (m, ctx) =>
      els(m, K.topic)
        .filter((t) => ctx.props(t).ordering === "per-key")
        .flatMap((t) =>
          writersOf(m, t.id).flatMap((w): Finding[] => {
            const key = keyOf(ctx, w, t);
            if (!key)
              return [
                {
                  severity: "error",
                  rule: "kafka.ordering-key",
                  subjects: [w.id, t.id],
                  message: `${t.id} needs per-key ordering but ${w.id} writes without a key: records spread over partitions and lose their order`,
                  fix: `set key.strategy on ${w.id} (the entity id the order is about)`,
                },
              ];
            if (w.kind === K.producer && ctx.props(w)["key.stable"] === false)
              return [
                {
                  severity: "error",
                  rule: "kafka.ordering-key",
                  subjects: [w.id, t.id],
                  message: `${w.id} keys ${t.id} by ${key}, which changes over time: one entity's records land on different partitions`,
                  fix: "key by an immutable id",
                },
              ];
            return [];
          }),
        ),
  },
  {
    id: "kafka.no-dlq",
    doc: "A consumer group needs a plan for a record that always fails: a DLQ topic or an explicit poison-message strategy.",
    check: (m, ctx) =>
      els(m, K.group).flatMap((g): Finding[] => {
        const poison = ctx.props(g)["poison.strategy"];
        const dlqs = dlqsOf(m, g.id);
        if (dlqs.length > 0 || (poison !== "none" && poison !== "retry-then-dlq")) return [];
        const msg =
          poison === "retry-then-dlq"
            ? "poison.strategy=retry-then-dlq but no topic is linked as its DLQ"
            : "no DLQ and no poison-message strategy: one bad record blocks its partition forever, or is lost";
        return [{ severity: "warn", rule: "kafka.no-dlq", subjects: [g.id], message: msg, fix: `add a topic with dlq_for -> ${g.id}, or set poison.strategy` }];
      }),
  },
  {
    id: "kafka.txn-read-uncommitted",
    doc: "A transactional writer read with isolation.level=read_uncommitted: the reader also sees records from aborted transactions.",
    check: (m, ctx) => {
      const out: Finding[] = [];
      for (const w of [...els(m, K.producer), ...els(m, K.streams)]) {
        if (!isTransactional(ctx, w)) continue;
        for (const t of writesTo(m, w.id))
          for (const r of readersOf(m, t.id))
            if (r.kind === K.group && ctx.props(r)["isolation.level"] === "read_uncommitted")
              out.push({
                severity: "error",
                rule: "kafka.txn-read-uncommitted",
                subjects: [r.id, w.id, t.id],
                message: `${r.id} reads ${t.id} with read_uncommitted while ${w.id} writes it transactionally: aborted records get processed`,
                fix: `isolation.level=read_committed on ${r.id}`,
              });
      }
      return out;
    },
  },
  {
    id: "kafka.compacted-no-key",
    doc: "Compaction keeps the last record per key; a compacted topic without a key has nothing to compact on.",
    check: (m, ctx) =>
      els(m, K.topic).flatMap((t): Finding[] => {
        if (!String(ctx.props(t)["cleanup.policy"]).includes("compact")) return [];
        const keyless = writersOf(m, t.id).filter((w) => !keyOf(ctx, w, t));
        const topicKey = ctx.props(t).key;
        if (topicKey && keyless.length === 0) return [];
        if (!topicKey && writersOf(m, t.id).some((w) => keyOf(ctx, w, t)) && keyless.length === 0) return [];
        return [
          {
            severity: "error",
            rule: "kafka.compacted-no-key",
            subjects: [t.id, ...keyless.map((w) => w.id)],
            message: `compacted topic ${keyless.length ? `written without a key by ${keyless.map((w) => w.id).join(",")}` : "has no key"}: null-key records are rejected by compaction`,
            fix: "set the topic's key and every writer's key.strategy, or use cleanup.policy=delete",
          },
        ];
      }),
  },
];
