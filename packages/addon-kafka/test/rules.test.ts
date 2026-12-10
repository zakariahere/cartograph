import { type Model, type Op, type Props, Registry, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { checkOrdering, kafka } from "../src/index.ts";

const reg = new Registry([kafka]);

/** Tiny builder: every op is schema-checked like a real write, so tests cannot build an invalid model. */
const build = (...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = reg.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));

const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind: `kafka.${kind}`, name: id, props });
const link = (from: string, kind: string, to: string): Op => ({ op: "link", id: `${from}>kafka.${kind}>${to}`, kind: `kafka.${kind}`, from, to });
const topic = (id: string, props: Props = {}) => put(id, "topic", { partitions: 3, "replication.factor": 3, "min.insync.replicas": 2, ...props });

const fired = (m: Model, rule: string) => reg.validate(m).filter((f) => f.rule === rule);

describe("kafka.idle-members", () => {
  it("fires when members exceed the partitions the group reads", () => {
    const m = build(topic("orders"), put("billing", "consumer_group", { members: 4 }), link("billing", "consumes", "orders"));
    expect(fired(m, "kafka.idle-members")).toMatchObject([{ severity: "warn", subjects: ["billing", "orders"], message: expect.stringMatching(/1 member\(s\) idle/) }]);
  });
  it("counts partitions across every topic the group reads", () => {
    const m = build(topic("a"), topic("b"), put("g", "consumer_group", { members: 5 }), link("g", "consumes", "a"), link("g", "consumes", "b"));
    expect(fired(m, "kafka.idle-members")).toEqual([]);
  });
});

describe("kafka.min-isr-vs-rf", () => {
  it("fires when min.insync.replicas >= rf", () => {
    expect(fired(build(topic("t", { "replication.factor": 2, "min.insync.replicas": 2 })), "kafka.min-isr-vs-rf")).toMatchObject([
      { severity: "error", subjects: ["t"], fix: "rf=3 with min.insync.replicas=2" },
    ]);
  });
  it("stays quiet at rf=3, isr=2, and uses the default isr=1", () => {
    expect(fired(build(topic("t")), "kafka.min-isr-vs-rf")).toEqual([]);
    expect(fired(build(put("t", "topic", { partitions: 1, "replication.factor": 2 })), "kafka.min-isr-vs-rf")).toEqual([]);
  });
});

describe("kafka.critical-durability", () => {
  it("fires on a critical topic with rf < 3", () => {
    expect(fired(build(topic("t", { "replication.factor": 2, "min.insync.replicas": 1, critical: true })), "kafka.critical-durability")).toMatchObject([
      { subjects: ["t"] },
    ]);
  });
  it("fires on a critical producer with acks=1, and on any producer writing a critical topic without acks=all", () => {
    const m = build(topic("t", { critical: true }), put("iot", "producer", { acks: "1", critical: true }), put("p", "producer", { acks: "0" }), link("p", "produces", "t"));
    expect(fired(m, "kafka.critical-durability").map((f) => f.subjects)).toEqual([["iot"], ["p", "t"]]);
  });
  it("stays quiet with acks=all (the default) and rf=3", () => {
    const m = build(topic("t", { critical: true }), put("p", "producer", { critical: true }), link("p", "produces", "t"));
    expect(fired(m, "kafka.critical-durability")).toEqual([]);
  });
});

describe("kafka.ordering-key", () => {
  it("fires when an ordered topic is written without a key", () => {
    const m = build(topic("t", { ordering: "per-key" }), put("p", "producer"), link("p", "produces", "t"));
    expect(fired(m, "kafka.ordering-key")).toMatchObject([{ subjects: ["p", "t"], message: expect.stringMatching(/without a key/) }]);
  });
  it("fires when the key changes over time", () => {
    const m = build(topic("t", { ordering: "per-key" }), put("p", "producer", { "key.strategy": "email", "key.stable": false }), link("p", "produces", "t"));
    expect(fired(m, "kafka.ordering-key")).toMatchObject([{ message: expect.stringMatching(/changes over time/) }]);
  });
  it("accepts a stable producer key, or the topic's key for connectors", () => {
    const m = build(
      topic("t", { ordering: "per-key", key: "orderId" }),
      put("p", "producer", { "key.strategy": "orderId" }),
      put("c", "connector", { type: "source" }),
      link("p", "produces", "t"),
      link("c", "produces", "t"),
    );
    expect(fired(m, "kafka.ordering-key")).toEqual([]);
  });
});

describe("kafka.no-dlq", () => {
  it("fires on a group with no DLQ and no poison strategy, and on retry-then-dlq without a DLQ", () => {
    const m = build(put("a", "consumer_group"), put("b", "consumer_group", { "poison.strategy": "retry-then-dlq" }));
    expect(fired(m, "kafka.no-dlq").map((f) => f.subjects[0])).toEqual(["a", "b"]);
  });
  it("is satisfied by a dlq_for edge or an explicit strategy", () => {
    const m = build(put("a", "consumer_group"), topic("a.dlq"), link("a.dlq", "dlq_for", "a"), put("b", "consumer_group", { "poison.strategy": "stop" }));
    expect(fired(m, "kafka.no-dlq")).toEqual([]);
  });
});

describe("kafka.txn-read-uncommitted", () => {
  it("fires when a transactional producer is read with read_uncommitted", () => {
    const m = build(
      topic("pay"),
      put("svc", "producer", { "transactional.id": "pay-tx" }),
      put("g", "consumer_group"),
      link("svc", "produces", "pay"),
      link("g", "consumes", "pay"),
    );
    expect(fired(m, "kafka.txn-read-uncommitted")).toMatchObject([{ severity: "error", subjects: ["g", "svc", "pay"] }]);
  });
  it("treats an exactly-once Streams app as transactional, and is quiet with read_committed", () => {
    const m = build(
      topic("out"),
      put("s", "streams_app", { "processing.guarantee": "exactly_once_v2" }),
      put("uncommitted", "consumer_group"),
      put("committed", "consumer_group", { "isolation.level": "read_committed" }),
      link("s", "produces", "out"),
      link("uncommitted", "consumes", "out"),
      link("committed", "consumes", "out"),
    );
    expect(fired(m, "kafka.txn-read-uncommitted").map((f) => f.subjects[0])).toEqual(["uncommitted"]);
  });
});

describe("kafka.compacted-no-key", () => {
  it("fires on a compacted topic with no key", () => {
    expect(fired(build(topic("t", { "cleanup.policy": "compact" })), "kafka.compacted-no-key")).toMatchObject([{ subjects: ["t"] }]);
  });
  it("fires when a writer has no key and the topic declares none; a topic key covers keyless writers", () => {
    const m = build(topic("t", { "cleanup.policy": "compact" }), put("p", "producer"), put("q", "producer", { "key.strategy": "id" }), link("p", "produces", "t"), link("q", "produces", "t"));
    expect(fired(m, "kafka.compacted-no-key")).toMatchObject([{ subjects: ["t", "p"] }]);
    const keyed = build(topic("t", { "cleanup.policy": "compact,delete", key: "id" }), put("p", "producer"), link("p", "produces", "t"));
    expect(fired(keyed, "kafka.compacted-no-key")).toEqual([]);
  });
});

describe("schema", () => {
  it("rejects values the add-on does not allow, with the reason", () => {
    expect(reg.validateOp(emptyModel("t"), put("p", "producer", { acks: "2" }))[0]).toMatch(/^p\.acks:/);
    expect(reg.validateOp(emptyModel("t"), put("t", "topic", { partitions: 3 }))[0]).toMatch(/replication.factor/);
    expect(reg.validateOp(emptyModel("t"), put("t", "topic", { partitions: 3, "replication.factor": 3, retention: "a week" }))[0]).toMatch(/duration/);
  });
  it("only lets edges connect the right kinds", () => {
    const m = build(topic("t"), put("g", "consumer_group"));
    expect(reg.validateOp(m, link("g", "produces", "t"))[0]).toMatch(/cannot start at consumer_group/);
  });
});

describe("kafka_check_ordering", () => {
  it("gives a verdict with the writer that breaks ordering", () => {
    const m = build(
      topic("orders", { ordering: "per-key", key: "orderId" }),
      put("svc", "producer", { "key.strategy": "orderId" }),
      put("legacy", "producer", { "key.strategy": "customerEmail", "key.stable": false }),
      put("g", "consumer_group", { members: 3 }),
      topic("orders.dlq"),
      link("svc", "produces", "orders"),
      link("legacy", "produces", "orders"),
      link("g", "consumes", "orders"),
      link("orders.dlq", "dlq_for", "g"),
    );
    expect(checkOrdering(m, reg.ruleCtx, "orders")).toMatchInlineSnapshot(`
      "orders order=per-key key=orderId p=3
      verdict: BROKEN by legacy
      err  legacy key=customerEmail changes over time: one entity spans partitions
      ok   svc key=orderId
      warn g parks or skips failed records (DLQ): later records of that key overtake them
      note: adding partitions remaps keys; order breaks for keys in flight"
    `);
  });
});
