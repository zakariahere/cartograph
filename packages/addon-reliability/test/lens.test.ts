import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AddOn, type Model, type Op, type Props, Registry, Workspace, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type Adapter, buildGraph, flows, reliability } from "../src/index.ts";

/**
 * A made-up domain, so these tests prove the lens works on any add-on that ships an adapter.
 * Services call each other, put messages on queues, take them off and park the bad ones.
 */
const toy: AddOn = {
  id: "toy",
  doc: "Services and queues, for lens tests.",
  elementTypes: [
    { kind: "toy.svc", doc: "A service.", props: z.object({ n: z.int().min(1).optional(), critical: z.boolean().default(false), "on.error": z.enum(["none", "park"]).default("none") }) },
    { kind: "toy.queue", doc: "A queue.", props: z.object({ copies: z.int().min(1).default(1), keep: z.string().optional(), critical: z.boolean().default(false) }) },
    { kind: "toy.db", doc: "Not mapped by the adapter.", props: z.object({}) },
  ],
  edgeTypes: [
    { kind: "toy.calls", doc: "Sync call.", from: ["toy.svc"], to: ["toy.svc"] },
    { kind: "toy.puts", doc: "Writes a queue.", from: ["toy.svc"], to: ["toy.queue"] },
    { kind: "toy.takes", doc: "Reads a queue.", from: ["toy.svc"], to: ["toy.queue"] },
    { kind: "toy.parks", doc: "Dead letters.", from: ["toy.queue"], to: ["toy.svc"] },
  ],
  rules: [
    {
      id: "toy.no-park",
      doc: "A taker with on.error=none and no parking queue.",
      check: (m, ctx) =>
        [...m.elements.values()]
          .filter((e) => e.kind === "toy.svc" && ctx.props(e)["on.error"] === "none")
          .filter((e) => [...m.edges.values()].some((x) => x.kind === "toy.takes" && x.from === e.id))
          .filter((e) => ![...m.edges.values()].some((x) => x.kind === "toy.parks" && x.to === e.id))
          .map((e) => ({ severity: "warn" as const, rule: "toy.no-park", subjects: [e.id], message: `${e.id} cannot park bad messages` })),
    },
  ],
};

const toyAdapter: Adapter = {
  addon: "toy",
  nodes: { "toy.svc": "service", "toy.queue": "buffer" },
  edges: { "toy.calls": { role: "call" }, "toy.puts": { role: "send" }, "toy.takes": { role: "receive", reverse: true }, "toy.parks": { role: "dead-letter", reverse: true } },
  facts: (t, _m, ctx) => {
    if (!("from" in t)) {
      const p = ctx.props(t);
      if (t.kind === "toy.svc") return { critical: p.critical === true, ...(p.n !== undefined ? { instances: Number(p.n) } : {}) };
      return { critical: p.critical === true, replicas: Number(p.copies), ...(p.keep ? { retention: String(p.keep) } : {}) };
    }
    if (t.kind === "toy.puts") return { timeout: "30s", retries: 3, backoff: "exponential", idempotent: true, durableWrites: true, source: { timeout: "toy default" } };
    return {};
  },
  refines: { "reliability.no-failure-path": { rules: ["toy.no-park"], kinds: ["toy.svc"] } },
};

const lens = reliability([toyAdapter]);
const reg = new Registry([toy, lens]);

const build = (...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = reg.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));
const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind: `toy.${kind}`, name: id, props });
const link = (from: string, kind: string, to: string, props: Props = {}): Op => ({ op: "link", id: `${from}>toy.${kind}>${to}`, kind: `toy.${kind}`, from, to, props });
const fired = (m: Model, rule: string) => reg.validate(m).filter((f) => f.rule === rule);

describe("the reliability facet", () => {
  it("goes on every kind an adapter maps, and nowhere else", () => {
    const m = build(put("a", "svc"), put("b", "svc"), put("d", "db"));
    expect(reg.validateOp(m, link("a", "calls", "b", { "reliability:timeout": "2s", "reliability:retries": 2 }))).toEqual([]);
    expect(reg.validateOp(m, { op: "set", id: "a", key: "reliability:instances", value: 3 })).toEqual([]);
    expect(reg.validateOp(m, { op: "set", id: "d", key: "reliability:instances", value: 3 })[0]).toMatch(/do not apply to db/);
    expect(reg.validateOp(m, { op: "set", id: "a", key: "reliability:timeout", value: "soon" })[0]).toMatch(/a\.reliability:timeout: use a duration/);
  });

  it("overrides what the domain implies", () => {
    const m = build(put("a", "svc"), put("q", "queue"), link("a", "puts", "q", { "reliability:timeout": "5s" }));
    const e = buildGraph(m, reg.ruleCtx, [toyAdapter]).edges[0]!;
    expect(e.facts.timeout).toBe("5s");
    expect(e.facts.source?.timeout).toBe("declared");
    expect(e.facts.retries).toBe(3);
  });
});

describe("checks on calls", () => {
  const calls = (props: Props = {}, critical = true) => build(put("web", "svc", { critical }), put("price", "svc"), link("web", "calls", "price", props));

  it("flags a bare call: no timeout, no retry policy, no breaker", () => {
    const m = calls();
    expect(fired(m, "reliability.no-timeout")).toMatchObject([{ severity: "warn", subjects: ["web", "price", "web>toy.calls>price"] }]);
    expect(fired(m, "reliability.no-retry-policy")).toHaveLength(1);
    expect(fired(m, "reliability.no-circuit-breaker")).toMatchObject([{ message: expect.stringMatching(/price down means web down/) }]);
  });

  it("is quieter (info) when nothing on the call is critical", () => {
    expect(fired(calls({}, false), "reliability.no-timeout")[0]!.severity).toBe("info");
  });

  it("flags retries without backoff and without idempotency", () => {
    const m = calls({ "reliability:timeout": "1s", "reliability:retries": 3 });
    expect(fired(m, "reliability.no-timeout")).toEqual([]);
    expect(fired(m, "reliability.retry-no-backoff")[0]!.message).toMatch(/retries 3x against price with no backoff/);
    expect(fired(m, "reliability.retry-not-idempotent")[0]!.message).toMatch(/writes twice/);
  });

  it("is satisfied by a fully declared call", () => {
    const m = calls({ "reliability:timeout": "1s", "reliability:retries": 2, "reliability:backoff": "exponential", "reliability:idempotent": true, "reliability:circuit-breaker": true });
    expect(reg.validate(m).filter((f) => f.rule.startsWith("reliability.") && f.subjects.includes("web>toy.calls>price"))).toEqual([]);
  });
});

describe("checks on messaging", () => {
  const pipeline = (...extra: Op[]) =>
    build(
      put("api", "svc", { n: 3 }),
      put("orders", "queue", { copies: 3, keep: "3d", critical: true }),
      put("worker", "svc", { n: 2 }),
      link("api", "puts", "orders"),
      link("worker", "takes", "orders"),
      ...extra,
    );

  it("asks for idempotent processing of at-least-once deliveries, and a lag alarm", () => {
    const m = pipeline();
    expect(fired(m, "reliability.retry-not-idempotent")).toMatchObject([{ severity: "warn", subjects: ["worker", "orders", "worker>toy.takes>orders"] }]);
    expect(fired(m, "reliability.unwatched-backlog")[0]!.message).toMatch(/past 3d of lag, messages expire unread/);
  });

  it("leaves the failure path to the domain rule that refines it", () => {
    const m = pipeline();
    expect(fired(m, "reliability.no-failure-path")).toEqual([]);
    expect(fired(m, "toy.no-park")).toHaveLength(1);
  });

  it("flags a service mixing critical and minor inputs without a bulkhead", () => {
    const extra = [put("logs", "queue", { copies: 3 }), link("worker", "takes", "logs")];
    expect(fired(pipeline(...extra), "reliability.no-bulkhead")[0]!.message).toMatch(/critical orders and minor logs/);
    expect(fired(pipeline(...extra, { op: "set", id: "worker", key: "reliability:bulkhead", value: true }), "reliability.no-bulkhead")).toEqual([]);
  });

  it("flags single points of failure and buffers that cannot lose a node", () => {
    const m = build(put("api", "svc", { n: 1 }), put("q", "queue", { critical: true, copies: 2 }), link("api", "puts", "q"));
    expect(fired(m, "reliability.single-instance")).toMatchObject([{ severity: "warn", subjects: ["api"] }]);
    expect(fired(m, "reliability.not-durable")).toMatchObject([{ severity: "error", subjects: ["q"] }]);
  });
});

describe("flows and scores", () => {
  const shop = () =>
    build(
      put("web", "svc", { n: 2 }),
      put("pay", "svc", { n: 2, critical: true }),
      put("q", "queue", { copies: 3, keep: "7d" }),
      put("worker", "svc", { n: 2, "on.error": "park" }),
      put("dlq", "queue", { copies: 3 }),
      put("lonely", "svc"),
      link("web", "calls", "pay"),
      link("pay", "puts", "q"),
      link("worker", "takes", "q"),
      link("dlq", "parks", "worker"),
    );

  it("starts a flow at each service that sends or calls and receives nothing", () => {
    const fs = flows(buildGraph(shop(), reg.ruleCtx, [toyAdapter]));
    expect(fs.map((f) => f.id)).toEqual(["web"]);
    expect(fs[0]!.elements).toEqual(["web", "pay", "q", "worker", "dlq"]);
    expect(fs[0]!.critical).toBe(true);
  });

  it("grades the flow against the practices and explains the failures", () => {
    const [card] = reg.overlays(shop()).find((o) => o.addon === "reliability")!.scorecards;
    const byRef = Object.fromEntries(card!.items.map((i) => [i.ref, i.status]));
    expect(byRef).toMatchObject({ "REL05-BP05": "fail", "REL05-BP01": "fail", REL05: "pass", REL10: "n/a", REL11: "pass" });
    expect(card!.grade).toBe("D");
    expect(card!.score).toBeCloseTo(4 / 7);
  });

  it("lifts the grade as the design declares its resilience", () => {
    const fixed = [
      { op: "set", id: "web>toy.calls>pay", key: "reliability:timeout", value: "800ms" },
      { op: "set", id: "web>toy.calls>pay", key: "reliability:retries", value: 2 },
      { op: "set", id: "web>toy.calls>pay", key: "reliability:backoff", value: "exponential" },
      { op: "set", id: "web>toy.calls>pay", key: "reliability:idempotent", value: true },
      { op: "set", id: "web>toy.calls>pay", key: "reliability:circuit-breaker", value: true },
      { op: "set", id: "worker>toy.takes>q", key: "reliability:idempotent", value: true },
      { op: "set", id: "worker>toy.takes>q", key: "reliability:max-lag", value: "5m" },
    ] as const;
    const m = fixed.reduce((acc, op) => applyOp(acc, op), shop());
    const [card] = reg.overlays(m).find((o) => o.addon === "reliability")!.scorecards;
    expect(card!.items.filter((i) => i.status === "fail")).toEqual([]);
    expect(card!.grade).toBe("A");
  });

  it("badges each edge with what protects it and what is missing", () => {
    const o = reg.overlays(shop()).find((x) => x.addon === "reliability")!;
    expect(o.badges["web>toy.calls>pay"]!.map((b) => b.text)).toEqual(["no timeout"]);
    expect(o.badges["pay>toy.puts>q"]!.map((b) => b.text)).toEqual(["timeout 30s", "retry 3× exp", "idem"]);
    expect(o.badges["pay>toy.puts>q"]![0]!.title).toBe("timeout (toy default)");
    expect(o.badges["worker>toy.takes>q"]!.map((b) => b.text)).toEqual(["≥1×", "not idem"]);
  });

  it("answers reliability_score worst flow first, through the workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "cartograph-"));
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["toy", "reliability"] }));
    const ws = await Workspace.open(root, [toy, lens]);
    const ops: Op[] = [];
    let m = emptyModel("s");
    for (const [id, el] of shop().elements) ops.push({ op: "put", id, kind: el.kind, name: el.name, props: el.props });
    for (const [id, e] of shop().edges) ops.push({ op: "link", id, kind: e.kind, from: e.from, to: e.to, props: e.props });
    for (const op of ops) m = applyOp(m, op);
    expect((await ws.commit("s", ops, "t")).ok).toBe(true);
    const tool = ws.registry.tools.find((t) => t.name === "reliability_score")!;
    const out = await tool.run({}, { workspace: ws, author: "t" });
    expect(out.text.split("\n").slice(0, 3)).toEqual([
      "1 flow(s), worst first",
      "D web \"web (critical)\" 4/7",
      expect.stringMatching(/^ {2}FAIL REL05-BP05 Client timeouts: web calls pay with no timeout/),
    ]);
    await expect(tool.run({ flow: "nope" }, { workspace: ws, author: "t" })).rejects.toThrow(/no flow starts at "nope"/);
  });
});

describe("the lens is domain-free", () => {
  it("no lens source names a domain add-on", () => {
    const dir = join(import.meta.dirname, "../src");
    for (const f of readdirSync(dir)) expect(readFileSync(join(dir, f), "utf8"), f).not.toMatch(/kafka|mongo|cqrs|@cartograph\/addon-/i);
  });

  it("does nothing without adapters", () => {
    const bare = new Registry([toy, reliability([])]);
    const m = build(put("web", "svc"), put("pay", "svc"), link("web", "calls", "pay"));
    expect(bare.validate(m).filter((f) => f.rule.startsWith("reliability."))).toEqual([]);
    expect(bare.overlays(m)[0]!.scorecards).toEqual([]);
  });
});
