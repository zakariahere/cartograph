import type { Adapter, EdgeMapping, FailurePath, Facts } from "@cartograph/addon-reliability";
import type { Edge, Element, Model, RuleCtx } from "@cartograph/core";
import { K } from "./kinds.ts";

/**
 * CQRS seen by the reliability lens. Commands, events and queries are message types: the flow
 * passes through them. Aggregates, projections and process managers run code. Whether a hop is
 * a network call, a queue or an in-process step depends on the design (a command's transport, a
 * projection's consistency), so those edges are mapped per edge. Where an event is published or
 * a read model is saved belongs to the physical add-on at the other end of the bridge: its own
 * adapter says what its client does by default.
 */

const isEdge = (t: Element | Edge): t is Edge => "from" in t;
const POISON: Record<string, FailurePath> = { none: "none", skip: "skip", park: "dead-letter", stop: "stop" };
const transport = (m: Model, ctx: RuleCtx, command: string) => {
  const c = m.elements.get(command);
  return c ? ctx.props(c).transport : "sync";
};

const byTransport =
  (sync: EdgeMapping, async: EdgeMapping) =>
  (e: Edge, m: Model, ctx: RuleCtx): EdgeMapping =>
    transport(m, ctx, e.to) === "async" ? async : sync;

const elementFacts = (ctx: RuleCtx, el: Element): Facts => {
  const p = ctx.props(el);
  const critical = p.critical === true;
  switch (el.kind) {
    case K.aggregate:
      return { critical, ...(p.instances !== undefined ? { instances: Number(p.instances), source: { instances: "instances" } } : {}) };
    case K.projection:
    case K.process:
      return {
        critical,
        failurePath: POISON[String(p.poison)] ?? "none",
        ...(p.instances !== undefined ? { instances: Number(p.instances) } : {}),
        source: { failurePath: "poison" },
      };
    default:
      return { critical };
  }
};

const handlerIdempotent = (ctx: RuleCtx, handler: Element): Facts => ({
  delivery: "at-least-once",
  idempotent: ctx.props(handler).idempotent === true,
  source: { delivery: "events are redelivered after a crash", idempotent: "idempotent" },
});

const keyed = (ctx: RuleCtx, command: Element | undefined): Facts => {
  const key = command ? ctx.props(command)["idempotency.key"] : undefined;
  return key ? { idempotent: true, source: { idempotent: `idempotency.key=${key}` } } : {};
};

export const cqrsReliability: Adapter = {
  addon: "cqrs",
  nodes: {
    [K.actor]: "service",
    [K.command]: "message",
    [K.aggregate]: "service",
    [K.event]: "message",
    [K.projection]: "service",
    [K.query]: "message",
    [K.process]: "service",
  },
  edges: {
    [K.issues]: byTransport({ role: "call" }, { role: "send" }),
    [K.handles]: byTransport({ role: "handoff", reverse: true }, { role: "receive", reverse: true }),
    [K.emits]: { role: "handoff" },
    [K.projects]: (e, m, ctx) =>
      ctx.props(m.elements.get(e.from)!).consistency === "same-transaction" ? { role: "handoff", reverse: true } : { role: "receive", reverse: true },
    [K.reactsTo]: { role: "receive", reverse: true },
    [K.asks]: { role: "call" },
    [K.serves]: { role: "handoff", reverse: true },
    [K.publishedOn]: { role: "send" },
    [K.storedIn]: { role: "call" },
  },
  facts: (t, m, ctx) => {
    if (!isEdge(t)) return elementFacts(ctx, t);
    switch (t.kind) {
      case K.issues:
        return keyed(ctx, m.elements.get(t.to));
      case K.handles:
        return { delivery: "at-least-once", ...keyed(ctx, m.elements.get(t.to)) };
      case K.asks:
        return { idempotent: true, source: { idempotent: "a query changes nothing" } };
      case K.projects:
      case K.reactsTo:
        return handlerIdempotent(ctx, m.elements.get(t.from)!);
      default:
        return {};
    }
  },
  refines: {
    "reliability.retry-not-idempotent": { rules: ["cqrs.idempotent-handlers", "cqrs.command-idempotency"], kinds: [K.projection, K.process, K.command] },
  },
};
