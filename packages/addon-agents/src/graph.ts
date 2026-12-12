import { type Edge, type Element, type Model, type RuleCtx, byKey } from "@cartograph/core";
import { K, type Pattern } from "./kinds.ts";

/** Walks over the agent graph, shared by the rules, the budget and the lens adapter. */

export const els = (m: Model, kind: string): Element[] => [...m.elements.values()].filter((e) => e.kind === kind).sort((a, b) => byKey(a.id, b.id));

const edges = (m: Model, kind: string, end: "from" | "to", id: string): Edge[] =>
  [...m.edges.values()].filter((e) => e.kind === kind && e[end] === id).sort((a, b) => byKey(a.id, b.id));

/** Elements `id` points at with `kind` edges. */
export const out = (m: Model, id: string, kind: string): Element[] => edges(m, kind, "from", id).map((e) => m.elements.get(e.to)!);
/** Elements that point at `id` with `kind` edges. */
export const into = (m: Model, id: string, kind: string): Element[] => edges(m, kind, "to", id).map((e) => m.elements.get(e.from)!);
export const outEdges = (m: Model, id: string, kind: string): Edge[] => edges(m, kind, "from", id);

export const pattern = (ctx: RuleCtx, a: Element) => ctx.props(a).pattern as Pattern;
export const isNat = (ctx: RuleCtx, a: Element) => ctx.props(a).runtime === "nat";

/** What an agent can call: tools, MCP servers, remote agents, retrievers, inner agents and router branches. */
export const callees = (m: Model, id: string): Element[] => {
  const seen = new Map<string, Element>();
  for (const x of [...out(m, id, K.usesTool), ...out(m, id, K.routesTo)]) seen.set(x.id, x);
  return [...seen.values()].sort((a, b) => byKey(a.id, b.id));
};

/** Agents that no other agent calls: what users and systems talk to. */
export const topAgents = (m: Model): Element[] =>
  els(m, K.agent).filter((a) => into(m, a.id, K.usesTool).length === 0 && into(m, a.id, K.routesTo).length === 0);

/** A sequential agent's steps, by their `order` prop, then by id. */
export const steps = (m: Model, id: string): Element[] =>
  outEdges(m, id, K.usesTool)
    .sort((a, b) => Number(a.props.order ?? Infinity) - Number(b.props.order ?? Infinity) || byKey(a.to, b.to))
    .map((e) => m.elements.get(e.to)!);

/**
 * Durations in milliseconds. NAT's own defaults are written here once, with where they come from,
 * so the budget, the rules and the lens adapter tell the same story.
 */
export const ms = (d: unknown): number | undefined => {
  if (typeof d !== "string") return undefined;
  const r = /^(\d+)(ms|s|m|h|d)$/.exec(d);
  if (!r) return undefined;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[r[2] as "ms" | "s" | "m" | "h" | "d"];
  return Number(r[1]) * unit;
};

export const fmt = (n: number | undefined): string => {
  if (n === undefined) return "unknown";
  if (n === Infinity) return "unbounded";
  if (n < 1_000) return `${n}ms`;
  if (n < 60_000) return `${+(n / 1_000).toFixed(1)}s`;
  const m = Math.floor(n / 60_000);
  const s = Math.round((n % 60_000) / 1_000);
  return s ? `${m}m ${s}s` : `${m}m`;
};

export const NAT = {
  maxToolCalls: { value: 15, source: "NAT default: max_tool_calls / max_iterations = 15" },
  toolRetries: {
    react: { value: 1, source: "NAT default: ReAct tool_call_max_retries = 1" },
    rewoo: { value: 3, source: "NAT default: ReWOO tool_call_max_retries = 3" },
  } as Partial<Record<Pattern, { value: number; source: string }>>,
  mcpTimeout: { value: "60s", source: "NAT default: mcp_client tool_call_timeout = 60s" },
  a2aTimeout: { value: "300s", source: "NAT default: a2a_client task_timeout = 300s" },
} as const;

/** The loop cap in force: declared, NAT's default, or none. */
export const capOf = (ctx: RuleCtx, a: Element): { value: number; source: string } => {
  const p = ctx.props(a);
  if (p["max-tool-calls"] !== undefined) return { value: Number(p["max-tool-calls"]), source: "max-tool-calls" };
  if (isNat(ctx, a)) return NAT.maxToolCalls;
  return { value: Infinity, source: "no cap declared" };
};

/** Tool retries in force for an agent: declared, NAT's default for its pattern, or none declared. */
export const retriesOf = (ctx: RuleCtx, a: Element): { value: number; source: string } | undefined => {
  const p = ctx.props(a);
  if (p["tool-retries"] !== undefined) return { value: Number(p["tool-retries"]), source: "tool-retries" };
  return isNat(ctx, a) ? NAT.toolRetries[pattern(ctx, a)] : undefined;
};

/** The timeout of one call from `agent` to `target`: declared on the target, or the runtime's default. */
export const timeoutOf = (ctx: RuleCtx, agent: Element | undefined, target: Element): { value: string; source: string } | undefined => {
  const p = ctx.props(target);
  const nat = agent !== undefined && isNat(ctx, agent);
  switch (target.kind) {
    case K.tool:
    case K.retriever:
    case K.llm:
      return p.timeout ? { value: String(p.timeout), source: "timeout" } : undefined;
    case K.mcp:
      return p["call-timeout"] ? { value: String(p["call-timeout"]), source: "call-timeout" } : nat ? NAT.mcpTimeout : undefined;
    case K.remote:
      return p["task-timeout"] ? { value: String(p["task-timeout"]), source: "task-timeout" } : nat ? NAT.a2aTimeout : undefined;
    default:
      return undefined;
  }
};

/** The worst thing a call to `target` can do. Inner agents: the worst of what they can call. */
export const effectOf = (m: Model, ctx: RuleCtx, target: Element, seen = new Set<string>()): "read" | "write" | "irreversible" => {
  if (target.kind === K.retriever) return "read";
  if (target.kind !== K.agent) return (ctx.props(target).effect as "read" | "write" | "irreversible" | undefined) ?? "read";
  if (seen.has(target.id)) return "read";
  seen.add(target.id);
  const rank = { read: 0, write: 1, irreversible: 2 } as const;
  return callees(m, target.id)
    .map((c) => effectOf(m, ctx, c, seen))
    .reduce<"read" | "write" | "irreversible">((w, e) => (rank[e] > rank[w] ? e : w), "read");
};

export const isLoopback = (url: unknown): boolean =>
  typeof url === "string" && /^[a-z+]+:\/\/(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?(\/|$)/i.test(url);
