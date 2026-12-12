import { type Model, type Op, Registry, applyOp } from "@cartograph/core";
import { describe, expect, it } from "vitest";
import { agents } from "../src/index.ts";
import { base, build, link, put, react } from "./helpers.ts";

const reg = new Registry([agents]);

const m = (...ops: Op[]) => build(reg, ...base, ...ops);
const fired = (model: Model, rule: string) => reg.validate(model).filter((f) => f.rule === rule);

describe("agents.unbounded-loop", () => {
  it("fires on a ReAct agent with no cap, as an error when it is critical", () => {
    expect(fired(m(...react("a", { "max-tool-calls": undefined })), "agents.unbounded-loop")).toMatchObject([{ severity: "warn", subjects: ["a"] }]);
    expect(fired(m(...react("a", { "max-tool-calls": undefined, critical: true })), "agents.unbounded-loop")).toMatchObject([{ severity: "error" }]);
  });
  it("takes NAT's default cap of 15 as a cap", () => {
    expect(fired(m(...react("a", { "max-tool-calls": undefined, runtime: "nat" })), "agents.unbounded-loop")).toEqual([]);
  });
  it("calls a cap of 50 a cap in name only, and leaves ReWOO alone", () => {
    expect(fired(m(...react("a", { "max-tool-calls": 50 })), "agents.unbounded-loop")).toMatchObject([{ message: expect.stringMatching(/51 LLM calls/) }]);
    expect(fired(m(put("p", "agent", { pattern: "rewoo" }), link("p", "uses_llm", "llm"), link("p", "uses_tool", "lookup")), "agents.unbounded-loop")).toEqual([]);
  });
});

describe("agents.pattern-shape", () => {
  it("wants a model for every pattern but the executors", () => {
    expect(fired(m(put("a", "agent", { pattern: "react", "max-tool-calls": 3 }), link("a", "uses_tool", "lookup")), "agents.pattern-shape")).toMatchObject([{ severity: "error", message: expect.stringMatching(/no model/) }]);
    expect(fired(m(put("s", "agent", { pattern: "sequential" }), ...react("x"), ...react("y"), link("s", "uses_tool", "x", { order: 1 }), link("s", "uses_tool", "y", { order: 2 })), "agents.pattern-shape")).toEqual([]);
  });
  it("wants tools for a loop, one inner agent for a reasoner, and two branches for a router", () => {
    expect(fired(m(put("a", "agent", { pattern: "react", "max-tool-calls": 3 }), link("a", "uses_llm", "llm")), "agents.pattern-shape")[0]!.message).toMatch(/no tools/);
    const reasoner = m(put("think", "llm", { provider: "nim", thinking: true }), put("r", "agent", { pattern: "reasoning" }), link("r", "uses_llm", "think"));
    expect(fired(reasoner, "agents.pattern-shape")[0]!.message).toMatch(/no agent to hand its plan to/);
    const router = m(put("r", "agent", { pattern: "router" }), link("r", "uses_llm", "llm"), ...react("a"), link("r", "routes_to", "a"));
    expect(fired(router, "agents.pattern-shape")[0]!.message).toMatch(/1 branch/);
  });
});

describe("agents.thinking-model", () => {
  it("fires when a reasoning agent plans on a model that does not think", () => {
    const model = m(put("r", "agent", { pattern: "reasoning" }), link("r", "uses_llm", "llm"), ...react("a"), link("r", "uses_tool", "a"));
    expect(fired(model, "agents.thinking-model")).toMatchObject([{ severity: "error", subjects: ["r", "llm"] }]);
  });
});

describe("agents.delegation-cycle", () => {
  it("reports a circle of agents once", () => {
    const model = m(...react("a"), ...react("b"), link("a", "uses_tool", "b"), link("b", "uses_tool", "a"));
    expect(fired(model, "agents.delegation-cycle")).toMatchObject([{ severity: "error", message: "a -> b -> a: the agents call each other in a circle" }]);
  });
});

describe("agents.tool-overload", () => {
  it("counts an MCP server's tools", () => {
    expect(fired(m(...react("a"), put("gh", "mcp_server", { transport: "stdio", "tool-count": 40 }), link("a", "uses_tool", "gh")), "agents.tool-overload")[0]!.message).toMatch(/41 tools/);
  });
});

describe("agents.memory-scope", () => {
  it("fires on memory with no scope, and on global memory behind a multi-user agent", () => {
    expect(fired(m(...react("a"), put("mem", "memory"), link("a", "remembers", "mem")), "agents.memory-scope")).toMatchObject([{ severity: "error", message: expect.stringMatching(/no scope/) }]);
    expect(fired(m(...react("a"), put("mem", "memory", { scope: "global" }), link("a", "remembers", "mem")), "agents.memory-scope")[0]!.message).toMatch(/the next one can be told/);
  });
  it("lets a single-user agent share its memory, and wants a retention on personal data", () => {
    expect(fired(m(...react("a", { users: "single" }), put("mem", "memory", { scope: "agent" }), link("a", "remembers", "mem")), "agents.memory-scope")).toEqual([]);
    expect(fired(m(...react("a"), put("mem", "memory", { scope: "user", pii: true }), link("a", "remembers", "mem")), "agents.memory-scope")[0]!.message).toMatch(/no retention/);
  });
});

describe("agents.remote-no-auth", () => {
  it("fires on an A2A agent or a networked MCP server with no auth, softer on loopback", () => {
    const model = m(...react("a"), put("partner", "remote_agent", { url: "https://repairs.example.com" }), put("local", "mcp_server", { url: "http://127.0.0.1:9000/mcp" }), link("a", "uses_tool", "partner"), link("a", "uses_tool", "local"));
    expect(fired(model, "agents.remote-no-auth").map((f) => [f.subjects[0], f.severity])).toEqual([
      ["partner", "error"],
      ["local", "warn"],
    ]);
  });
  it("leaves stdio MCP servers and authenticated remotes alone", () => {
    const model = m(...react("a"), put("fs", "mcp_server", { transport: "stdio" }), put("p", "remote_agent"), put("oa", "auth", { type: "oauth2", pkce: true }), link("p", "auth_via", "oa"), link("a", "uses_tool", "fs"), link("a", "uses_tool", "p"));
    expect(fired(model, "agents.remote-no-auth")).toEqual([]);
  });
});

describe("agents.oauth-pkce and agents.confused-deputy", () => {
  it("wants PKCE, and per-user identity when a multi-user agent writes through a remote", () => {
    const model = m(...react("a"), put("p", "remote_agent"), put("oa", "auth", { type: "oauth2" }), link("p", "auth_via", "oa"), link("a", "uses_tool", "p"));
    expect(fired(model, "agents.oauth-pkce")).toHaveLength(1);
    expect(fired(model, "agents.confused-deputy")).toMatchObject([{ subjects: ["p", "a"], message: expect.stringMatching(/one shared credential/) }]);
    const fixed = applyOp(model, { op: "set", id: "oa", key: "per-user", value: true });
    expect(fired(fixed, "agents.confused-deputy")).toEqual([]);
  });
});

describe("agents.irreversible-needs-approval", () => {
  it("fires when an autonomous agent can call an irreversible tool unapproved", () => {
    const model = m(...react("a"), put("refund", "tool", { effect: "irreversible", timeout: "5s" }), link("a", "uses_tool", "refund"));
    expect(fired(model, "agents.irreversible-needs-approval")).toMatchObject([{ severity: "error", subjects: ["a", "refund"] }]);
    expect(fired(applyOp(model, { op: "set", id: "a", key: "approval", value: "writes" }), "agents.irreversible-needs-approval")).toEqual([]);
  });
  it("lets a fixed sequential step call it", () => {
    const model = m(put("refund", "tool", { effect: "irreversible" }), put("s", "agent", { pattern: "sequential" }), link("s", "uses_tool", "lookup", { order: 1 }), link("s", "uses_tool", "refund", { order: 2 }));
    expect(fired(model, "agents.irreversible-needs-approval")).toEqual([]);
  });
});

describe("agents.no-evals, agents.no-tracing, agents.self-judge", () => {
  it("asks top-level agents only, and spots a judge on the agent's own model", () => {
    const model = m(...react("top", { critical: true }), ...react("inner"), link("top", "uses_tool", "inner"), put("ev", "evaluator", { method: "llm-judge" }), link("ev", "uses_llm", "llm"));
    expect(fired(model, "agents.no-evals")).toMatchObject([{ severity: "warn", subjects: ["top"] }]);
    expect(fired(model, "agents.no-tracing")).toMatchObject([{ subjects: ["top"] }]);
    const judged = applyOp(model, { op: "link", id: "ev>top", kind: "agents.evaluates", from: "ev", to: "top", props: {} });
    expect(fired(judged, "agents.no-evals")).toEqual([]);
    expect(fired(judged, "agents.self-judge")).toMatchObject([{ subjects: ["ev", "top", "llm"] }]);
  });
});

describe("agents.over-budget", () => {
  it("compares the worst case with the budget, and says when it cannot be proved", () => {
    // 9 LLM calls x 30s x 2 attempts + 8 tool calls x 2s = 9m 16s
    expect(fired(m(...react("a", { "latency-budget": "30s" })), "agents.over-budget")[0]!.message).toMatch(/may take 9m 16s against a budget of 30s/);
    expect(fired(m(...react("a", { "latency-budget": "10m" })), "agents.over-budget")).toEqual([]);
    const slow = m(put("x", "tool", { effect: "read" }), ...react("a", { "latency-budget": "30s" }), link("a", "uses_tool", "x"));
    expect(fired(slow, "agents.over-budget")[0]).toMatchObject({ severity: "info", message: expect.stringMatching(/x has no timeout/) });
  });
});

describe("MCP 2026-07-28 (stateless) and earlier revisions", () => {
  const srv = (props: Record<string, string | number | boolean> = {}) => put("crm", "mcp_server", { transport: "stdio", ...props });

  it("agents.mcp-version: a client on the stateless revision cannot reach a server that only does the handshake", () => {
    const model = m(...react("a", { "mcp-spec": "2026-07-28" }), srv({ spec: "2025-11-25" }), link("a", "uses_tool", "crm"));
    expect(fired(model, "agents.mcp-version")).toMatchObject([{ severity: "error", subjects: ["crm", "a"], message: expect.stringMatching(/initialize handshake/) }]);
    const both = applyOp(model, { op: "set", id: "crm", key: "spec", value: "2025-11-25,2026-07-28" });
    expect(fired(both, "agents.mcp-version")).toEqual([]);
  });

  it("refuses a revision that does not exist", () => {
    expect(() => m(srv({ spec: "2.0" }))).toThrow(/MCP revisions/);
  });

  it("agents.mcp-sessions: sessions behind a load balancer need sticky routing, until the server is stateless", () => {
    const old = m(put("crm", "mcp_server", { url: "https://crm.example", spec: "2025-11-25", instances: 3 }));
    expect(fired(old, "agents.mcp-sessions")).toMatchObject([{ severity: "warn", message: expect.stringMatching(/loses its Mcp-Session-Id/) }]);
    expect(fired(applyOp(old, { op: "set", id: "crm", key: "spec", value: "2026-07-28" }), "agents.mcp-sessions")).toEqual([]);
    expect(fired(applyOp(old, { op: "set", id: "crm", key: "sticky", value: true }), "agents.mcp-sessions")).toEqual([]);
  });

  it("agents.mcp-deprecated: HTTP+SSE, and sampling on 2026-07-28", () => {
    const model = m(put("crm", "mcp_server", { transport: "sse", spec: "2026-07-28", sampling: true }));
    expect(fired(model, "agents.mcp-deprecated").map((f) => f.message)).toEqual([expect.stringMatching(/HTTP\+SSE/), expect.stringMatching(/sampling, deprecated in 2026-07-28/)]);
  });

  it("agents.mcp-long-call: a call longer than a minute should be a task", () => {
    const model = m(srv({ spec: "2026-07-28", "call-timeout": "5m" }));
    expect(fired(model, "agents.mcp-long-call")[0]!.message).toMatch(/5m: a dropped stream loses it \(2026-07-28 has no stream resumability\)/);
    expect(fired(applyOp(model, { op: "set", id: "crm", key: "tasks", value: true }), "agents.mcp-long-call")).toEqual([]);
  });

  it("an MCP server that confirms each write counts as the approval for an irreversible tool", () => {
    const model = m(...react("a"), srv({ effect: "irreversible" }), link("a", "uses_tool", "crm"));
    expect(fired(model, "agents.irreversible-needs-approval")).toHaveLength(1);
    expect(fired(applyOp(model, { op: "set", id: "crm", key: "confirms", value: true }), "agents.irreversible-needs-approval")).toEqual([]);
  });
});
