import type { Badge, Finding, Overlay, ScoreItem, Scorecard } from "@cartograph/core";
import { CHECKS, type LensResult } from "./checks.ts";
import { type Flow, type Graph, type REdge, flows } from "./graph.ts";
import { type CheckId, PRACTICES, type PracticeId } from "./port.ts";

export const grade = (score: number): string => (score >= 1 ? "A" : score >= 0.85 ? "B" : score >= 0.7 ? "C" : score >= 0.5 ? "D" : "E");

/** Rule ids whose findings count for a lens check: the check itself, plus the domain rules refining it. */
const rulesFor = (g: Graph, check: CheckId): Set<string> => {
  const out = new Set<string>([check]);
  for (const n of g.nodes.values()) for (const r of n.adapter.refines?.[check]?.rules ?? []) out.add(r);
  return out;
};

/**
 * One scorecard per flow. A practice applies when one of its checks looked at something in the
 * flow; it fails when a warning or error of its checks, or of a domain rule refining them, is
 * shown on something in the flow. Info findings are listed but do not fail a practice.
 */
export const scorecards = (g: Graph, lens: LensResult, all: readonly Finding[]): Scorecard[] => {
  const relevant = [...lens.findings, ...all.filter((f) => !f.rule.startsWith("reliability."))];
  return flows(g).map((flow) => scoreFlow(g, flow, lens, relevant));
};

/**
 * A finding counts for a flow when it is shown on something in the flow and, if it is about
 * an edge, that edge is in the flow: analytics reading payments is not the orders flow's problem.
 */
const belongs = (g: Graph, f: Finding, inFlow: ReadonlySet<string>): boolean =>
  inFlow.has(f.subjects[0]!) && f.subjects.filter((s) => g.model.edges.has(s)).every((s) => inFlow.has(s));

const scoreFlow = (g: Graph, flow: Flow, lens: LensResult, findings: readonly Finding[]): Scorecard => {
  const inFlow = new Set([...flow.elements, ...flow.edges]);
  const items: ScoreItem[] = [];
  for (const practice of Object.keys(PRACTICES) as PracticeId[]) {
    const checks = CHECKS.filter((c) => c.practice === practice);
    const applies = checks.some((c) => (lens.evaluated.get(c.id) ?? []).some((s) => inFlow.has(s)));
    const label = PRACTICES[practice];
    if (!applies) {
      items.push({ label, ref: practice, status: "n/a" });
      continue;
    }
    const rules = new Set(checks.flatMap((c) => [...rulesFor(g, c.id)]));
    const hits = findings.filter((f) => rules.has(f.rule) && belongs(g, f, inFlow));
    const failing = hits.filter((f) => f.severity !== "info");
    const shown = failing.length > 0 ? failing : hits;
    items.push({
      label,
      ref: practice,
      status: failing.length > 0 ? "fail" : "pass",
      ...(shown.length > 0
        ? { detail: (failing.length > 0 ? "" : "note: ") + shown[0]!.message + (shown.length > 1 ? ` (+${shown.length - 1} more)` : "") }
        : {}),
      ...(shown.length > 0 ? { subjects: [...new Set(shown.flatMap((f) => f.subjects))] } : {}),
    });
  }
  const applicable = items.filter((i) => i.status !== "n/a");
  const score = applicable.length === 0 ? 1 : applicable.filter((i) => i.status === "pass").length / applicable.length;
  return {
    id: flow.id,
    title: `${flow.title}${flow.critical ? " (critical)" : ""}`,
    score,
    grade: grade(score),
    subjects: [...flow.elements, ...flow.edges],
    items,
  };
};

const fmtRetries = (e: REdge): string | undefined => {
  const n = e.facts.retries;
  if (n === undefined || n === 0) return n === 0 ? "no retry" : undefined;
  const b = e.facts.backoff === "exponential" ? "exp" : e.facts.backoff === "fixed" ? "fixed" : "no backoff";
  return `retry ${n === Infinity ? "∞" : `${n}×`} ${b}`;
};

const title = (e: REdge, key: keyof NonNullable<REdge["facts"]["source"]>, what: string): string => {
  const src = e.facts.source?.[key];
  return src ? `${what} (${src})` : what;
};

/** Resilience on each edge, at a glance: what protects it, and what is missing where it matters. */
export const badges = (g: Graph): Record<string, Badge[]> => {
  const out: Record<string, Badge[]> = {};
  const add = (id: string, b: Badge) => (out[id] = [...(out[id] ?? []), b]);
  for (const e of g.edges) {
    const id = e.edge.id;
    const f = e.facts;
    const missing = e.critical ? "bad" : "warn";
    if (e.role === "call" || e.role === "send") {
      if (f.timeout && f.timeout !== "none") add(id, { text: `timeout ${f.timeout}`, tone: "good", title: title(e, "timeout", "timeout") });
      else add(id, { text: "no timeout", tone: missing });
      const r = fmtRetries(e);
      if (r) add(id, { text: r, tone: (f.retries ?? 0) > 0 && f.backoff !== "exponential" && f.backoff !== "fixed" ? missing : "good", title: title(e, "retries", r) });
      if ((f.retries ?? 0) > 0) add(id, f.idempotent ? { text: "idem", tone: "good", title: title(e, "idempotent", "idempotent") } : { text: "not idem", tone: missing });
      if (f.circuitBreaker) add(id, { text: "CB", tone: "good", title: "circuit breaker" });
      if (f.fallback) add(id, { text: "fallback", tone: "good", title: `fallback: ${f.fallback}` });
    }
    if (e.role === "receive") {
      const once = f.delivery === "exactly-once";
      add(id, { text: once ? "exactly once" : f.delivery === "at-most-once" ? "≤1×" : "≥1×", tone: "info", title: title(e, "delivery", f.delivery ?? "at-least-once") });
      if (!once && f.delivery !== "at-most-once") add(id, f.idempotent ? { text: "idem", tone: "good" } : { text: "not idem", tone: missing });
      const lag = f.maxLag ?? g.nodes.get(e.dst)!.facts.maxLag;
      if (lag) add(id, { text: `lag ≤ ${lag}`, tone: "good" });
      if (f.retries && f.retries > 0) {
        const r = fmtRetries(e)!;
        add(id, { text: r, tone: f.backoff === "exponential" || f.backoff === "fixed" ? "good" : missing });
      }
    }
  }
  for (const n of g.nodes.values()) {
    if (n.role !== "service") continue;
    if (n.facts.instances === 1 && n.facts.critical) add(n.el.id, { text: "single instance", tone: "bad" });
    if (n.facts.bulkhead) add(n.el.id, { text: "bulkhead", tone: "good" });
  }
  return out;
};

export const overlay = (g: Graph, lens: LensResult, all: readonly Finding[]): Overlay => ({
  title: "Reliability",
  badges: badges(g),
  scorecards: scorecards(g, lens, all).sort((a, b) => a.score - b.score || (a.id < b.id ? -1 : 1)),
});

const MARK = { pass: "ok  ", fail: "FAIL", "n/a": "n/a " } as const;

/** The scorecards as the tools answer: worst flow first, one line per practice. */
export const scoreText = (cards: readonly Scorecard[]): string => {
  if (cards.length === 0) return "no flows: a flow starts at a service that sends or calls and receives nothing";
  const lines = [`${cards.length} flow(s), worst first`];
  for (const c of cards) {
    const applicable = c.items.filter((i) => i.status !== "n/a");
    lines.push(`${c.grade} ${c.id} "${c.title}" ${applicable.filter((i) => i.status === "pass").length}/${applicable.length}`);
    for (const i of c.items) if (i.status !== "n/a") lines.push(`  ${MARK[i.status]} ${i.ref} ${i.label}${i.detail ? `: ${i.detail}` : ""}`);
  }
  return lines.join("\n");
};
