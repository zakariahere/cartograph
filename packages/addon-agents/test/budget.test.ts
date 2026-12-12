import { Registry } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { agents, budget, budgetText } from "../src/index.ts";
import { base, build, link, put, react } from "./helpers.ts";

const reg = new Registry([agents]);
const ctx = reg.ruleCtx;
const m = (...ops: Parameters<typeof build> extends [Registry, ...infer O] ? O : never) => build(reg, ...base, ...ops);

describe("budget", () => {
  it("prices a ReAct loop at cap+1 LLM calls and ReWOO at two, whatever the steps", () => {
    const model = m(...react("loop"), put("plan", "agent", { pattern: "rewoo", "max-tool-calls": 8 }), link("plan", "uses_llm", "llm"), link("plan", "uses_tool", "lookup"));
    expect(budget(model, ctx, "loop")).toMatchObject({ llmCalls: 9, toolCalls: 8 });
    expect(budget(model, ctx, "plan")).toMatchObject({ llmCalls: 2, toolCalls: 8 });
    // ReWOO: 2 x (30s x 2 attempts) + 8 x 2s
    expect(budget(model, ctx, "plan").ms).toBe(136_000);
  });

  it("applies NAT's defaults: cap 15, one tool retry for ReAct, 60s per MCP call", () => {
    const model = m(put("gh", "mcp_server", { transport: "stdio" }), put("a", "agent", { pattern: "react", runtime: "nat" }), link("a", "uses_llm", "llm"), link("a", "uses_tool", "gh"));
    const b = budget(model, ctx, "a");
    expect(b).toMatchObject({ llmCalls: 16, toolCalls: 30, gaps: [] });
    expect(b.lines.join("\n")).toMatch(/gh: 60s \(NAT default: mcp_client tool_call_timeout = 60s\), 2 attempts/);
  });

  it("says unbounded for an uncapped loop, and unknown for a missing timeout", () => {
    expect(budget(m(...react("a", { "max-tool-calls": undefined })), ctx, "a")).toMatchObject({ llmCalls: Infinity, ms: Infinity });
    expect(budget(m(put("x", "tool", { effect: "read" }), ...react("a"), link("a", "uses_tool", "x")), ctx, "a")).toMatchObject({ ms: undefined, gaps: ["x has no timeout"] });
  });

  it("goes down through routers, reasoners and executors", () => {
    const model = m(
      put("think", "llm", { provider: "nim", thinking: true, timeout: "60s" }),
      ...react("a"),
      ...react("b", { "max-tool-calls": 2 }),
      put("router", "agent", { pattern: "router" }),
      link("router", "uses_llm", "llm"),
      link("router", "routes_to", "a"),
      link("router", "routes_to", "b"),
      put("r", "agent", { pattern: "reasoning" }),
      link("r", "uses_llm", "think"),
      link("r", "uses_tool", "router"),
      put("fan", "agent", { pattern: "parallel" }),
      link("fan", "uses_tool", "a"),
      link("fan", "uses_tool", "b"),
    );
    // router: 1 call + worst branch (a: 9 LLM, 8 tools)
    expect(budget(model, ctx, "router")).toMatchObject({ llmCalls: 10, toolCalls: 8 });
    expect(budget(model, ctx, "r")).toMatchObject({ llmCalls: 11 });
    const fan = budget(model, ctx, "fan");
    expect(fan).toMatchObject({ llmCalls: 12, toolCalls: 10 });
    expect(fan.ms).toBe(budget(model, ctx, "a").ms);
    expect(budgetText(model, ctx, "r")).toMatch(/r reasoning: 1 thinking call, then router/);
  });

  it("does not loop forever on a delegation cycle", () => {
    const model = m(...react("a"), ...react("b"), link("a", "uses_tool", "b"), link("b", "uses_tool", "a"));
    expect(budget(model, ctx, "a").gaps.join()).toMatch(/a -> b -> a/);
  });
});
