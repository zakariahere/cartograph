import type { AddOn, RenderHints } from "@cartograph/core";
import { K, edgeTypes, elementTypes } from "./kinds.ts";
import { rules } from "./rules.ts";
import { tools } from "./tools.ts";

export { K, PATTERNS, type Pattern } from "./kinds.ts";
export { budget, budgetText, type Budget } from "./budget.ts";
export { agentsReliability } from "./reliability.ts";

/**
 * Agents in the brand's electric blue, the models they think with in graphite, what they can touch
 * in cool white, and anything that leaves the process (MCP, A2A) dashed in amber, where trust ends.
 */
const render: RenderHints = {
  kinds: {
    [K.agent]: { shape: "rectangle", fill: "#e3ecff", stroke: "#315cfd", label: "agent" },
    [K.llm]: { shape: "ellipse", fill: "#edf1f8", stroke: "#0b1018", label: "llm" },
    [K.tool]: { shape: "rectangle", fill: "#ffffff", stroke: "#5d6b82", label: "tool" },
    [K.mcp]: { shape: "rectangle", fill: "#fff6e5", stroke: "#d98a00", label: "mcp server" },
    [K.remote]: { shape: "rectangle", fill: "#fff6e5", stroke: "#d98a00", label: "a2a agent" },
    [K.memory]: { shape: "rectangle", fill: "#f1efff", stroke: "#8b5cf6", label: "memory" },
    [K.retriever]: { shape: "rectangle", fill: "#e2f5e9", stroke: "#2f9e5b", label: "retriever" },
    [K.auth]: { shape: "diamond", fill: "#ffffff", stroke: "#4b6080", label: "auth" },
    [K.evaluator]: { shape: "ellipse", fill: "#ecf8f1", stroke: "#2f9e5b", label: "eval" },
    [K.tracer]: { shape: "ellipse", fill: "#f5f7fb", stroke: "#5d6b82", label: "tracing" },
  },
  edges: {
    [K.usesLlm]: { label: "thinks with" },
    [K.usesTool]: { label: "calls" },
    [K.remembers]: { label: "remembers" },
    [K.routesTo]: { label: "routes to" },
    [K.authVia]: { label: "auth", dashed: true },
    [K.evaluates]: { label: "evaluates", dashed: true },
    [K.tracedBy]: { label: "traced by", dashed: true },
  },
};

export const agents: AddOn = {
  id: "agents",
  doc:
    "Agent systems: agents by pattern (ReAct, ReWOO, reasoning, tool-calling, router, sequential, parallel), models, tools, MCP servers, " +
    "A2A agents, memory, retrievers, auth, evaluations and tracing, with rules for loop caps, memory scope, auth, human approval, " +
    "delegation cycles and latency budgets. Concepts follow NVIDIA's NeMo Agent Toolkit; runtime=nat applies its defaults.",
  elementTypes,
  edgeTypes,
  rules,
  tools,
  render,
  importers: [{ id: "agents.nat-yaml", doc: "Later: read a NeMo Agent Toolkit workflow config (functions, function_groups, llms, memory, workflow) into the model." }],
  exporters: [{ id: "agents.nat-yaml", doc: "Later: write a NeMo Agent Toolkit workflow config from the model." }],
};
