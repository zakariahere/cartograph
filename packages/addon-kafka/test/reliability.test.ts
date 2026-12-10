import { reliability } from "@cartograph/addon-reliability";
import { type Model, type Op, type Props, Registry, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { kafka, kafkaReliability } from "../src/index.ts";

const reg = new Registry([kafka, reliability([kafkaReliability])]);
const ctx = reg.ruleCtx;

const build = (...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = reg.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));
const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind: `kafka.${kind}`, name: id, props });
const link = (from: string, kind: string, to: string, props: Props = {}): Op => ({ op: "link", id: `${from}>kafka.${kind}>${to}`, kind: `kafka.${kind}`, from, to, props });
const topic = (id: string, props: Props = {}) => put(id, "topic", { partitions: 3, "replication.factor": 3, "min.insync.replicas": 2, ...props });
const facts = (m: Model, id: string) => kafkaReliability.facts(m.elements.get(id) ?? m.edges.get(id)!, m, ctx);
const fired = (m: Model, rule: string) => reg.validate(m).filter((f) => f.rule === rule);

describe("Kafka seen by the reliability lens", () => {
  it("knows the producer client defaults: 120s timeout, retries until then, exponential backoff", () => {
    const m = build(topic("t"), put("p", "producer"), link("p", "produces", "t"));
    expect(facts(m, "p>kafka.produces>t")).toMatchObject({ timeout: "120s", retries: Infinity, backoff: "exponential", idempotent: true, durableWrites: true });
  });

  it("knows acks=1 turns idempotence off, whatever enable.idempotence says", () => {
    const m = build(topic("t"), put("p", "producer", { acks: "1", "enable.idempotence": true }), link("p", "produces", "t"));
    expect(facts(m, "p>kafka.produces>t")).toMatchObject({ idempotent: false, durableWrites: false, source: { idempotent: "off: acks=1" } });
    expect(fired(m, "reliability.retry-not-idempotent")[0]!.message).toMatch(/p retries until the timeout on t without idempotency/);
  });

  it("reads retention, compaction and replicas capped by the cluster's brokers", () => {
    const m = build(
      put("c", "cluster", { brokers: 2 }),
      topic("a", { cluster: "c" }),
      topic("b", { "cleanup.policy": "compact" }),
      topic("d", { retention: "3d" }),
    );
    expect(facts(m, "a")).toMatchObject({ replicas: 2, retention: "7d", source: { retention: "log.retention.hours default" } });
    expect(facts(m, "b").retention).toBe("infinite");
    expect(facts(m, "d").retention).toBe("3d");
  });

  it("maps consumer groups to services with instances, and Streams exactly-once to idempotent delivery", () => {
    const m = build(topic("t"), put("g", "consumer_group", { members: 3 }), put("s", "streams_app", { "processing.guarantee": "exactly_once_v2" }), link("g", "consumes", "t"), link("s", "consumes", "t"));
    expect(facts(m, "g").instances).toBe(3);
    expect(facts(m, "g>kafka.consumes>t").delivery).toBe("at-least-once");
    expect(facts(m, "s>kafka.consumes>t")).toMatchObject({ delivery: "exactly-once", idempotent: true });
  });

  it("does not repeat kafka.no-dlq on groups, but still asks a sink connector for a failure path", () => {
    const m = build(topic("t"), put("g", "consumer_group"), put("sink", "connector", { type: "sink" }), link("g", "consumes", "t"), link("sink", "consumes", "t"));
    expect(fired(m, "kafka.no-dlq").map((f) => f.subjects[0])).toEqual(["g"]);
    expect(fired(m, "reliability.no-failure-path").map((f) => f.subjects[0])).toEqual(["sink"]);
  });

  it("does not repeat kafka.critical-durability, and scores it under redundancy instead", () => {
    const m = build(topic("t", { critical: true, "replication.factor": 2, "min.insync.replicas": 1 }), put("p", "producer", { acks: "1" }), link("p", "produces", "t"));
    expect(fired(m, "kafka.critical-durability")).toHaveLength(2);
    expect(fired(m, "reliability.not-durable")).toEqual([]);
    const card = reg.overlays(m).find((o) => o.addon === "reliability")!.scorecards[0]!;
    expect(card.items.find((i) => i.ref === "REL11")).toMatchObject({ status: "fail", detail: expect.stringMatching(/acks=1.*\(\+1 more\)$/) });
  });

  it("takes reliability: props on Kafka's services, topics and edges, not on a cluster", () => {
    const m = build(put("c", "cluster"), topic("t"), put("g", "consumer_group"), link("g", "consumes", "t"));
    expect(reg.validateOp(m, { op: "set", id: "g>kafka.consumes>t", key: "reliability:max-lag", value: "5m" })).toEqual([]);
    expect(reg.validateOp(m, { op: "set", id: "c", key: "reliability:instances", value: 3 })[0]).toMatch(/do not apply to cluster/);
  });
});
