import type { Adapter, Delivery, FailurePath, Facts } from "@cartograph/addon-reliability";
import type { Edge, Element, Model, RuleCtx } from "@cartograph/core";
import { K } from "./kinds.ts";

/**
 * Kafka seen by the reliability lens. Kafka owns this mapping because only Kafka knows that an
 * unset `retries` means "until delivery.timeout.ms", or that acks=1 quietly turns idempotence off.
 * The lens package is a type-only import: Kafka works without the lens enabled.
 */

const CLIENT_DEFAULTS = {
  timeout: "120s",
  retries: Infinity,
  backoff: "exponential",
  source: {
    timeout: "delivery.timeout.ms default",
    retries: "retries default: until delivery.timeout.ms",
    backoff: "retry.backoff.ms 100ms to retry.backoff.max.ms 1s, Kafka clients 3.7+",
  },
} as const satisfies Facts;

const isEdge = (t: Element | Edge): t is Edge => "from" in t;

const POISON: Record<string, FailurePath> = { none: "none", skip: "skip", "retry-then-dlq": "dead-letter", stop: "stop" };

/** Replicas that survive a broker loss: the replication factor, capped by the brokers of the topic's cluster. */
const replicas = (m: Model, ctx: RuleCtx, topic: Element): number => {
  const p = ctx.props(topic);
  const rf = Number(p["replication.factor"]);
  const cluster = typeof p.cluster === "string" ? m.elements.get(p.cluster) : undefined;
  const brokers = cluster?.kind === K.cluster ? ctx.props(cluster).brokers : undefined;
  return brokers === undefined ? rf : Math.min(rf, Number(brokers));
};

const elementFacts = (m: Model, ctx: RuleCtx, el: Element): Facts => {
  const p = ctx.props(el);
  switch (el.kind) {
    case K.topic: {
      const compactOnly = p["cleanup.policy"] === "compact";
      const ret = p.retention as string | undefined;
      const retention = compactOnly || ret === "-1" || ret === "infinite" ? "infinite" : (ret ?? "7d");
      return {
        critical: p.critical === true,
        replicas: replicas(m, ctx, el),
        retention,
        source: { replicas: "replication.factor, capped by the cluster's brokers", ...(ret === undefined && !compactOnly ? { retention: "log.retention.hours default" } : {}) },
      };
    }
    case K.group:
      return {
        critical: p.critical === true,
        instances: Number(p.members),
        failurePath: POISON[String(p["poison.strategy"])] ?? "none",
        source: { instances: "members", failurePath: "poison.strategy" },
      };
    case K.producer:
    case K.streams:
      return { critical: p.critical === true };
    case K.connector:
      return { instances: Number(p.tasks), source: { instances: "tasks" } };
    default:
      return {};
  }
};

const sendFacts = (ctx: RuleCtx, writer: Element): Facts => {
  const p = ctx.props(writer);
  if (writer.kind === K.producer) {
    const all = p.acks === "all";
    // Since Kafka 3.0 idempotence needs acks=all; with acks=0|1 it is off, whatever enable.idempotence says.
    const idempotent = all && p["enable.idempotence"] === true;
    return {
      ...CLIENT_DEFAULTS,
      idempotent,
      durableWrites: all,
      source: { ...CLIENT_DEFAULTS.source, idempotent: all ? "enable.idempotence" : `off: acks=${p.acks}`, durableWrites: `acks=${p.acks}` },
    };
  }
  if (writer.kind === K.streams) {
    const eos = p["processing.guarantee"] === "exactly_once_v2";
    return { ...CLIENT_DEFAULTS, durableWrites: true, ...(eos ? { idempotent: true } : {}), source: { ...CLIENT_DEFAULTS.source, durableWrites: "acks=all default" } };
  }
  // A source connector: client defaults, but a restart replays from the last committed source offset.
  return { ...CLIENT_DEFAULTS, durableWrites: true, source: { ...CLIENT_DEFAULTS.source, durableWrites: "acks=all default" } };
};

const receiveFacts = (ctx: RuleCtx, reader: Element): Facts => {
  if (reader.kind === K.streams) {
    const eos = ctx.props(reader)["processing.guarantee"] === "exactly_once_v2";
    const delivery: Delivery = eos ? "exactly-once" : "at-least-once";
    return { delivery, ...(eos ? { idempotent: true } : {}), source: { delivery: "processing.guarantee" } };
  }
  if (reader.kind === K.group)
    return { delivery: "at-least-once", source: { delivery: `commit.strategy=${ctx.props(reader)["commit.strategy"]}: redelivered after a crash or rebalance` } };
  return { delivery: "at-least-once", source: { delivery: "Connect sink: offsets committed after put()" } };
};

export const kafkaReliability: Adapter = {
  addon: "kafka",
  nodes: {
    [K.cluster]: "infra",
    [K.topic]: "buffer",
    [K.producer]: "service",
    [K.group]: "service",
    [K.connector]: "service",
    [K.streams]: "service",
  },
  edges: {
    [K.produces]: { role: "send" },
    [K.consumes]: { role: "receive", reverse: true },
    [K.dlqFor]: { role: "dead-letter", reverse: true },
  },
  facts: (t, m, ctx) => {
    if (!isEdge(t)) return elementFacts(m, ctx, t);
    if (t.kind === K.produces) return sendFacts(ctx, m.elements.get(t.from)!);
    if (t.kind === K.consumes) return receiveFacts(ctx, m.elements.get(t.from)!);
    return {};
  },
  // Whatever another add-on draws as a send into a topic is a Kafka producer with default settings.
  inbound: (_e, role) =>
    role === "send"
      ? {
          ...CLIENT_DEFAULTS,
          idempotent: true,
          durableWrites: true,
          source: { ...CLIENT_DEFAULTS.source, idempotent: "enable.idempotence default (acks=all)", durableWrites: "acks=all default" },
        }
      : {},
  refines: {
    "reliability.no-failure-path": { rules: ["kafka.no-dlq"], kinds: [K.group] },
    "reliability.not-durable": { rules: ["kafka.critical-durability", "kafka.min-isr-vs-rf"], kinds: [K.topic, K.producer] },
  },
};
