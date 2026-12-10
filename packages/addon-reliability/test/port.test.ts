import { type AddOn, type Model, type Op, type Props, Registry, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type Adapter, buildGraph, flows, reliability } from "../src/index.ts";

/**
 * Two made-up domains meeting, the way a logical add-on meets a physical one:
 * "flux" has services, message types and in-process steps; "vault" has tables. A flux service
 * saves into a vault table through an edge whose target kinds the test (the composition root) picks.
 */
const flux = (stores: readonly string[]): AddOn => ({
  id: "flux",
  doc: "Services and messages, for port tests.",
  elementTypes: [
    { kind: "flux.svc", doc: "A service.", props: z.object({ critical: z.boolean().default(false), n: z.int().optional() }) },
    { kind: "flux.msg", doc: "A message type.", props: z.object({ async: z.boolean().default(false), critical: z.boolean().default(false) }) },
  ],
  edgeTypes: [
    { kind: "flux.sends", doc: "Sends a message.", from: ["flux.svc"], to: ["flux.msg"] },
    { kind: "flux.handles", doc: "Handles a message.", from: ["flux.svc"], to: ["flux.msg"] },
    { kind: "flux.saves", doc: "Saves into a store.", from: ["flux.svc"], to: [...stores] },
    { kind: "flux.on", doc: "A message travels on a queue.", from: ["flux.msg"], to: ["vault.queue"] },
  ],
  rules: [],
});

const vault: AddOn = {
  id: "vault",
  doc: "Tables.",
  elementTypes: [
    { kind: "vault.table", doc: "A table.", props: z.object({ copies: z.int().default(1), critical: z.boolean().default(false), sync: z.boolean().default(true) }) },
    { kind: "vault.queue", doc: "A queue.", props: z.object({ keep: z.string().default("2d") }) },
  ],
  edgeTypes: [],
  rules: [
    {
      id: "vault.fragile",
      doc: "A critical table with one copy.",
      check: (m, ctx) =>
        [...m.elements.values()]
          .filter((e) => e.kind === "vault.table" && ctx.props(e).critical === true && Number(ctx.props(e).copies) < 3)
          .map((e) => ({ severity: "error" as const, rule: "vault.fragile", subjects: [e.id], message: `${e.id} is fragile` })),
    },
  ],
};

const isAsync = (m: Model, msg: string) => m.elements.get(msg)?.props.async === true;

const fluxAdapter: Adapter = {
  addon: "flux",
  nodes: { "flux.svc": "service", "flux.msg": "message" },
  edges: {
    "flux.sends": (e, m) => ({ role: isAsync(m, e.to) ? "send" : "call" }),
    "flux.handles": (e, m) => ({ role: isAsync(m, e.to) ? "receive" : "handoff", reverse: true }),
    "flux.saves": { role: "call" },
    "flux.on": { role: "send" },
  },
  facts: (t, _m, ctx) => {
    if ("from" in t) return t.kind === "flux.saves" ? { retries: 3, backoff: "exponential", source: { retries: "flux default" } } : {};
    const p = ctx.props(t);
    return { critical: p.critical === true, ...(p.n !== undefined ? { instances: Number(p.n) } : {}) };
  },
};

const vaultAdapter: Adapter = {
  addon: "vault",
  nodes: { "vault.table": "store", "vault.queue": "buffer" },
  edges: {},
  facts: (t, _m, ctx) =>
    "from" in t ? {} : t.kind === "vault.queue" ? { retention: String(ctx.props(t).keep), replicas: 3 } : { critical: ctx.props(t).critical === true, replicas: Number(ctx.props(t).copies) },
  inbound: (e, _role, m, ctx) => m.elements.get(e.to)!.kind === "vault.queue" ? {} : ({
    timeout: "none",
    retries: 1,
    idempotent: true,
    durableWrites: ctx.props(m.elements.get(e.to)!).sync === true,
    source: { timeout: "vault driver: none", retries: "vault driver: once" },
  }),
};

const make = (adapters: Adapter[]) => {
  const reg = new Registry([flux(["vault.table"]), vault, reliability(adapters)]);
  const build = (...ops: Op[]): Model =>
    ops.reduce((m, op) => {
      const errs = reg.validateOp(m, op);
      if (errs.length) throw new Error(errs.join("; "));
      return applyOp(m, op);
    }, emptyModel("t"));
  return { reg, build };
};

const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind, name: id, props });
const link = (from: string, kind: string, to: string, props: Props = {}): Op => ({ op: "link", id: `${from}>${kind}>${to}`, kind, from, to, props });

describe("message nodes and hand-offs", () => {
  const { reg, build } = make([fluxAdapter, vaultAdapter]);
  const chain = (async: boolean) =>
    build(
      put("ui", "flux.svc", { n: 2 }),
      put("Do", "flux.msg", { async }),
      put("worker", "flux.svc", { n: 2 }),
      link("ui", "flux.sends", "Do", { "reliability:timeout": "1s", "reliability:retries": 0, "reliability:circuit-breaker": true }),
      link("worker", "flux.handles", "Do"),
    );

  it("lets a flow pass through a message type to whoever handles it", () => {
    const g = buildGraph(chain(false), reg.ruleCtx, [fluxAdapter, vaultAdapter]);
    expect(flows(g).map((f) => [f.id, f.elements])).toEqual([["ui", ["ui", "Do", "worker"]]]);
  });

  it("maps the same edge kinds by what the design says: sync is a call and a hand-off, async a send and a receive", () => {
    const roles = (async: boolean) => buildGraph(chain(async), reg.ruleCtx, [fluxAdapter]).edges.map((e) => e.role);
    expect(roles(false)).toEqual(["call", "handoff"]);
    expect(roles(true)).toEqual(["send", "receive"]);
  });

  it("checks a hand-off and a message type for nothing", () => {
    const lensFindings = reg.validate(chain(false)).filter((f) => f.rule.startsWith("reliability."));
    expect(lensFindings).toEqual([]);
    const async = reg.validate(chain(true)).filter((f) => f.rule.startsWith("reliability.")).map((f) => f.rule);
    expect(async).toEqual(expect.arrayContaining(["reliability.no-failure-path", "reliability.retry-not-idempotent", "reliability.unwatched-backlog"]));
  });
});

describe("a write into another domain's store", () => {
  const save = (adapters: Adapter[], table: Props = {}, writer: Props = {}, edge: Props = {}) => {
    const { reg, build } = make(adapters);
    const m = build(
      put("api", "flux.svc", { n: 2, ...writer }),
      put("orders", "vault.table", { copies: 3, ...table }),
      link("api", "flux.saves", "orders", edge),
    );
    return { reg, m, e: buildGraph(m, reg.ruleCtx, adapters).edges[0]! };
  };

  it("takes the store's driver defaults where the writer's domain says nothing", () => {
    const { e } = save([fluxAdapter, vaultAdapter]);
    expect(e.facts).toMatchObject({ timeout: "none", retries: 3, backoff: "exponential", idempotent: true, durableWrites: true });
    expect(e.facts.source).toMatchObject({ timeout: "vault driver: none", retries: "flux default" });
  });

  it("still lets the design declare what it really does", () => {
    const { e } = save([fluxAdapter, vaultAdapter], {}, {}, { "reliability:timeout": "2s" });
    expect(e.facts.timeout).toBe("2s");
    expect(e.facts.source?.timeout).toBe("declared");
  });

  it("checks a critical store's replicas and its unreplicated writes", () => {
    const { reg, m } = save([fluxAdapter, vaultAdapter], { copies: 1, sync: false }, { critical: true });
    const subjects = reg.validate(m).filter((f) => f.rule === "reliability.not-durable").map((f) => f.subjects);
    expect(subjects).toEqual([["api", "orders", "api>flux.saves>orders"], ["orders"]]);
  });

  it("leaves the store to its own rule when its domain refines the check, even for the writer's finding", () => {
    const refined: Adapter = { ...vaultAdapter, refines: { "reliability.not-durable": { rules: ["vault.fragile"], kinds: ["vault.table"] } } };
    const { reg, m } = save([fluxAdapter, refined], { copies: 1, sync: false, critical: true });
    const rules = reg.validate(m).map((f) => f.rule);
    expect(rules).toContain("vault.fragile");
    expect(rules).not.toContain("reliability.not-durable");
  });

  it("does not ask a caller that works off a buffer for a circuit breaker", () => {
    const { reg, build } = make([fluxAdapter, vaultAdapter]);
    const m = build(
      put("ui", "flux.svc"),
      put("Evt", "flux.msg", { async: true }),
      put("projector", "flux.svc"),
      put("view", "vault.table"),
      link("ui", "flux.sends", "Evt"),
      link("projector", "flux.handles", "Evt"),
      link("projector", "flux.saves", "view"),
    );
    expect(reg.validate(m).filter((f) => f.rule === "reliability.no-circuit-breaker")).toEqual([]);
    expect(reg.validate(m).filter((f) => f.rule === "reliability.no-timeout").map((f) => f.subjects[0])).toEqual(["projector", "ui"]);
  });
});

describe("message types carried on a buffer", () => {
  const { reg, build } = make([fluxAdapter, vaultAdapter]);
  const reader = (sameQueue: boolean) =>
    build(
      put("ui", "flux.svc"),
      put("Paid", "flux.msg", { async: true, critical: true }),
      put("Noted", "flux.msg", { async: true }),
      put("q1", "vault.queue"),
      put("q2", "vault.queue"),
      put("worker", "flux.svc", { n: 2 }),
      link("ui", "flux.sends", "Paid"),
      link("ui", "flux.sends", "Noted"),
      link("Paid", "flux.on", "q1"),
      link("Noted", "flux.on", sameQueue ? "q1" : "q2"),
      link("worker", "flux.handles", "Paid"),
      link("worker", "flux.handles", "Noted"),
    );

  it("are one input when they share a buffer, two when they do not", () => {
    expect(reg.validate(reader(true)).filter((f) => f.rule === "reliability.no-bulkhead")).toEqual([]);
    expect(reg.validate(reader(false)).filter((f) => f.rule === "reliability.no-bulkhead")[0]!.message).toMatch(/critical q1 and minor q2/);
  });

  it("expire with their buffer's retention", () => {
    expect(reg.validate(reader(true)).find((f) => f.rule === "reliability.unwatched-backlog")!.message).toMatch(/past 2d of lag/);
  });

  it("do not ask for a circuit breaker on a service's own store", () => {
    const m = build(put("api", "flux.svc"), put("t", "vault.table"), link("api", "flux.saves", "t"));
    expect(reg.validate(m).filter((f) => f.rule === "reliability.no-circuit-breaker")).toEqual([]);
  });
});
