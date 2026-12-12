import type { Adapter, Backoff, Facts } from "@cartograph/addon-reliability";
import type { Edge, Element, Model, RuleCtx } from "@cartograph/core";
import { effectOf, into, retriesOf, timeoutOf } from "./graph.ts";
import { K } from "./kinds.ts";

/**
 * Agent systems seen by the reliability lens. Every model call, tool call, MCP call, A2A delegation
 * and memory read is a network call, so the lens's own practices apply to them as they are: timeouts,
 * limited retries with backoff, idempotency, fallbacks. What only the agent domain knows stays here:
 * a ReAct agent on NAT retries a failed tool once and gives an MCP call 60s; a read-only tool is safe
 * to retry and an irreversible one never is. An inner agent or a router branch is a handoff: it runs
 * in the same process and the lens follows the flow through it.
 */

const isEdge = (t: Element | Edge): t is Edge => "from" in t;

const elementFacts = (m: Model, ctx: RuleCtx, el: Element): Facts => {
  const p = ctx.props(el);
  const critical = p.critical === true;
  switch (el.kind) {
    case K.agent:
      return { critical, ...(p.instances !== undefined ? { instances: Number(p.instances), source: { instances: "instances" } } : {}) };
    case K.llm:
      if (p.hosting === "api") return { instances: Infinity, ...(p.fallback ? { fallback: String(p.fallback) } : {}), source: { instances: "hosted API: replicas are the provider's" } };
      return p.instances !== undefined ? { instances: Number(p.instances), source: { instances: "instances" } } : {};
    case K.tool: {
      // A function tool runs inside the agents that call it: it has as many instances as the fewest of them.
      const callers = into(m, el.id, K.usesTool).map((a) => ctx.props(a).instances).filter((i) => i !== undefined).map(Number);
      return { critical, ...(callers.length ? { instances: Math.min(...callers), source: { instances: "runs inside its calling agents" } } : {}) };
    }
    case K.mcp:
      return { critical, ...(p.instances !== undefined ? { instances: Number(p.instances), source: { instances: "instances" } } : {}) };
    case K.memory:
      return { critical, ...(p.replicas !== undefined ? { replicas: Number(p.replicas), source: { replicas: "replicas" } } : {}) };
    default:
      return p.critical !== undefined ? { critical } : {};
  }
};

const toolCallFacts = (m: Model, ctx: RuleCtx, agent: Element, target: Element): Facts => {
  const to = timeoutOf(ctx, agent, target);
  const r = retriesOf(ctx, agent);
  const effect = effectOf(m, ctx, target);
  const idempotent = effect === "read" || (effect === "write" && target.kind === K.tool && ctx.props(target).idempotent === true);
  return {
    ...(to ? { timeout: to.value } : {}),
    ...(r ? { retries: r.value } : {}),
    idempotent,
    source: {
      ...(to ? { timeout: to.source } : {}),
      ...(r ? { retries: r.source } : {}),
      idempotent: effect === "read" ? "effect=read: changes nothing" : idempotent ? "idempotent" : `effect=${effect}`,
    },
  };
};

const llmCallFacts = (ctx: RuleCtx, llm: Element): Facts => {
  const p = ctx.props(llm);
  return {
    ...(p.timeout ? { timeout: String(p.timeout) } : {}),
    ...(p.retries !== undefined ? { retries: Number(p.retries) } : {}),
    ...(p.backoff !== undefined ? { backoff: p.backoff as Backoff } : {}),
    ...(p.fallback ? { fallback: String(p.fallback) } : {}),
    idempotent: true,
    source: {
      ...(p.timeout ? { timeout: `${llm.id} timeout` } : {}),
      ...(p.retries !== undefined ? { retries: `${llm.id} retries` } : {}),
      ...(p.backoff !== undefined ? { backoff: `${llm.id} backoff` } : {}),
      idempotent: "a completion changes nothing",
    },
  };
};

export const agentsReliability: Adapter = {
  addon: "agents",
  nodes: {
    [K.agent]: "service",
    [K.llm]: "service",
    [K.tool]: "service",
    [K.mcp]: "service",
    [K.remote]: "service",
    [K.retriever]: "service",
    [K.memory]: "store",
    [K.auth]: "infra",
    [K.evaluator]: "infra",
    [K.tracer]: "infra",
  },
  edges: {
    // Evaluations run offline, on a dataset: their judge is not on any request's path.
    [K.usesLlm]: (e, m) => (m.elements.get(e.from)?.kind === K.evaluator ? undefined : { role: "call" }),
    [K.usesTool]: (e, m) => (m.elements.get(e.to)?.kind === K.agent ? { role: "handoff" } : { role: "call" }),
    [K.routesTo]: (e, m) => (m.elements.get(e.to)?.kind === K.agent ? { role: "handoff" } : { role: "call" }),
    [K.remembers]: { role: "call" },
  },
  facts: (t, m, ctx) => {
    if (!isEdge(t)) return elementFacts(m, ctx, t);
    const from = m.elements.get(t.from)!;
    const to = m.elements.get(t.to)!;
    switch (t.kind) {
      case K.usesLlm:
        return llmCallFacts(ctx, to);
      case K.usesTool:
      case K.routesTo:
        return to.kind === K.agent ? {} : toolCallFacts(m, ctx, from, to);
      case K.remembers: {
        const timeout = ctx.props(to).timeout;
        return {
          ...(timeout ? { timeout: String(timeout) } : {}),
          idempotent: t.props.mode === "read",
          source: { ...(timeout ? { timeout: `${to.id} timeout` } : {}), idempotent: t.props.mode === "read" ? "mode=read" : "a memory write appends" },
        };
      }
      default:
        return {};
    }
  },
};
