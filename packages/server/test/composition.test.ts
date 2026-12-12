import { buildGraph, flows } from "@cartograph/addon-reliability";
import { cqrsReliability } from "@cartograph/addon-cqrs";
import { kafkaReliability } from "@cartograph/addon-kafka";
import { mongoReliability } from "@cartograph/addon-mongo";
import { type Model, type Op, type Props, Registry, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { repoAddOns } from "./compose.ts";

/** The composition root is where domains meet: these tests check the seams, not each add-on. */
const AVAILABLE_ADDONS = await repoAddOns();
const reg = new Registry(AVAILABLE_ADDONS);
const adapters = [kafkaReliability, mongoReliability, cqrsReliability];

const build = (...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = reg.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));
const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind, name: id, props });
const link = (from: string, kind: string, to: string, props: Props = {}): Op => ({ op: "link", id: `${from}>${kind}>${to}`, kind, from, to, props });

const insurance = (over: { evt?: Props; coll?: Props; rs?: Props } = {}) =>
  build(
    put("rs", "mongo.cluster", over.rs),
    put("summaries", "mongo.collection", { cluster: "rs", ...over.coll }),
    put("policy.events", "kafka.topic", { partitions: 6, "replication.factor": 3, "min.insync.replicas": 2 }),
    put("checkout", "cqrs.actor", { external: true }),
    put("Bind", "cqrs.command", { "idempotency.key": "quoteId" }),
    put("policy", "cqrs.aggregate", { concurrency: "optimistic", instances: 2 }),
    put("Issued", "cqrs.event", { publication: "outbox", ...over.evt }),
    put("summary", "cqrs.projection", { idempotent: true, poison: "park", instances: 2 }),
    link("checkout", "cqrs.issues", "Bind"),
    link("policy", "cqrs.handles", "Bind"),
    link("policy", "cqrs.emits", "Issued"),
    link("Issued", "cqrs.published_on", "policy.events"),
    link("summary", "cqrs.projects", "Issued"),
    link("summary", "cqrs.stored_in", "summaries"),
  );

describe("CQRS meets Kafka and MongoDB", () => {
  it("lets an event be published on a topic and a read model live in a collection", () => {
    expect(insurance().edges.size).toBe(6);
  });

  it("gives a publish into a topic Kafka's producer defaults, and a write into a collection the Mongo driver's", () => {
    const g = buildGraph(insurance(), reg.ruleCtx, adapters);
    const edge = (id: string) => g.edges.find((e) => e.edge.id === id)!;
    expect(edge("Issued>cqrs.published_on>policy.events").facts).toMatchObject({ timeout: "120s", retries: Infinity, idempotent: true, durableWrites: true });
    expect(edge("summary>cqrs.stored_in>summaries")).toMatchObject({ role: "call", facts: { timeout: "none", retries: 1, durableWrites: true } });
    expect(edge("summary>cqrs.stored_in>summaries").facts.source?.timeout).toMatch(/socketTimeoutMS=0/);
  });

  it("follows one flow from the partner through the aggregate, the topic and the read model into the collection", () => {
    const [flow] = flows(buildGraph(insurance(), reg.ruleCtx, adapters));
    expect(flow!.elements).toEqual(["checkout", "Bind", "policy", "Issued", "policy.events", "summary", "summaries"]);
  });

  it("flags the driver's missing timeout on the write, and leaves the store's durability to Mongo's own rule", () => {
    const m = insurance({ coll: { critical: true, "write.concern": "1" } });
    const fs = reg.validate(m);
    expect(fs.filter((f) => f.rule === "reliability.no-timeout").map((f) => f.subjects[2])).toContain("summary>cqrs.stored_in>summaries");
    expect(fs.filter((f) => f.rule === "mongo.durability")).toHaveLength(1);
    expect(fs.filter((f) => f.rule === "reliability.not-durable")).toEqual([]);
  });

  it("asks CQRS, not the lens, about idempotency on its own kinds", () => {
    const m = insurance();
    const plain = applyOp(m, { op: "set", id: "summary", key: "idempotent", value: false });
    const fs = reg.validate(plain);
    expect(fs.some((f) => f.rule === "cqrs.idempotent-handlers")).toBe(true);
    expect(fs.some((f) => f.rule === "reliability.retry-not-idempotent" && f.subjects[0] === "summary")).toBe(false);
  });
});

describe("the palette of the built-in add-ons", () => {
  it("offers every element kind, each with starter props the schema accepts", () => {
    const offered = new Set(reg.palette.flatMap((p) => p.entries.map((e) => e.kind)));
    expect(AVAILABLE_ADDONS.flatMap((a) => a.elementTypes.map((t) => t.kind)).filter((k) => !offered.has(k))).toEqual([]);
    for (const p of reg.palette)
      for (const e of p.entries) expect(reg.validateOp(emptyModel("t"), put("x", e.kind, e.props ?? {})), `${e.label ?? e.kind}`).toEqual([]);
  });

  it("starts a Kafka topic as production wants it: three replicas, two in sync", () => {
    const topic = reg.palette.find((p) => p.addon === "kafka")!.entries.find((e) => e.kind === "kafka.topic")!;
    expect(topic.props).toMatchObject({ "replication.factor": 3, "min.insync.replicas": 2 });
  });
});
