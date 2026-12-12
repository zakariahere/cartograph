import type { Element, Model, RuleCtx } from "@cartograph/core";
import { OpError } from "@cartograph/core";
import { capOf, callees, fmt, into, ms, out, outEdges, pattern, retriesOf, steps, timeoutOf } from "./graph.ts";
import { K } from "./kinds.ts";

/**
 * The worst case of one request, worked out from the pattern. This is where the patterns really
 * differ: a ReAct loop pays one LLM call per step and re-reads its growing scratchpad each time,
 * while ReWOO plans every step in one call and solves in one more, whatever the number of steps.
 */
export interface Budget {
  readonly llmCalls: number;
  readonly toolCalls: number;
  readonly memoryCalls: number;
  /** Worst-case latency in ms; undefined when some call on the way has no timeout. */
  readonly ms: number | undefined;
  /** Why the latency is unknown or unbounded. */
  readonly gaps: readonly string[];
  readonly lines: readonly string[];
}

const ZERO: Budget = { llmCalls: 0, toolCalls: 0, memoryCalls: 0, ms: 0, gaps: [], lines: [] };

/** n x ms, where 0 x anything is 0 (no calls, no wait) and unknown stays unknown. */
const times = (n: number, t: number | undefined) => (n === 0 || t === 0 ? 0 : t === undefined ? undefined : n * t);
/** n x count, where Infinity x 0 is 0: an unbounded loop over nothing calls nothing. */
const mul = (n: number, x: number) => (x === 0 ? 0 : n * x);
const plus = (a: number | undefined, b: number | undefined) => (a === undefined || b === undefined ? undefined : a + b);
const max = (xs: (number | undefined)[]) => (xs.some((x) => x === undefined) ? undefined : Math.max(0, ...(xs as number[])));
const uniq = (xs: readonly string[]) => [...new Set(xs)];

const sum = (bs: readonly Budget[], latency: "sum" | "max"): Budget => ({
  llmCalls: bs.reduce((n, b) => n + b.llmCalls, 0),
  toolCalls: bs.reduce((n, b) => n + b.toolCalls, 0),
  memoryCalls: bs.reduce((n, b) => n + b.memoryCalls, 0),
  ms: latency === "sum" ? bs.reduce<number | undefined>((t, b) => plus(t, b.ms), 0) : max(bs.map((b) => b.ms)),
  gaps: uniq(bs.flatMap((b) => b.gaps)),
  lines: bs.flatMap((b) => b.lines),
});

/** The worst of several alternatives (a router's branches, a loop's tools): each count and the latency at its max. */
const worst = (bs: readonly Budget[]): Budget =>
  bs.length === 0
    ? ZERO
    : {
        llmCalls: Math.max(...bs.map((b) => b.llmCalls)),
        toolCalls: Math.max(...bs.map((b) => b.toolCalls)),
        memoryCalls: Math.max(...bs.map((b) => b.memoryCalls)),
        ms: max(bs.map((b) => b.ms)),
        gaps: uniq(bs.flatMap((b) => b.gaps)),
        lines: bs.flatMap((b) => b.lines),
      };

const scale = (n: number, b: Budget): Budget => ({
  llmCalls: mul(n, b.llmCalls),
  toolCalls: mul(n, b.toolCalls),
  memoryCalls: mul(n, b.memoryCalls),
  ms: times(n, b.ms),
  gaps: b.gaps,
  lines: b.lines,
});

/** One model call: its timeout, times its attempts. */
const llmCall = (m: Model, ctx: RuleCtx, agent: Element, role?: string): Budget => {
  const all = outEdges(m, agent.id, K.usesLlm);
  // The model for this role, or any of the agent's models when none is marked for it.
  const fit = all.filter((e) => role === undefined || e.props.role === undefined || e.props.role === role || e.props.role === "main");
  const ls = (fit.length ? fit : all).map((e) => m.elements.get(e.to)!);
  if (ls.length === 0) return { ...ZERO, llmCalls: 1, ms: undefined, gaps: [`${agent.id} has no model`] };
  return worst(
    ls.map((l) => {
      const p = ctx.props(l);
      const t = ms(p.timeout);
      return { ...ZERO, llmCalls: 1, ms: times(1 + Number(p.retries ?? 0), t), gaps: t === undefined ? [`${l.id} has no timeout`] : [] };
    }),
  );
};

export const budget = (m: Model, ctx: RuleCtx, agentId: string, depth = 0, stack: readonly string[] = []): Budget => {
  const a = m.elements.get(agentId);
  if (!a || a.kind !== K.agent) throw new OpError(`not an agent: ${agentId}`);
  const pad = "  ".repeat(depth);
  if (stack.includes(a.id)) return { ...ZERO, ms: Infinity, gaps: [`${a.id} calls itself back: ${[...stack, a.id].join(" -> ")}`], lines: [`${pad}${a.id} (cycle)`] };
  const inner = [...stack, a.id];
  const retries = retriesOf(ctx, a)?.value ?? 0;

  /** One call to something the agent can call, with its retries. */
  const call = (t: Element): Budget => {
    if (t.kind === K.agent) return budget(m, ctx, t.id, depth + 1, inner);
    const to = timeoutOf(ctx, a, t);
    const each = ms(to?.value);
    return {
      ...ZERO,
      toolCalls: 1 + retries,
      ms: times(1 + retries, each),
      gaps: each === undefined ? [`${t.id} has no timeout`] : [],
      lines: [`${pad}  ${t.id}: ${to ? `${to.value} (${to.source})` : "no timeout"}${retries ? `, ${1 + retries} attempts` : ""}`],
    };
  };

  // Memory: a read before answering and a write after, or one of them.
  const mem = sum(
    outEdges(m, a.id, K.remembers).map((e) => {
      const n = e.props.mode === "read-write" || e.props.mode === undefined ? 2 : 1;
      const t = ms(ctx.props(m.elements.get(e.to)!).timeout);
      return { ...ZERO, memoryCalls: n, ms: times(n, t), gaps: t === undefined ? [`${e.to} has no timeout`] : [] };
    }),
    "sum",
  );
  const memory = mem.memoryCalls;
  const p = pattern(ctx, a);
  const cap = capOf(ctx, a);
  let b: Budget;
  let head: string;

  switch (p) {
    case "react":
    case "tool-calling":
    case "responses": {
      const tool = worst(callees(m, a.id).map(call));
      const llm = llmCall(m, ctx, a);
      b = sum([scale(cap.value + 1, llm), scale(cap.value, tool)], "sum");
      if (cap.value === Infinity) b = { ...b, gaps: [...b.gaps, `${a.id} has no loop cap`] };
      head = `${a.id} ${p}, cap ${cap.value === Infinity ? "none" : cap.value} (${cap.source}): ${cap.value === Infinity ? "unbounded" : cap.value + 1} LLM calls, the scratchpad re-sent each time`;
      break;
    }
    case "rewoo": {
      const tool = worst(callees(m, a.id).map(call));
      const plan = llmCall(m, ctx, a, "planner");
      const solve = llmCall(m, ctx, a, "solver");
      b = sum([plan, scale(cap.value, tool), solve], "sum");
      if (cap.value === Infinity) b = { ...b, gaps: [...b.gaps, `${a.id}: the planner decides how many steps; cap them with max-tool-calls`] };
      head = `${a.id} rewoo, ${cap.value === Infinity ? "steps uncapped" : `${cap.value} steps`} (${cap.source}): 2 LLM calls, plan then solve`;
      break;
    }
    case "reasoning": {
      const agents = callees(m, a.id).filter((c) => c.kind === K.agent);
      b = sum([llmCall(m, ctx, a, "planner"), ...agents.map(call)], "sum");
      head = `${a.id} reasoning: 1 thinking call, then ${agents.map((x) => x.id).join(", ") || "no inner agent"}`;
      break;
    }
    case "router": {
      const branches = out(m, a.id, K.routesTo);
      b = sum([llmCall(m, ctx, a, "router"), worst(branches.map(call))], "sum");
      head = `${a.id} router: 1 LLM call, then the worst of ${branches.length} branch(es)`;
      break;
    }
    case "sequential":
      b = sum(steps(m, a.id).map(call), "sum");
      head = `${a.id} sequential: ${steps(m, a.id).length} steps, one after the other`;
      break;
    case "parallel":
      b = sum(callees(m, a.id).map(call), "max");
      head = `${a.id} parallel: ${callees(m, a.id).length} steps at once, as slow as the slowest`;
      break;
  }
  const total = sum([b, mem], "sum");
  return { ...total, lines: [`${pad}${head}${memory ? `, ${mem.memoryCalls} memory call(s)` : ""}`, ...b.lines] };
};

export const budgetText = (m: Model, ctx: RuleCtx, agentId: string): string => {
  const b = budget(m, ctx, agentId);
  const a = m.elements.get(agentId)!;
  const limit = ms(ctx.props(a)["latency-budget"]);
  const verdict =
    limit === undefined
      ? "no latency-budget declared"
      : b.ms === undefined
        ? `budget ${fmt(limit)}: cannot be proved, some calls have no timeout`
        : b.ms === Infinity
          ? `no worst case at all against a ${fmt(limit)} budget`
          : b.ms > limit
            ? `OVER budget ${fmt(limit)} by ${fmt(b.ms - limit)}`
            : `within budget ${fmt(limit)}`;
  const n = (x: number) => (x === Infinity ? "unbounded" : String(x));
  return [
    `${a.id} worst case per request`,
    `  LLM calls ${n(b.llmCalls)}, tool calls ${n(b.toolCalls)}, memory calls ${n(b.memoryCalls)}`,
    `  latency ${fmt(b.ms)}: ${verdict}`,
    ...b.gaps.map((g) => `  gap: ${g}`),
    ...(into(m, a.id, K.usesTool).length ? [`  note: ${a.id} is also called by other agents, whose budgets include this one`] : []),
    "breakdown:",
    ...b.lines.map((l) => `  ${l}`),
  ].join("\n");
};
