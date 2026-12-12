// Builds the agent-system example (docs/architecture/claims-agents.cg.jsonl) by driving the bundled
// server over stdio, as Claude Code would. Fictional: Ohmstead's claims desk, where a router hands
// each claim to a specialist agent. Patterns and defaults follow NVIDIA's NeMo Agent Toolkit
// (runtime=nat); MCP servers say which protocol revision they serve (2026-07-28 is the stateless one).
// Some gaps are planted on purpose; the tool finds them.
//   npm run build; node scripts/agents.mjs
import { existsSync, rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MODEL = "claims-agents";
for (const f of [`docs/architecture/${MODEL}.cg.jsonl`, `.cartograph/${MODEL}.ops.jsonl`]) if (existsSync(f)) rmSync(f);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/cartograph.mjs", "--root", ".", "--no-ui"],
  env: { ...process.env, CARTOGRAPH_AUTHOR: "example" },
  stderr: "inherit",
});
const client = new Client({ name: "agents-example", version: "1" });
await client.connect(transport);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: { model: MODEL, ...args } });
  const text = r.content.map((c) => c.text).join("\n");
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
};

await call("model_upsert", {
  items: [
    { id: "desk", kind: "group", name: "Claims desk" },
    { id: "specialists", kind: "group", name: "Specialist agents" },
    { id: "claims-platform", kind: "group", name: "Claims platform" },
    { id: "partners", kind: "group", name: "Repair partners" },
    { id: "ai-platform", kind: "group", name: "AI platform" },

    // Models: one workhorse on NIM, one thinking model for planning, and a judge from another family.
    { id: "nemotron", kind: "agents.llm", name: "Nemotron (NIM)", group: "ai-platform", props: { provider: "nim", model: "nemotron-super", timeout: "30s", retries: 2, backoff: "exponential", fallback: "smaller Nemotron on the same NIM" } },
    { id: "thinker", kind: "agents.llm", name: "Thinking model", group: "ai-platform", props: { provider: "nim", thinking: true, timeout: "60s", retries: 1, backoff: "exponential" } },
    { id: "judge", kind: "agents.llm", name: "Judge model", group: "ai-platform", props: { provider: "anthropic", timeout: "60s" } },

    // The front door: a router that picks a specialist. NAT runtime, three instances, a 45s budget.
    { id: "claims-desk", kind: "agents.agent", name: "Claims desk router", group: "desk", props: { pattern: "router", runtime: "nat", critical: true, instances: 3, "latency-budget": "45s" } },

    // Specialists.
    { id: "intake", kind: "agents.agent", name: "Claim intake", group: "specialists", props: { pattern: "react", runtime: "nat", "max-tool-calls": 6, "max-history": 10, "mcp-spec": "2026-07-28" } },
    { id: "payout", kind: "agents.agent", name: "Payout", group: "specialists", props: { pattern: "tool-calling", critical: true } },
    { id: "repair-quote", kind: "agents.agent", name: "Repair quote", group: "specialists", props: { pattern: "rewoo", runtime: "nat", "max-tool-calls": 4 } },
    { id: "coverage-check", kind: "agents.agent", name: "Coverage check", group: "specialists", props: { pattern: "reasoning", runtime: "nat" } },
    { id: "policy-reader", kind: "agents.agent", name: "Policy reader", group: "specialists", props: { pattern: "react", runtime: "nat", "max-tool-calls": 5 } },

    // What they can touch.
    { id: "policy-lookup", kind: "agents.tool", name: "policy lookup", group: "claims-platform", props: { effect: "read", timeout: "2s", impl: "GET /policies/{number}" } },
    { id: "parts-pricing", kind: "agents.tool", name: "parts pricing", group: "claims-platform", props: { effect: "read", timeout: "3s" } },
    { id: "issue-refund", kind: "agents.tool", name: "issue refund", group: "claims-platform", props: { effect: "irreversible", timeout: "5s", impl: "POST /refunds" } },
    { id: "claims-mcp", kind: "agents.mcp_server", name: "Claims MCP server", group: "claims-platform", props: { transport: "streamable-http", url: "https://claims.ohmstead.internal/mcp", "call-timeout": "10s", "tool-count": 12, effect: "write", spec: "2025-11-25", instances: 3 } },
    { id: "policy-docs", kind: "agents.retriever", name: "Policy wording (RAG)", group: "claims-platform", props: { store: "milvus", embedder: "nv-embed", "top-k": 5, timeout: "1s" } },
    { id: "repair-partner", kind: "agents.remote_agent", name: "FixIt repair agent (A2A)", group: "partners", props: { url: "https://agents.fixit-repairs.example/a2a", owner: "partner", "task-timeout": "20s", effect: "write" } },

    // Memory: per customer with a retention, and a shared scratchpad nobody scoped properly.
    { id: "customer-memory", kind: "agents.memory", name: "Customer memory (Zep)", group: "ai-platform", props: { provider: "zep", scope: "user", pii: true, retention: "90d", replicas: 3, timeout: "500ms" } },
    { id: "desk-notes", kind: "agents.memory", name: "Desk notes (Redis)", group: "ai-platform", props: { provider: "redis", scope: "global", timeout: "200ms" } },

    // Trust, evaluation, observability.
    { id: "claims-oauth", kind: "agents.auth", name: "Claims OAuth client", group: "ai-platform", props: { type: "oauth2" } },
    { id: "trajectory-eval", kind: "agents.evaluator", name: "Trajectory eval", group: "ai-platform", props: { method: "trajectory", dataset: "evals/claims-trajectories.jsonl" } },
    { id: "phoenix", kind: "agents.tracer", name: "Phoenix", group: "ai-platform", props: { exporter: "phoenix" } },
  ],
});

await call("model_link", {
  items: [
    { from: "claims-desk", kind: "agents.uses_llm", to: "nemotron", props: { role: "router" } },
    { from: "claims-desk", kind: "agents.routes_to", to: "intake" },
    { from: "claims-desk", kind: "agents.routes_to", to: "payout" },
    { from: "claims-desk", kind: "agents.routes_to", to: "repair-quote" },
    { from: "claims-desk", kind: "agents.routes_to", to: "coverage-check" },
    { from: "claims-desk", kind: "agents.traced_by", to: "phoenix" },
    { from: "trajectory-eval", kind: "agents.evaluates", to: "claims-desk" },
    { from: "trajectory-eval", kind: "agents.uses_llm", to: "judge", props: { role: "judge" } },

    { from: "intake", kind: "agents.uses_llm", to: "nemotron" },
    { from: "intake", kind: "agents.uses_tool", to: "policy-lookup" },
    { from: "intake", kind: "agents.uses_tool", to: "claims-mcp" },
    { from: "intake", kind: "agents.remembers", to: "customer-memory", props: { mode: "read-write" } },
    { from: "intake", kind: "agents.remembers", to: "desk-notes", props: { mode: "write" } },

    { from: "payout", kind: "agents.uses_llm", to: "nemotron" },
    { from: "payout", kind: "agents.uses_tool", to: "policy-lookup" },
    { from: "payout", kind: "agents.uses_tool", to: "issue-refund" },

    { from: "repair-quote", kind: "agents.uses_llm", to: "nemotron", props: { role: "planner" } },
    { from: "repair-quote", kind: "agents.uses_tool", to: "parts-pricing" },
    { from: "repair-quote", kind: "agents.uses_tool", to: "repair-partner" },

    { from: "coverage-check", kind: "agents.uses_llm", to: "thinker", props: { role: "planner" } },
    { from: "coverage-check", kind: "agents.uses_tool", to: "policy-reader" },
    { from: "policy-reader", kind: "agents.uses_llm", to: "nemotron" },
    { from: "policy-reader", kind: "agents.uses_tool", to: "policy-lookup" },
    { from: "policy-reader", kind: "agents.uses_tool", to: "policy-docs" },

    { from: "claims-mcp", kind: "agents.auth_via", to: "claims-oauth" },
  ],
});

for (const [tool, args] of [
  ["model_validate", {}],
  ["agents_budget", { agent: "claims-desk" }],
  ["reliability_score", { flow: "claims-desk" }],
]) {
  console.log(`--- ${tool} ${JSON.stringify(args)}`);
  console.log(await call(tool, args));
  console.log();
}
await client.close();
