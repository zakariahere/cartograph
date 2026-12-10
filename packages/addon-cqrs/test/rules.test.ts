import { type AddOn, type Model, type Op, type Props, Registry, applyOp, emptyModel } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { cqrs, traceCommand } from "../src/index.ts";

/** Stand-ins for the physical add-ons, so the bridges are tested without importing any. */
const physical: AddOn = {
  id: "phys",
  doc: "A channel and a store.",
  elementTypes: [
    { kind: "phys.channel", doc: "A channel.", props: z.object({}) },
    { kind: "phys.store", doc: "A store.", props: z.object({}) },
  ],
  edgeTypes: [],
  rules: [],
};

const reg = new Registry([cqrs({ channels: ["phys.channel"], stores: ["phys.store"] }), physical]);

const build = (...ops: Op[]): Model =>
  ops.reduce((m, op) => {
    const errs = reg.validateOp(m, op);
    if (errs.length) throw new Error(errs.join("; "));
    return applyOp(m, op);
  }, emptyModel("t"));

const kindOf = (k: string) => (k.includes(".") ? k : `cqrs.${k}`);
const put = (id: string, kind: string, props: Props = {}): Op => ({ op: "put", id, kind: kindOf(kind), name: id, props });
const link = (from: string, kind: string, to: string): Op => ({ op: "link", id: `${from}>cqrs.${kind}>${to}`, kind: `cqrs.${kind}`, from, to });
const fired = (m: Model, rule: string) => reg.validate(m).filter((f) => f.rule === rule);

/** Partner binds a policy; the policy is saved and its event published; a read model and a saga follow. */
const bind = (over: { cmd?: Props; agg?: Props; evt?: Props; proj?: Props; query?: Props; saga?: Props; partner?: Props } = {}, ...extra: Op[]) =>
  build(
    put("partner", "actor", { external: true, ...over.partner }),
    put("BindPolicy", "command", over.cmd),
    put("policy", "aggregate", { concurrency: "optimistic", ...over.agg }),
    put("PolicyIssued", "event", over.evt),
    put("summary", "projection", { idempotent: true, ...over.proj }),
    put("GetPolicy", "query", over.query),
    link("partner", "issues", "BindPolicy"),
    link("policy", "handles", "BindPolicy"),
    link("policy", "emits", "PolicyIssued"),
    link("summary", "projects", "PolicyIssued"),
    link("summary", "serves", "GetPolicy"),
    link("partner", "asks", "GetPolicy"),
    ...extra,
  );

describe("the bridges", () => {
  it("reach exactly the kinds the composition root gave", () => {
    const m = bind({}, put("events", "phys.channel"), put("db", "phys.store"));
    expect(reg.validateOp(m, { op: "link", id: "x", kind: "cqrs.published_on", from: "PolicyIssued", to: "events" })).toEqual([]);
    expect(reg.validateOp(m, { op: "link", id: "y", kind: "cqrs.stored_in", from: "summary", to: "db" })).toEqual([]);
    expect(reg.validateOp(m, { op: "link", id: "z", kind: "cqrs.stored_in", from: "summary", to: "events" })[0]).toMatch(/cannot end at channel "events"/);
  });

  it("are left out when nothing is given", () => {
    expect(new Registry([cqrs()]).edgeKinds).not.toContain("cqrs.published_on");
  });

  it("refuse a query answered by the write model", () => {
    const m = bind();
    expect(reg.validateOp(m, { op: "link", id: "q", kind: "cqrs.serves", from: "policy", to: "GetPolicy" })[0]).toMatch(/serves cannot start at aggregate/);
  });
});

describe("a clean design", () => {
  it("raises nothing", () => {
    expect(reg.validate(bind({ cmd: { "idempotency.key": "quoteId" }, agg: { instances: 2 } }))).toEqual([]);
  });
});

describe("cqrs.command-handler", () => {
  it("fires with no handler and with two", () => {
    expect(fired(build(put("Do", "command")), "cqrs.command-handler")[0]!.message).toMatch(/nobody handles Do/);
    const two = bind({}, put("other", "aggregate", { concurrency: "optimistic" }), link("other", "handles", "BindPolicy"));
    expect(fired(two, "cqrs.command-handler")).toMatchObject([{ severity: "error", subjects: ["BindPolicy", "other", "policy"] }]);
  });
});

describe("cqrs.event-owner", () => {
  it("fires on an orphan event (warn) and a shared one (error)", () => {
    expect(fired(build(put("Happened", "event")), "cqrs.event-owner")).toMatchObject([{ severity: "warn" }]);
    const shared = bind({}, put("other", "aggregate", { concurrency: "optimistic" }), link("other", "emits", "PolicyIssued"));
    expect(fired(shared, "cqrs.event-owner")).toMatchObject([{ severity: "error", subjects: ["PolicyIssued", "other", "policy"] }]);
  });
});

describe("cqrs.dual-write", () => {
  const dual = (evt: Props) =>
    bind({ evt }, put("events", "phys.channel"), put("db", "phys.store"), link("PolicyIssued", "published_on", "events"), link("policy", "stored_in", "db"));

  it("fires on a direct publish next to a saved state", () => {
    expect(fired(dual({ publication: "direct" }), "cqrs.dual-write")).toMatchObject([
      { severity: "error", subjects: ["PolicyIssued", "policy", "db", "events"], message: expect.stringMatching(/publishes as a second write/) },
    ]);
  });

  it("warns when the design does not say, and is quiet with an outbox or CDC", () => {
    expect(fired(dual({}), "cqrs.dual-write")[0]!.severity).toBe("warn");
    expect(fired(dual({ publication: "outbox" }), "cqrs.dual-write")).toEqual([]);
    expect(fired(dual({ publication: "cdc" }), "cqrs.dual-write")).toEqual([]);
  });
});

describe("cqrs.read-your-writes", () => {
  it("fires when the writer reads back through an eventual read model, and names the writer", () => {
    expect(fired(bind({ query: { consistency: "read-your-writes" } }), "cqrs.read-your-writes")).toMatchObject([
      { severity: "error", subjects: ["GetPolicy", "summary", "partner"], message: expect.stringMatching(/partner writes, reads back at once/) },
    ]);
  });

  it("is quiet when the read model is updated in the command's transaction", () => {
    expect(fired(bind({ query: { consistency: "read-your-writes" }, proj: { consistency: "same-transaction" } }), "cqrs.read-your-writes")).toEqual([]);
  });
});

describe("cqrs.idempotent-handlers", () => {
  it("fires on a projection that is not idempotent, as an error when it is critical", () => {
    expect(fired(bind({ proj: { idempotent: false } }), "cqrs.idempotent-handlers")).toMatchObject([{ severity: "warn", subjects: ["summary", "PolicyIssued"] }]);
    expect(fired(bind({ proj: { idempotent: false }, evt: { critical: true } }), "cqrs.idempotent-handlers")[0]!.severity).toBe("error");
  });

  it("fires on a process manager that is not idempotent", () => {
    const m = bind({}, put("saga", "process_manager"), link("saga", "reacts_to", "PolicyIssued"));
    expect(fired(m, "cqrs.idempotent-handlers")[0]!.message).toMatch(/saga reacts to PolicyIssued .* issues its commands again/);
  });
});

describe("cqrs.command-idempotency", () => {
  it("fires when an external caller sends a command without a key", () => {
    expect(fired(bind(), "cqrs.command-idempotency")[0]!.message).toMatch(/partner sends BindPolicy without an idempotency key/);
  });

  it("fires on a queued command without a key, even from inside", () => {
    expect(fired(bind({ cmd: { transport: "async" }, partner: { external: false } }), "cqrs.command-idempotency")[0]!.message).toMatch(/queued/);
  });

  it("is quiet for an internal sync caller", () => {
    expect(fired(bind({ partner: { external: false } }), "cqrs.command-idempotency")).toEqual([]);
  });
});

describe("cqrs.aggregate-concurrency", () => {
  it("is an error with several instances and no control, a warning when the count is unknown", () => {
    expect(fired(bind({ agg: { concurrency: "none", instances: 3 } }), "cqrs.aggregate-concurrency")).toMatchObject([{ severity: "error", subjects: ["policy"] }]);
    expect(fired(bind({ agg: { concurrency: "none" } }), "cqrs.aggregate-concurrency")[0]!.severity).toBe("warn");
    expect(fired(bind({ agg: { concurrency: "none", instances: 1 } }), "cqrs.aggregate-concurrency")).toEqual([]);
  });
});

describe("process managers", () => {
  const saga = (props: Props = {}) =>
    bind(
      {},
      put("premium", "aggregate", { concurrency: "optimistic" }),
      put("Collect", "command", { "idempotency.key": "policyId" }),
      put("Collected", "event"),
      put("saga", "process_manager", { idempotent: true, ...props }),
      link("saga", "reacts_to", "PolicyIssued"),
      link("saga", "issues", "Collect"),
      link("premium", "handles", "Collect"),
      link("premium", "emits", "Collected"),
      link("saga", "reacts_to", "Collected"),
    );

  it("cqrs.saga-compensation: spans two aggregates without undoing", () => {
    expect(fired(saga(), "cqrs.saga-compensation")).toMatchObject([{ severity: "warn", subjects: ["saga", "policy", "premium"] }]);
    expect(fired(saga({ compensates: true }), "cqrs.saga-compensation")).toEqual([]);
  });

  it("cqrs.saga-deadline: waits for the outcome of its own command with no deadline", () => {
    expect(fired(saga(), "cqrs.saga-deadline")).toMatchObject([{ subjects: ["saga", "Collected"] }]);
    expect(fired(saga({ deadline: "24h" }), "cqrs.saga-deadline")).toEqual([]);
  });

  it("cqrs.trace follows the command through the saga into the next one", () => {
    const m = saga();
    const out = traceCommand(m, reg.ruleCtx, "BindPolicy", reg.validate(m));
    expect(out).toMatch(/^trace BindPolicy issued by partner$/m);
    expect(out).toMatch(/caller gets the outcome here/);
    expect(out).toMatch(/~ eventual from here/);
    expect(out).toMatch(/-> saga reacts \(compensates=false, deadline=none\)/);
    expect(out).toMatch(/issues Collect sync, idem=policyId/);
    expect(out).toMatch(/W cqrs\.saga-compensation saga spans policy, premium/);
  });
});

describe("cqrs.unheard-event", () => {
  it("is a note on an event nobody listens to", () => {
    expect(fired(build(put("a", "aggregate"), put("E", "event"), link("a", "emits", "E")), "cqrs.unheard-event")).toMatchObject([{ severity: "info" }]);
  });
});

describe("which command causes which event", () => {
  const lifecycle = () =>
    bind(
      { cmd: { "idempotency.key": "quoteId" } },
      put("Cancel", "command", { "idempotency.key": "policyId" }),
      put("Cancelled", "event"),
      put("ops", "actor"),
      link("ops", "issues", "Cancel"),
      link("policy", "handles", "Cancel"),
      { op: "link", id: "policy>cqrs.emits>Cancelled", kind: "cqrs.emits", from: "policy", to: "Cancelled", props: { on: "Cancel" } },
      { op: "set", id: "policy>cqrs.emits>PolicyIssued", key: "on", value: "BindPolicy" },
    );

  it("lets the trace follow only the events a command causes", () => {
    const m = lifecycle();
    const out = traceCommand(m, reg.ruleCtx, "Cancel");
    expect(out).toMatch(/=> Cancelled/);
    expect(out).not.toMatch(/PolicyIssued/);
  });

  it("refuses an emits edge that names something other than commands", () => {
    expect(reg.validateOp(lifecycle(), { op: "set", id: "policy>cqrs.emits>Cancelled", key: "on", value: "not a list!" })[0]).toMatch(/command ids/);
  });
});
