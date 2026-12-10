import { type Model, type Op, type Props, Registry, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { mongo, parseKeys, planCollection, planWith } from "../src/index.ts";

const reg = new Registry([mongo]);

const build = (...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = reg.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));

const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind: `mongo.${kind}`, name: id, props });
const link = (from: string, kind: string, to: string): Op => ({ op: "link", id: `${from}>mongo.${kind}>${to}`, kind: `mongo.${kind}`, from, to });
const fired = (m: Model, rule: string) => reg.validate(m).filter((f) => f.rule === rule);

describe("the planner (Equality, Sort, Range)", () => {
  const shape = { eq: ["partnerId", "status"], sort: parseKeys("createdAt:-1"), range: ["premium"] };

  it("serves a query fully from an index in ESR order, walked either way", () => {
    expect(planWith(shape, parseKeys("partnerId:1, status:1, createdAt:-1, premium:1"), "ix")).toMatchObject({ eqUsed: 2, sortInIndex: true, rangeUsed: 1, problems: [] });
    expect(planWith(shape, parseKeys("partnerId:1, status:1, createdAt:1"), "ix")!.sortInIndex).toBe(true);
  });

  it("notes an equality left out of an index that still narrows the scan", () => {
    expect(planWith(shape, parseKeys("partnerId:1, createdAt:-1"), "ix")).toMatchObject({ problems: [], notes: ["equality status not in the index: checked on fetched documents"] });
  });

  it("sorts in memory when a range comes before the sort", () => {
    expect(planWith(shape, parseKeys("partnerId:1, status:1, premium:1, createdAt:-1"), "ix")!.problems).toEqual([
      "range premium comes before the sort: the sort happens in memory",
    ]);
  });

  it("walks the whole range when a range comes before an equality", () => {
    const p = planWith({ eq: ["partnerId"], sort: [], range: ["createdAt"] }, parseKeys("createdAt:1, partnerId:1"), "ix")!;
    expect(p.problems[0]).toMatch(/range createdAt comes before equality partnerId/);
  });

  it("reads too much when the sort comes before an equality", () => {
    expect(planWith(shape, parseKeys("partnerId:1, createdAt:-1, status:1"), "ix")!.problems).toEqual([
      "sort createdAt comes before equality status: it reads the entries of every status and drops most",
    ]);
  });

  it("does not use an index that starts with a field the query ignores", () => {
    expect(planWith(shape, parseKeys("region:1, partnerId:1"), "ix")).toBeUndefined();
  });

  it("keeps a mixed-direction sort honest: {a:1,b:1} cannot serve a:1,b:-1", () => {
    expect(planWith({ eq: [], sort: parseKeys("a:1, b:-1"), range: [] }, parseKeys("a:1, b:1"), "ix")!.sortInIndex).toBe(false);
  });
});

const policies = (q: Props = {}, ...extra: Op[]) =>
  build(
    put("rs", "cluster"),
    put("policies", "collection", { cluster: "rs", docs: 2000000 }),
    put("by-partner", "query", { eq: "partnerId", sort: "createdAt:-1", rate: "hot", ...q }),
    link("by-partner", "reads", "policies"),
    ...extra,
  );

describe("mongo.query-no-index", () => {
  it("fires on a hot query with no usable index, and proposes the ESR index", () => {
    expect(fired(policies(), "mongo.query-no-index")).toMatchObject([
      { severity: "error", subjects: ["by-partner", "policies"], message: expect.stringMatching(/collection scan over 2000000 documents/), fix: expect.stringMatching(/\{partnerId:1, createdAt:-1\}/) },
    ]);
  });

  it("is quiet once an index serves it, and counts the implicit _id index", () => {
    expect(fired(policies({}, put("ix", "index", { keys: "partnerId:1, createdAt:-1" }), link("ix", "indexes", "policies")), "mongo.query-no-index")).toEqual([]);
    expect(fired(policies({ eq: "_id", sort: undefined as never }), "mongo.query-no-index")).toEqual([]);
  });
});

describe("mongo.esr", () => {
  it("fires when the only index sorts in memory", () => {
    const m = policies({ range: "premium" }, put("ix", "index", { keys: "partnerId:1, premium:1, createdAt:-1" }), link("ix", "indexes", "policies"));
    expect(fired(m, "mongo.esr")).toMatchObject([{ severity: "warn", subjects: ["by-partner", "ix", "policies"], message: expect.stringMatching(/sort happens in memory/) }]);
  });
});

describe("mongo.unused-index", () => {
  it("notes an index no access pattern uses, but not a unique or TTL one", () => {
    const m = policies(
      {},
      put("ix", "index", { keys: "partnerId:1, createdAt:-1" }),
      put("old", "index", { keys: "status:1" }),
      put("num", "index", { keys: "policyNumber:1", unique: true }),
      link("ix", "indexes", "policies"),
      link("old", "indexes", "policies"),
      link("num", "indexes", "policies"),
    );
    expect(fired(m, "mongo.unused-index")).toMatchObject([{ severity: "info", subjects: ["old", "policies"] }]);
  });
});

describe("embedding", () => {
  const claims = (props: Props, coll: Props = {}) =>
    build(put("policies", "collection", { "doc.kb": 4, ...coll }), put("claims", "embedded", props), link("policies", "embeds", "claims"));

  it("mongo.unbounded-array: an error when unbounded, a warning for 'many' without a cap", () => {
    expect(fired(claims({ cardinality: "unbounded" }), "mongo.unbounded-array")).toMatchObject([{ severity: "error", subjects: ["claims", "policies"] }]);
    expect(fired(claims({ cardinality: "many" }), "mongo.unbounded-array")[0]!.severity).toBe("warn");
    expect(fired(claims({ cardinality: "many", "max.items": 50 }), "mongo.unbounded-array")).toEqual([]);
  });

  it("mongo.doc-size: warns past 1 MB and refuses past 16 MB", () => {
    expect(fired(claims({ cardinality: "many", "max.items": 500, "item.kb": 3 }), "mongo.doc-size")).toMatchObject([{ severity: "warn", message: expect.stringMatching(/reaches 1\.5 MB/) }]);
    expect(fired(claims({ cardinality: "many", "max.items": 10000, "item.kb": 2 }), "mongo.doc-size")[0]!.severity).toBe("error");
    expect(fired(claims({ cardinality: "few", "item.kb": 2 }), "mongo.doc-size")).toEqual([]);
  });

  it("mongo.shared-embed: warns on embedded data updated on its own, notes plain copies", () => {
    expect(fired(claims({ "updated.separately": true }), "mongo.shared-embed")).toMatchObject([{ severity: "warn", subjects: ["claims", "policies"] }]);
    const copied = build(put("a", "collection"), put("b", "collection"), put("partner", "embedded"), link("a", "embeds", "partner"), link("b", "embeds", "partner"));
    expect(fired(copied, "mongo.shared-embed")).toMatchObject([{ severity: "info" }]);
  });
});

describe("mongo.shard-key", () => {
  const sharded = (coll: Props, q: Props = { eq: "partnerId", rate: "hot" }) =>
    build(put("sc", "cluster", { topology: "sharded" }), put("events", "collection", { cluster: "sc", ...coll }), put("q", "query", q), link("q", "reads", "events"));

  it("warns on a range shard key that only grows, and on a hot query that asks every shard", () => {
    const fs = fired(sharded({ "shard.key": "createdAt:1" }), "mongo.shard-key");
    expect(fs.map((f) => f.message)).toEqual([expect.stringMatching(/range-sharded on createdAt, which only grows/), expect.stringMatching(/hot q does not filter on the shard key/)]);
  });

  it("is quiet with a hashed or spreading key the hot query filters on, and notes an unsharded collection", () => {
    expect(fired(sharded({ "shard.key": "partnerId:hashed" }), "mongo.shard-key")).toEqual([]);
    expect(fired(sharded({}), "mongo.shard-key")).toMatchObject([{ severity: "info" }]);
  });
});

describe("mongo.durability", () => {
  it("fires on a critical collection with too few members, w=1, or an arbiter", () => {
    const m = build(put("rs", "cluster", { members: 2, arbiter: true }), put("p", "collection", { cluster: "rs", critical: true, "write.concern": "1" }));
    expect(fired(m, "mongo.durability").map((f) => f.message)).toEqual([
      expect.stringMatching(/2 data-bearing member/),
      expect.stringMatching(/w=1: a failover rolls back/),
      expect.stringMatching(/has an arbiter/),
    ]);
  });

  it("is quiet for a critical collection on three members with the majority default", () => {
    expect(fired(build(put("rs", "cluster"), put("p", "collection", { cluster: "rs", critical: true })), "mongo.durability")).toEqual([]);
  });
});

describe("mongo_plan", () => {
  it("lists each access pattern's plan and the idle indexes", () => {
    const m = policies(
      {},
      put("slow-ix", "index", { keys: "createdAt:-1" }),
      put("ttl", "index", { keys: "expiresAt:1", ttl: "30d" }),
      put("rare", "query", { eq: "status", rate: "cold" }),
      link("slow-ix", "indexes", "policies"),
      link("ttl", "indexes", "policies"),
      link("rare", "reads", "policies"),
    );
    expect(planCollection(m, reg.ruleCtx, "policies").split("\n")).toEqual([
      "policies: 2 access pattern(s), 2 index(es) + _id",
      "slow [hot] by-partner (eq partnerId; sort createdAt:-1): IXSCAN slow-ix {createdAt:-1}, but equality partnerId is not in the index: it walks the whole index and checks every document",
      "SCAN [cold] rare (eq status): COLLSCAN, no index starts with a field it uses",
      "idle ttl {expiresAt:1}: ttl 30d: expires documents",
    ]);
  });
});
