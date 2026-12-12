import { type AddOn, type Model, type Op, Registry } from "@cartograph/core";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { agents, agentsWith } from "../src/index.ts";
import { base, build, link, put, react } from "./helpers.ts";

/** A stand-in for the systems around the agents: commands, a read model, messages. */
const domain: AddOn = {
  id: "phys",
  doc: "test",
  elementTypes: [
    { kind: "phys.command", doc: "c", props: z.object({}) },
    { kind: "phys.view", doc: "v", props: z.object({}) },
    { kind: "phys.message", doc: "m", props: z.object({}) },
  ],
  edgeTypes: [],
  rules: [],
};
const reg = new Registry([agentsWith({ effects: ["phys.command"], reads: ["phys.view"], triggers: ["phys.message"] }), domain]);

const physical: Op[] = [
  { op: "put", id: "Refund", kind: "phys.command", name: "Refund", props: {} },
  { op: "put", id: "claims-view", kind: "phys.view", name: "claims", props: {} },
  { op: "put", id: "ClaimFiled", kind: "phys.message", name: "ClaimFiled", props: {} },
];
const m = (...ops: Op[]) => build(reg, ...base, ...physical, ...ops);
const fired = (model: Model, rule: string) => reg.validate(model).filter((f) => f.rule === rule);
const bridge = (from: string, kind: string, to: string): Op => ({ op: "link", id: `${from}>agents.${kind}>${to}`, kind: `agents.${kind}`, from, to, props: {} });

describe("bridges", () => {
  it("offers the bridge edges only for the kinds the composition root names", () => {
    const model = m(put("refund", "tool", { effect: "irreversible" }));
    expect(reg.validateOp(model, bridge("refund", "lands_as", "Refund"))).toEqual([]);
    expect(reg.validateOp(model, bridge("lookup", "reads_from", "claims-view"))).toEqual([]);
    expect(reg.validateOp(model, bridge("refund", "lands_as", "claims-view"))[0]).toMatch(/cannot end at/);
    expect(new Registry([agents]).edgeType("agents.lands_as")).toBeUndefined();
  });
});

describe("agents.redelivery", () => {
  it("fires when an agent woken by a message has no worst case, and says error when it writes", () => {
    const model = m(...react("a", { "max-tool-calls": undefined }), bridge("a", "woken_by", "ClaimFiled"));
    expect(fired(model, "agents.redelivery")).toMatchObject([{ severity: "warn", subjects: ["a", "ClaimFiled"] }]);
    const writes = m(...react("a", { "max-tool-calls": undefined }), put("refund", "tool", { effect: "write", timeout: "2s" }), link("a", "uses_tool", "refund"), bridge("a", "woken_by", "ClaimFiled"));
    expect(fired(writes, "agents.redelivery")).toMatchObject([{ severity: "error", message: expect.stringMatching(/writes included/) }]);
  });
  it("stays quiet when the worst case fits the window, or nothing wakes the agent", () => {
    expect(fired(m(...react("a", { "max-tool-calls": 2 }), bridge("a", "woken_by", "ClaimFiled")), "agents.redelivery")).toEqual([]);
    expect(fired(m(...react("a", { "max-tool-calls": undefined })), "agents.redelivery")).toEqual([]);
  });
});

describe("agents.at-least-once", () => {
  const refund = (props = {}) => [put("refund", "tool", { effect: "irreversible", timeout: "2s", ...props }), bridge("refund", "lands_as", "Refund")];
  it("fires on a write that lands as a command without a key, reached through an inner agent", () => {
    const model = m(
      ...react("a"),
      put("router", "agent", { pattern: "router" }),
      link("router", "uses_llm", "llm"),
      link("router", "routes_to", "a"),
      link("router", "routes_to", "lookup"),
      ...refund(),
      link("a", "uses_tool", "refund"),
      bridge("router", "woken_by", "ClaimFiled"),
    );
    expect(fired(model, "agents.at-least-once")).toMatchObject([{ severity: "error", subjects: ["router", "refund", "Refund"] }]);
  });
  it("accepts an idempotent tool, and ignores agents nothing wakes", () => {
    expect(fired(m(...react("a"), ...refund({ idempotent: true }), link("a", "uses_tool", "refund"), bridge("a", "woken_by", "ClaimFiled")), "agents.at-least-once")).toEqual([]);
    expect(fired(m(...react("a"), ...refund(), link("a", "uses_tool", "refund")), "agents.at-least-once")).toEqual([]);
  });
});
