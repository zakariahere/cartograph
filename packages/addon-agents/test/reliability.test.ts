import { buildGraph, flows, reliability } from "@cartograph/addon-reliability";
import { Registry, applyOp } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { agents, agentsReliability } from "../src/index.ts";
import { build, link, put } from "./helpers.ts";

const reg = new Registry([agents, reliability([agentsReliability])]);
const ctx = reg.ruleCtx;

const design = () =>
  build(
    reg,
    put("llm", "llm", { provider: "nim", timeout: "30s", retries: 2 }),
    put("router", "agent", { pattern: "router", critical: true }),
    put("claims", "agent", { pattern: "react", runtime: "nat" }),
    put("lookup", "tool", { effect: "read" }),
    put("refund", "tool", { effect: "irreversible", timeout: "5s" }),
    put("crm", "mcp_server", { transport: "stdio" }),
    put("mem", "memory", { scope: "user" }),
    link("router", "uses_llm", "llm"),
    link("router", "routes_to", "claims"),
    link("claims", "uses_llm", "llm"),
    link("claims", "uses_tool", "lookup"),
    link("claims", "uses_tool", "refund"),
    link("claims", "uses_tool", "crm"),
    link("claims", "remembers", "mem", { mode: "read" }),
  );

describe("agents through the reliability lens", () => {
  it("follows one flow from the router through its branch to every model, tool and memory", () => {
    const [flow] = flows(buildGraph(design(), ctx, [agentsReliability]));
    expect(flow!.id).toBe("router");
    expect(flow!.elements).toEqual(expect.arrayContaining(["router", "claims", "llm", "lookup", "refund", "crm", "mem"]));
  });

  it("gives tool calls NAT's defaults and the tool's effect", () => {
    const g = buildGraph(design(), ctx, [agentsReliability]);
    const e = (id: string) => g.edges.find((x) => x.edge.id === id)!;
    expect(e("claims>agents.uses_tool>crm")).toMatchObject({ role: "call", facts: { timeout: "60s", retries: 1, idempotent: false } });
    expect(e("claims>agents.uses_tool>lookup").facts).toMatchObject({ retries: 1, idempotent: true });
    expect(e("router>agents.routes_to>claims").role).toBe("handoff");
    expect(e("claims>agents.uses_llm>llm").facts).toMatchObject({ timeout: "30s", retries: 2, idempotent: true });
  });

  it("flags a tool with no timeout, and retried writes (an MCP server is assumed to write), in lens words", () => {
    const fs = reg.validate(design());
    expect(fs.filter((f) => f.rule === "reliability.no-timeout").map((f) => f.subjects[1])).toContain("lookup");
    expect(fs.filter((f) => f.rule === "reliability.retry-not-idempotent").map((f) => f.subjects[1])).toEqual(["crm", "refund"]);
    const once = applyOp(design(), { op: "set", id: "claims", key: "tool-retries", value: 0 });
    expect(reg.validate(once).filter((f) => f.rule === "reliability.retry-not-idempotent")).toEqual([]);
  });

  it("lets a design declare a fallback on a model call with the lens facet", () => {
    const m = applyOp(design(), { op: "set", id: "claims>agents.uses_llm>llm", key: "reliability:fallback", value: "smaller model" });
    const fs = reg.validate(m).filter((f) => f.rule === "reliability.no-circuit-breaker" && f.subjects[2] === "claims>agents.uses_llm>llm");
    expect(fs).toEqual([]);
  });
});
