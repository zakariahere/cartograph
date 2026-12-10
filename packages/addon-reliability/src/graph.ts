import { type Edge, type Element, type Model, type Props, type RuleCtx, byKey } from "@cartograph/core";
import { z } from "zod";
import type { Adapter, EdgeMapping, EdgeRole, FactKey, Facts, NodeRole } from "./port.ts";

export const LENS = "reliability";

const duration = z.string().regex(/^(\d+(ms|s|m|h|d)|none)$/, "use a duration like 500ms, 2s, 5m, or none");
const lag = z.string().regex(/^\d+(ms|s|m|h|d)$/, "use a duration like 30s or 5m");

/** What a design can declare about resilience on any mapped element or edge, as "reliability:<key>". */
export const facetProps = z.object({
  critical: z.boolean().optional().describe("For domains that have no criticality of their own."),
  timeout: duration.optional(),
  retries: z.int().min(0).optional(),
  backoff: z.enum(["none", "fixed", "exponential"]).optional(),
  idempotent: z.boolean().optional(),
  "circuit-breaker": z.boolean().optional(),
  fallback: z.string().optional().describe("What the caller does when the call fails, e.g. 'cached price'."),
  delivery: z.enum(["at-most-once", "at-least-once", "exactly-once"]).optional(),
  "failure-path": z.enum(["dead-letter", "skip", "stop", "none"]).optional(),
  instances: z.int().min(1).optional(),
  bulkhead: z.boolean().optional().describe("True when this service isolates its inputs (separate pools, consumers or quotas)."),
  "max-lag": lag.optional().describe("Lag at which an alert fires or backpressure applies."),
});

const FACET_TO_FACT: Record<keyof typeof facetProps.shape, FactKey> = {
  critical: "critical",
  timeout: "timeout",
  retries: "retries",
  backoff: "backoff",
  idempotent: "idempotent",
  "circuit-breaker": "circuitBreaker",
  fallback: "fallback",
  delivery: "delivery",
  "failure-path": "failurePath",
  instances: "instances",
  bulkhead: "bulkhead",
  "max-lag": "maxLag",
};

/** What the edge's own domain says wins over what the receiving domain's client defaults imply. */
const under = (base: Facts, top: Facts): Facts => ({ ...base, ...top, source: { ...(base.source ?? {}), ...(top.source ?? {}) } });

/** Explicit facet props win over what the domain implies; their source becomes "declared". */
const merge = (implied: Facts, declared: Props): Facts => {
  const out: Record<string, unknown> = { ...implied };
  const source: Record<string, string> = { ...(implied.source ?? {}) };
  for (const [k, v] of Object.entries(declared)) {
    const fact = FACET_TO_FACT[k as keyof typeof FACET_TO_FACT];
    if (!fact) continue;
    out[fact] = v;
    source[fact] = "declared";
  }
  return { ...(out as Facts), source };
};

export interface RNode {
  readonly el: Element;
  readonly role: NodeRole;
  readonly facts: Facts;
  readonly adapter: Adapter;
}

export interface REdge {
  readonly edge: Edge;
  readonly role: EdgeRole;
  /** Ends in data-flow order. */
  readonly src: string;
  readonly dst: string;
  readonly facts: Facts;
  readonly adapter: Adapter;
  /** Declared on the edge, or either end is critical. */
  readonly critical: boolean;
}

/** The model seen through the adapters: only what some adapter maps, in data-flow direction. */
export interface Graph {
  readonly model: Model;
  readonly nodes: ReadonlyMap<string, RNode>;
  readonly edges: readonly REdge[];
}

export const buildGraph = (m: Model, ctx: RuleCtx, adapters: readonly Adapter[]): Graph => {
  const nodeAdapter = new Map<string, Adapter>();
  const edgeAdapter = new Map<string, Adapter>();
  for (const a of adapters) {
    for (const k of Object.keys(a.nodes)) nodeAdapter.set(k, a);
    for (const k of Object.keys(a.edges)) edgeAdapter.set(k, a);
  }
  const nodes = new Map<string, RNode>();
  for (const id of [...m.elements.keys()].sort(byKey)) {
    const el = m.elements.get(id)!;
    const a = nodeAdapter.get(el.kind);
    if (!a) continue;
    nodes.set(id, { el, role: a.nodes[el.kind]!, adapter: a, facts: merge(a.facts(el, m, ctx), ctx.facet(el, LENS)) });
  }
  const edges: REdge[] = [];
  for (const id of [...m.edges.keys()].sort(byKey)) {
    const edge = m.edges.get(id)!;
    const a = edgeAdapter.get(edge.kind);
    if (!a || !nodes.has(edge.from) || !nodes.has(edge.to)) continue;
    const mapping = a.edges[edge.kind]!;
    const map: EdgeMapping | undefined = typeof mapping === "function" ? mapping(edge, m, ctx) : mapping;
    if (!map) continue;
    const [src, dst] = map.reverse ? [edge.to, edge.from] : [edge.from, edge.to];
    const target = nodes.get(dst)!.adapter;
    const implied =
      target !== a && target.inbound && (map.role === "call" || map.role === "send")
        ? under(target.inbound(edge, map.role, m, ctx), a.facts(edge, m, ctx))
        : a.facts(edge, m, ctx);
    const facts = merge(implied, ctx.facet(edge, LENS));
    const critical = facts.critical ?? (nodes.get(src)!.facts.critical === true || nodes.get(dst)!.facts.critical === true);
    edges.push({ edge, role: map.role, src, dst, facts, adapter: a, critical });
  }
  return { model: m, nodes, edges };
};

/** A flow: one entry point and everything its data reaches. */
export interface Flow {
  readonly id: string;
  readonly title: string;
  /** Element ids, entry first, then in the order the data reaches them. */
  readonly elements: readonly string[];
  readonly edges: readonly string[];
  readonly critical: boolean;
}

/**
 * Flows are derived, not drawn: an entry is a service that sends or calls and receives nothing.
 * Bounded by the number of entries, unlike every path through the graph.
 */
export const flows = (g: Graph): Flow[] => {
  const out = new Map<string, REdge[]>();
  const inbound = new Set<string>();
  for (const e of g.edges) {
    out.set(e.src, [...(out.get(e.src) ?? []), e]);
    if (e.role !== "dead-letter") inbound.add(e.dst);
  }
  const entries = [...g.nodes.values()].filter(
    (n) => n.role === "service" && !inbound.has(n.el.id) && (out.get(n.el.id) ?? []).some((e) => e.role === "send" || e.role === "call"),
  );
  return entries.map((entry) => {
    const seen = [entry.el.id];
    const edges: string[] = [];
    for (let i = 0; i < seen.length; i++)
      for (const e of out.get(seen[i]!) ?? []) {
        edges.push(e.edge.id);
        if (!seen.includes(e.dst)) seen.push(e.dst);
      }
    const critical = seen.some((id) => g.nodes.get(id)!.facts.critical === true) || g.edges.some((e) => edges.includes(e.edge.id) && e.critical);
    return { id: entry.el.id, title: entry.el.name, elements: seen, edges, critical };
  });
};

/** Every service, buffer and edge kind some adapter maps: where the facet may go. Infra takes none. */
export const mappedKinds = (adapters: readonly Adapter[]): string[] =>
  [
    ...new Set(
      adapters.flatMap((a) => [
        ...Object.entries(a.nodes)
          .filter(([, role]) => role !== "infra")
          .map(([k]) => k),
        ...Object.keys(a.edges),
      ]),
    ),
  ].sort(byKey);
