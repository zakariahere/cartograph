import type { AddOn, AddOnPackage, PaletteEntry, RenderHints } from "@cartograph/core";
import { z } from "zod";
import { agentsReliability } from "./reliability.ts";
import { type Bridges, K, bridgeEdges, edgeTypes, elementTypes } from "./kinds.ts";
import { rules } from "./rules.ts";
import { tools } from "./tools.ts";

export { type Bridges, K, PATTERNS, type Pattern } from "./kinds.ts";
export { budget, budgetText, type Budget } from "./budget.ts";
export { agentsReliability } from "./reliability.ts";

/**
 * Agents in the brand's electric blue, the models they think with in graphite, what they can touch
 * in cool white, and anything that leaves the process (MCP, A2A) dashed in amber, where trust ends.
 */
const render: RenderHints = {
  kinds: {
    [K.agent]: { shape: "rectangle", fill: "#e3ecff", stroke: "#315cfd", label: "agent" },
    [K.llm]: { shape: "ellipse", fill: "#edf1f8", stroke: "#0b1018", label: "LLM" },
    [K.tool]: { shape: "rectangle", fill: "#ffffff", stroke: "#5d6b82", label: "tool" },
    [K.mcp]: { shape: "rectangle", fill: "#fff6e5", stroke: "#d98a00", label: "MCP server" },
    [K.remote]: { shape: "rectangle", fill: "#fff6e5", stroke: "#d98a00", label: "A2A agent" },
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
    [K.landsAs]: { label: "lands as", dashed: true },
    [K.readsFrom]: { label: "reads", dashed: true },
    [K.wokenBy]: { label: "wakes", dashed: true, reverse: true },
  },
};

/**
 * Agents come as the patterns people actually pick, tools by what they can break. A tool that writes
 * is its own entry so nobody models a payment as a read by accident.
 */
const palette: PaletteEntry[] = [
  { kind: K.agent, label: "ReAct agent", hint: "Think, act, observe in a loop: the default for open-ended tasks.", props: { pattern: "react" } },
  { kind: K.agent, label: "tool-calling agent", hint: "Native function calling in a loop.", props: { pattern: "tool-calling" } },
  { kind: K.agent, label: "router", hint: "An LLM picks one branch.", props: { pattern: "router" } },
  { kind: K.agent, label: "sequential flow", hint: "Fixed steps, no LLM deciding the order.", props: { pattern: "sequential" } },
  { kind: K.llm, hint: "Set provider and model in the inspector.", props: { provider: "anthropic" } },
  { kind: K.tool, label: "read tool", hint: "Looks things up, changes nothing.", props: { effect: "read" } },
  { kind: K.tool, label: "write tool", hint: "Changes state that can be fixed afterwards.", props: { effect: "write" } },
  { kind: K.tool, label: "irreversible tool", hint: "Money moved, mail sent, data deleted: the rules will ask for approval.", props: { effect: "irreversible" } },
  { kind: K.auth, props: { type: "oauth2" } },
  { kind: K.evaluator, props: { method: "trajectory" } },
  { kind: K.tracer, props: { exporter: "otel" } },
];

/**
 * The agents add-on. `bridges` names the kinds of other add-ons a tool call lands as, a read tool reads
 * and an agent is woken by; the workspace's cartograph.json passes them, so this add-on never imports another.
 */
export const agentsWith = (bridges: Bridges = {}): AddOn => ({
  id: "agents",
  doc:
    "Agent systems: agents by pattern (ReAct, ReWOO, reasoning, tool-calling, router, sequential, parallel), models, tools, MCP servers, " +
    "A2A agents, memory, retrievers, auth, evaluations and tracing, with rules for loop caps, memory scope, auth, human approval, " +
    "delegation cycles and latency budgets. Concepts follow NVIDIA's NeMo Agent Toolkit; runtime=nat applies its defaults.",
  elementTypes,
  edgeTypes: [...edgeTypes, ...bridgeEdges(bridges)],
  rules,
  tools,
  render,
  palette,
  importers: [{ id: "agents.nat-yaml", doc: "Later: read a NeMo Agent Toolkit workflow config (functions, function_groups, llms, memory, workflow) into the model." }],
  exporters: [{ id: "agents.nat-yaml", doc: "Later: write a NeMo Agent Toolkit workflow config from the model." }],
});

/** The add-on on its own, with no bridges. */
export const agents: AddOn = agentsWith();

const Kinds = z.array(z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/, "a full kind, e.g. cqrs.command"));

/**
 * The package as a host loads it. Its options are the bridges: what a tool call lands as (`effects`),
 * what a read tool reads (`reads`) and what wakes an agent (`triggers`), named in cartograph.json.
 */
export const cartograph: AddOnPackage<Bridges> = {
  contract: 1,
  id: "agents",
  options: z.object({ effects: Kinds.optional(), reads: Kinds.optional(), triggers: Kinds.optional() }).strict(),
  create: (bridges) => agentsWith(bridges),
  contributes: { "reliability.adapter": agentsReliability },
};
