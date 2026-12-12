import { type AddOn, type AddOnPackage, type Model, type RuleCtx, type ToolSpec, OpError } from "@cartograph/core";
import { z } from "zod";
import { CHECKS, type LensResult, runChecks } from "./checks.ts";
import { type Graph, LENS, buildGraph, facetProps, mappedKinds } from "./graph.ts";
import type { Adapter } from "./port.ts";
import { overlay, scoreText, scorecards } from "./score.ts";

export * from "./port.ts";
export { type Flow, type Graph, buildGraph, facetProps, flows } from "./graph.ts";
export { CHECKS, runChecks } from "./checks.ts";
export { grade, scoreText, scorecards } from "./score.ts";

/**
 * The reliability lens: a cross-cutting add-on with no kinds of its own. It sees the model only
 * through the adapters the enabled add-ons contribute to its extension point, so neither
 * the core nor the lens ever names a domain.
 */
export const reliability = (adapters: readonly Adapter[]): AddOn => {
  // Models are immutable values: one graph and one check run per model version.
  const cache = new WeakMap<Model, { g: Graph; lens: LensResult }>();
  const analyse = (m: Model, ctx: RuleCtx) => {
    let hit = cache.get(m);
    if (!hit) {
      const g = buildGraph(m, ctx, adapters);
      hit = { g, lens: runChecks(g) };
      cache.set(m, hit);
    }
    return hit;
  };

  const score: ToolSpec = {
    name: "reliability_score",
    description:
      "Grade every flow (an entry service and everything its data reaches) against the Well-Architected reliability practices: " +
      "timeouts, retries with backoff, idempotency, graceful degradation, failure paths, watched queues, bulkheads, redundancy. " +
      "Worst flow first, one line per practice with the first problem. Declare resilience with 'reliability:<key>' props " +
      "(timeout, retries, backoff, idempotent, circuit-breaker, fallback, failure-path, instances, bulkhead, max-lag) via model_upsert or model_link.",
    input: {
      model: z.string().optional().describe("Model name. Optional when the workspace has one model."),
      flow: z.string().optional().describe("Entry element id of one flow."),
    },
    readOnly: true,
    run: async (a, { workspace: ws }) => {
      const m = await ws.model(a.model as string | undefined);
      const ctx = ws.registry.ruleCtx;
      const { g, lens } = analyse(m, ctx);
      let cards = scorecards(g, lens, ws.registry.validate(m)).sort((x, y) => x.score - y.score || (x.id < y.id ? -1 : 1));
      if (a.flow !== undefined) {
        cards = cards.filter((c) => c.id === a.flow);
        if (cards.length === 0) throw new OpError(`no flow starts at "${String(a.flow)}"`);
      }
      return { text: scoreText(cards) };
    },
  };

  return {
    id: LENS,
    doc:
      "Reliability lens across every add-on that ships an adapter: spots missing timeouts, retry storms, non-idempotent retries, " +
      "missing failure paths, unwatched backlogs, missing bulkheads and single points of failure, and grades each flow.",
    elementTypes: [],
    edgeTypes: [],
    facet: {
      doc: "Resilience a design declares on a call, send, receive or service: timeouts, retries, backoff, idempotency, breakers, fallbacks, instances, bulkheads, lag alarms.",
      props: facetProps,
      on: mappedKinds(adapters),
    },
    rules: CHECKS.map((c) => ({
      id: c.id,
      doc: `${c.doc} [${c.practice}]`,
      check: (m, ctx) => analyse(m, ctx).lens.findings.filter((f) => f.rule === c.id),
    })),
    overlay: (m, ctx, findings) => {
      const { g, lens } = analyse(m, ctx);
      return overlay(g, lens, findings);
    },
    tools: [score],
    importers: [
      { id: "reliability.resilience4j", doc: "Later: read Resilience4j retry, timelimiter, circuitbreaker and bulkhead config into reliability: props." },
      { id: "reliability.play-ws", doc: "Later: read Play WS client timeouts and retries into reliability: props on calls." },
    ],
  };
};

/** Where domain add-ons plug their adapter in: `contributes: { "reliability.adapter": … }`. */
export const ADAPTER_POINT = "reliability.adapter";

/** The package as a host loads it: the lens over every adapter the enabled add-ons contribute. */
export const cartograph: AddOnPackage = {
  contract: 1,
  id: "reliability",
  create: (_options, ctx) => reliability(ctx.contributions<Adapter>(ADAPTER_POINT)),
};
