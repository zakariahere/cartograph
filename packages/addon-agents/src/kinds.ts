import type { EdgeType, ElementType } from "@cartograph/core";
import { z } from "zod";

/**
 * The vocabulary of agent systems. The patterns (ReAct, ReWOO, reasoning, routing) are papers, and
 * the wire protocols (MCP, A2A) are open specs, so the kinds stay vendor-neutral. NVIDIA's NeMo Agent
 * Toolkit is one runtime that implements them: `runtime: nat` on an agent brings in its defaults.
 */
export const K = {
  agent: "agents.agent",
  llm: "agents.llm",
  tool: "agents.tool",
  mcp: "agents.mcp_server",
  remote: "agents.remote_agent",
  memory: "agents.memory",
  retriever: "agents.retriever",
  auth: "agents.auth",
  evaluator: "agents.evaluator",
  tracer: "agents.tracer",
  usesLlm: "agents.uses_llm",
  usesTool: "agents.uses_tool",
  remembers: "agents.remembers",
  routesTo: "agents.routes_to",
  authVia: "agents.auth_via",
  evaluates: "agents.evaluates",
  tracedBy: "agents.traced_by",
  landsAs: "agents.lands_as",
  readsFrom: "agents.reads_from",
  wokenBy: "agents.woken_by",
} as const;

export const PATTERNS = ["react", "rewoo", "reasoning", "tool-calling", "responses", "router", "sequential", "parallel"] as const;
export type Pattern = (typeof PATTERNS)[number];

/** Patterns where the model decides, step by step, which tool to call next and when to stop. */
export const LOOPING: readonly Pattern[] = ["react", "tool-calling", "responses"];
/** Patterns that decide what to call by themselves, so a human may need to be in the loop. */
export const AUTONOMOUS: readonly Pattern[] = ["react", "tool-calling", "responses", "rewoo", "router"];
/** Patterns that run fixed steps and need no model of their own. */
export const NO_LLM: readonly Pattern[] = ["sequential", "parallel"];

/** MCP revisions, by date. 2026-07-28 made the protocol stateless: no initialize handshake, no sessions. */
export const MCP_REVISIONS = ["2024-11-05", "2025-03-26", "2025-06-18", "2025-11-25", "2026-07-28"] as const;
export const STATELESS_MCP = "2026-07-28";
const revision = z.enum(MCP_REVISIONS);
const revisions = z
  .string()
  .refine((v) => v.split(",").every((r) => (MCP_REVISIONS as readonly string[]).includes(r.trim())), `MCP revisions, comma-separated: ${MCP_REVISIONS.join(", ")}`);
export const revisionsOf = (v: unknown): string[] => (typeof v === "string" ? v.split(",").map((r) => r.trim()) : []);

export const duration = z.string().regex(/^\d+(ms|s|m|h|d)$/, "use a duration like 500ms, 30s, 5m or 2h");

const critical = z.boolean().default(false);
const effect = (fallback?: "read" | "write" | "irreversible") => {
  const e = z
    .enum(["read", "write", "irreversible"])
    .describe("What a call changes: read (nothing), write (state you can fix), irreversible (money moved, mail sent, data deleted).");
  return fallback ? e.default(fallback) : e;
};

export const elementTypes: ElementType[] = [
  {
    kind: K.agent,
    doc:
      "An agent, named by its pattern. react: think-act-observe loop. rewoo: plan all tool calls up front, run them, then solve " +
      "(2 LLM calls whatever the steps). reasoning: a thinking model plans, then hands the plan to one inner agent. tool-calling and " +
      "responses: native function calling in a loop. router: an LLM picks one branch. sequential and parallel: fixed steps, no LLM. " +
      "runtime=nat applies the NeMo Agent Toolkit's defaults (max_tool_calls 15, tool retries 1 for ReAct, 3 for ReWOO).",
    props: z.object({
      pattern: z.enum(PATTERNS),
      runtime: z.enum(["nat", "custom"]).default("custom").describe("nat: NVIDIA NeMo Agent Toolkit, whose defaults fill what is not declared."),
      "max-tool-calls": z.int().min(1).optional().describe("Loop cap: tool calls (ReAct max_tool_calls, tool-calling max_iterations) or ReWOO plan steps."),
      "tool-retries": z.int().min(0).optional().describe("Retries of a failed tool call (tool_call_max_retries)."),
      "max-history": z.int().min(0).optional().describe("Conversation turns kept in the prompt."),
      "mcp-spec": revision.optional().describe("The MCP revision its client speaks, e.g. 2026-07-28."),
      approval: z
        .enum(["none", "writes", "always"])
        .default("none")
        .describe("Human in the loop: none, before tools that change something, or before every tool call."),
      users: z.enum(["single", "many"]).default("many").describe("many: it serves several end users, whose data must stay apart."),
      "latency-budget": duration.optional().describe("Worst case a caller accepts for one request, e.g. 30s."),
      instances: z.int().min(1).optional(),
      critical,
    }),
    short: { "max-tool-calls": "cap", "tool-retries": "retries", "max-history": "history", "latency-budget": "budget" },
  },
  {
    kind: K.llm,
    doc: "A model endpoint: a hosted API (NIM, OpenAI, Anthropic, ...) or a self-hosted server.",
    props: z.object({
      provider: z.string().describe("e.g. nim, openai, anthropic, azure-openai, llama.cpp"),
      model: z.string().optional(),
      hosting: z.enum(["api", "self-hosted"]).default("api"),
      thinking: z.boolean().default(false).describe("True for a reasoning model that emits thinking before it answers."),
      timeout: duration.optional(),
      retries: z.int().min(0).optional(),
      backoff: z.enum(["none", "fixed", "exponential"]).optional().describe("Between retries. The OpenAI and Anthropic SDKs back off exponentially."),
      fallback: z.string().optional().describe("What happens when it is down, e.g. 'smaller model on NIM'."),
      "context-window": z.int().min(1).optional(),
      instances: z.int().min(1).optional().describe("Self-hosted replicas."),
    }),
    short: { "context-window": "ctx" },
  },
  {
    kind: K.tool,
    doc: "A function an agent can call. effect is required: what a call can break is the first thing to know about a tool.",
    props: z.object({
      effect: effect(),
      idempotent: z.boolean().default(false).describe("True when calling it twice with the same input changes nothing more (a write with a key)."),
      timeout: duration.optional(),
      impl: z.string().optional().describe("What it wraps, e.g. 'GET /policies/{id}' or a Python function."),
      critical,
    }),
  },
  {
    kind: K.mcp,
    doc: "An MCP server whose tools agents use. A tool group: its tools share a transport, a timeout and an auth.",
    props: z.object({
      transport: z.enum(["stdio", "sse", "streamable-http"]).default("streamable-http"),
      url: z.string().optional(),
      "call-timeout": duration.optional().describe("Per tool call (NAT tool_call_timeout, 60s by default)."),
      "tool-count": z.int().min(0).optional().describe("Tools it exposes after include/exclude filters."),
      effect: effect("write").describe("The worst effect among its tools. Defaults to write: unknown remote tools are assumed to change things."),
      spec: revisions.optional().describe("MCP revisions it serves, comma-separated, e.g. 2026-07-28 or 2025-11-25,2026-07-28."),
      instances: z.int().min(1).optional(),
      sticky: z.boolean().default(false).describe("True when the load balancer pins a client's session to one instance."),
      tasks: z.boolean().default(false).describe("Long tools return a task handle the client polls (tasks/get) and can cancel, instead of holding the call open."),
      confirms: z
        .boolean()
        .default(false)
        .describe("Asks the user to confirm before a write: an input_required round trip (2026-07-28) or an elicitation (earlier)."),
      sampling: z.boolean().default(false).describe("Calls back into the client's model (sampling/createMessage). Deprecated in 2026-07-28."),
      critical,
    }),
    short: { "call-timeout": "timeout", "tool-count": "tools" },
  },
  {
    kind: K.remote,
    doc: "A remote agent reached over A2A (Agent2Agent): discovered from its agent card, delegated a task, awaited.",
    props: z.object({
      url: z.string().optional(),
      "agent-card": z.string().optional().describe("Path of the card, /.well-known/agent-card.json by default."),
      "task-timeout": duration.optional().describe("How long a delegated task may run (NAT task_timeout, 300s by default)."),
      owner: z.enum(["internal", "partner", "public"]).default("partner"),
      effect: effect("write"),
      critical,
    }),
    short: { "task-timeout": "timeout" },
  },
  {
    kind: K.memory,
    doc: "Long-term memory (mem0, Zep, Redis, ...). scope is whose memory it is: per user, per session, per agent, or global.",
    props: z.object({
      provider: z.string().optional(),
      scope: z.enum(["user", "session", "agent", "global"]).optional().describe("Absent: undeclared, which is how data leaks between users."),
      retention: duration.optional().describe("How long entries live, e.g. 90d."),
      timeout: duration.optional().describe("Per read or write."),
      pii: z.boolean().default(false).describe("True when it may hold personal data."),
      replicas: z.int().min(1).optional().describe("Copies of the memory store that survive a node loss."),
      critical,
    }),
  },
  {
    kind: K.retriever,
    doc: "Retrieval over a document or vector store (RAG).",
    props: z.object({
      store: z.string().optional().describe("e.g. milvus, pgvector, elasticsearch"),
      embedder: z.string().optional(),
      "top-k": z.int().min(1).optional(),
      timeout: duration.optional(),
      critical,
    }),
    short: { "top-k": "k" },
  },
  {
    kind: K.auth,
    doc: "How a call proves who it is: api-key, oauth2 (authorization code), http-basic or mtls.",
    props: z.object({
      type: z.enum(["api-key", "oauth2", "http-basic", "mtls"]),
      pkce: z.boolean().default(false).describe("OAuth2 only: PKCE on the authorization code flow (NAT use_pkce, off by default)."),
      "per-user": z.boolean().default(false).describe("True when each end user's own identity is passed on, not a shared service credential."),
    }),
  },
  {
    kind: K.evaluator,
    doc: "An offline evaluation: a dataset and a scorer, e.g. trajectory (were the right tools called), rag (grounding), llm-judge.",
    props: z.object({
      method: z.enum(["trajectory", "rag", "llm-judge", "exact", "custom"]),
      dataset: z.string().optional(),
    }),
  },
  {
    kind: K.tracer,
    doc: "Where traces go: phoenix, langfuse, weave, langsmith, an OpenTelemetry collector, ...",
    props: z.object({ exporter: z.string() }),
  },
];

const caller = [K.agent];

export const edgeTypes: EdgeType[] = [
  {
    kind: K.usesLlm,
    doc: "Calls this model. role says for what, when an agent uses several.",
    from: [K.agent, K.evaluator, K.tool],
    to: [K.llm],
    props: z.object({ role: z.enum(["main", "planner", "solver", "router", "judge"]).optional() }),
  },
  {
    kind: K.usesTool,
    doc: "May call this tool, MCP server, remote agent, retriever, or inner agent. order: the step number in a sequential agent.",
    from: caller,
    to: [K.tool, K.mcp, K.remote, K.retriever, K.agent],
    props: z.object({ order: z.int().min(1).optional() }),
  },
  {
    kind: K.remembers,
    doc: "Reads and writes this memory.",
    from: caller,
    to: [K.memory],
    props: z.object({ mode: z.enum(["read", "write", "read-write"]).optional() }),
  },
  { kind: K.routesTo, doc: "A router's branch.", from: caller, to: [K.agent, K.tool, K.remote] },
  { kind: K.authVia, doc: "Calls to it authenticate with this.", from: [K.mcp, K.remote, K.tool, K.llm, K.retriever], to: [K.auth] },
  { kind: K.evaluates, doc: "This evaluation scores that agent.", from: [K.evaluator], to: [K.agent] },
  { kind: K.tracedBy, doc: "This agent's runs are traced there.", from: caller, to: [K.tracer] },
];

/**
 * Where an agent meets the systems around it. An agent's tool call lands somewhere: a command the
 * domain decides on, a record on a topic. A read tool asks a query or a read model. An event-driven
 * agent is woken by a message. Those are other add-ons' kinds, so whoever composes the add-ons names
 * them, as CQRS does for its channels and stores, and this add-on never imports one.
 */
export interface Bridges {
  /** What a tool's call lands as, e.g. a CQRS command or a Kafka topic. */
  readonly effects?: readonly string[];
  /** What a read tool reads, e.g. a CQRS query or read model. */
  readonly reads?: readonly string[];
  /** What wakes an agent, e.g. a CQRS event or a Kafka topic. */
  readonly triggers?: readonly string[];
}

export const bridgeEdges = (b: Bridges): EdgeType[] => [
  ...(b.effects?.length
    ? [{ kind: K.landsAs, doc: "A call to this tool lands as that command, or as a record on that topic.", from: [K.tool, K.mcp, K.remote], to: [...b.effects] }]
    : []),
  ...(b.reads?.length ? [{ kind: K.readsFrom, doc: "This tool or retriever reads that query or read model.", from: [K.tool, K.retriever, K.mcp], to: [...b.reads] }] : []),
  ...(b.triggers?.length
    ? [{ kind: K.wokenBy, doc: "This agent is woken by that event or topic: it runs once per message, as a consumer does.", from: [K.agent], to: [...b.triggers] }]
    : []),
];
