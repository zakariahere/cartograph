import { type Element, type Finding, type Model, type Rule, type RuleCtx, type Severity, byKey } from "@cartograph/core";
import { K } from "./kinds.ts";

export const els = (m: Model, kind: string): Element[] => [...m.elements.values()].filter((e) => e.kind === kind).sort((a, b) => byKey(a.id, b.id));

/** The elements at the far end of `kind` edges: `from` side when `id` is the `to` end, and back. */
const across = (m: Model, kind: string, id: string, side: "from" | "to"): Element[] =>
  [...m.edges.values()]
    .filter((e) => e.kind === kind && (side === "from" ? e.to === id : e.from === id))
    .map((e) => m.elements.get(side === "from" ? e.from : e.to)!)
    .sort((a, b) => byKey(a.id, b.id));

export const handlersOf = (m: Model, command: string) => across(m, K.handles, command, "from");
export const commandsOf = (m: Model, aggregate: string) => across(m, K.handles, aggregate, "to");
export const emittersOf = (m: Model, event: string) => across(m, K.emits, event, "from");

/** Events a command can cause: those its aggregate emits on it, or on any command when the edge does not say. */
export const resultsOf = (m: Model, command: string): Element[] => {
  const out = new Map<string, Element>();
  for (const a of handlersOf(m, command))
    for (const e of [...m.edges.values()].filter((x) => x.kind === K.emits && x.from === a.id)) {
      const on = typeof e.props.on === "string" ? e.props.on.split(",").map((s) => s.trim()) : undefined;
      if (!on || on.includes(command)) out.set(e.to, m.elements.get(e.to)!);
    }
  return [...out.values()].sort((a, b) => byKey(a.id, b.id));
};
export const issuersOf = (m: Model, command: string) => across(m, K.issues, command, "from");
export const issuedBy = (m: Model, id: string) => across(m, K.issues, id, "to");
export const projectionsOf = (m: Model, event: string) => across(m, K.projects, event, "from");
export const projectedFrom = (m: Model, projection: string) => across(m, K.projects, projection, "to");
export const reactorsOf = (m: Model, event: string) => across(m, K.reactsTo, event, "from");
export const reactsTo = (m: Model, id: string) => across(m, K.reactsTo, id, "to");
export const servedBy = (m: Model, query: string) => across(m, K.serves, query, "from");
export const servesOf = (m: Model, projection: string) => across(m, K.serves, projection, "to");
export const askersOf = (m: Model, query: string) => across(m, K.asks, query, "from");
export const channelsOf = (m: Model, msg: string) => across(m, K.publishedOn, msg, "to");
export const storesOf = (m: Model, id: string) => across(m, K.storedIn, id, "to");

const crit = (ctx: RuleCtx, ...xs: Element[]) => xs.some((x) => ctx.props(x).critical === true);
const ids = (xs: readonly Element[]) => xs.map((x) => x.id).join(", ");

export const rules: Rule[] = [
  {
    id: "cqrs.command-handler",
    doc: "A command is handled by exactly one aggregate: none means nothing happens, two means nobody owns the decision.",
    check: (m) =>
      els(m, K.command).flatMap((c): Finding[] => {
        const h = handlersOf(m, c.id);
        if (h.length === 1) return [];
        return [
          {
            severity: "error",
            rule: "cqrs.command-handler",
            subjects: [c.id, ...h.map((x) => x.id)],
            message: h.length === 0 ? `nobody handles ${c.id}: the intent goes nowhere` : `${c.id} is handled by ${ids(h)}: two aggregates decide the same thing and drift apart`,
            fix: h.length === 0 ? `link the aggregate that owns the decision: handles -> ${c.id}` : "keep one handler; the others react to its event",
          },
        ];
      }),
  },
  {
    id: "cqrs.event-owner",
    doc: "An event is a fact owned by the one aggregate that emits it.",
    check: (m) =>
      els(m, K.event).flatMap((e): Finding[] => {
        const em = emittersOf(m, e.id);
        if (em.length === 1) return [];
        if (em.length === 0)
          return [{ severity: "warn", rule: "cqrs.event-owner", subjects: [e.id], message: `nothing emits ${e.id}`, fix: `link its aggregate: emits -> ${e.id}` }];
        return [
          {
            severity: "error",
            rule: "cqrs.event-owner",
            subjects: [e.id, ...em.map((x) => x.id)],
            message: `${e.id} is emitted by ${ids(em)}: one fact, several owners, and consumers cannot tell whose it is`,
            fix: `one event per aggregate, e.g. ${em.map((x) => `${x.id}${e.id}`).slice(0, 2).join(" and ")}`,
          },
        ];
      }),
  },
  {
    id: "cqrs.dual-write",
    doc: "An aggregate that saves its state and publishes its events as two separate writes loses events, or publishes ones that never happened, when it crashes in between.",
    check: (m, ctx) =>
      els(m, K.event).flatMap((e): Finding[] => {
        const channels = channelsOf(m, e.id);
        if (channels.length === 0) return [];
        const pub = ctx.props(e).publication;
        if (pub === "outbox" || pub === "cdc") return [];
        return emittersOf(m, e.id).flatMap((a): Finding[] => {
          const stores = storesOf(m, a.id);
          if (stores.length === 0) return [];
          const how = pub === undefined ? "does not say how it publishes" : pub === "in-memory" ? "publishes from memory after the commit" : "publishes as a second write";
          return [
            {
              severity: pub === undefined ? "warn" : "error",
              rule: "cqrs.dual-write",
              subjects: [e.id, a.id, ...stores.map((s) => s.id), ...channels.map((c) => c.id)],
              message: `${a.id} saves to ${ids(stores)} and ${how} ${e.id} to ${ids(channels)}: a crash in between loses the event, or publishes one that was never saved`,
              fix: "publication=outbox (written in the state's transaction, relayed after) or publication=cdc (read from the store's change stream)",
            },
          ];
        });
      }),
  },
  {
    id: "cqrs.read-your-writes",
    doc: "A query that must show the caller its own write cannot be served by a projection updated after the fact.",
    check: (m, ctx) =>
      els(m, K.query)
        .filter((q) => ctx.props(q).consistency === "read-your-writes")
        .flatMap((q) =>
          servedBy(m, q.id)
            .filter((p) => ctx.props(p).consistency === "eventual")
            .map((p): Finding => {
              const events = projectedFrom(m, p.id);
              const writers = askersOf(m, q.id).filter((a) => issuedBy(m, a.id).some((c) => resultsOf(m, c.id).some((ev) => events.includes(ev))));
              return {
                severity: "error",
                rule: "cqrs.read-your-writes",
                subjects: [q.id, p.id, ...writers.map((w) => w.id)],
                message:
                  `${q.id} promises read-your-writes but ${p.id} catches up later from ${ids(events) || "its events"}` +
                  (writers.length ? `: ${ids(writers)} writes, reads back at once and does not see its own change` : ""),
                fix: `return the new version from the command and let ${q.id} wait until ${p.id} reaches it, or update ${p.id} in the command's transaction (consistency=same-transaction)`,
              };
            }),
        ),
  },
  {
    id: "cqrs.idempotent-handlers",
    doc: "Events arrive at least once: a projection or process manager that is not idempotent applies a redelivery twice.",
    check: (m, ctx) => {
      const out: Finding[] = [];
      for (const p of els(m, K.projection)) {
        const events = projectedFrom(m, p.id);
        const pp = ctx.props(p);
        if (events.length === 0 || pp.idempotent === true || pp.consistency === "same-transaction") continue;
        out.push({
          severity: crit(ctx, p, ...events) ? "error" : "warn",
          rule: "cqrs.idempotent-handlers",
          subjects: [p.id, ...events.map((e) => e.id)],
          message: `${p.id} applies ${ids(events)} without being idempotent: a redelivered event counts twice in the read model`,
          fix: `remember the last event version applied per entity and skip older ones, then idempotent=true`,
        });
      }
      for (const pm of els(m, K.process)) {
        const events = reactsTo(m, pm.id);
        if (events.length === 0 || ctx.props(pm).idempotent === true) continue;
        out.push({
          severity: crit(ctx, pm, ...events) ? "error" : "warn",
          rule: "cqrs.idempotent-handlers",
          subjects: [pm.id, ...events.map((e) => e.id)],
          message: `${pm.id} reacts to ${ids(events)} without being idempotent: a redelivered event issues its commands again`,
          fix: `derive each command's idempotency key from the event id, then idempotent=true`,
        });
      }
      return out;
    },
  },
  {
    id: "cqrs.command-idempotency",
    doc: "A command that can arrive twice needs an idempotency key: queued commands are redelivered, and external callers retry on a timeout whatever you planned.",
    check: (m, ctx) =>
      els(m, K.command).flatMap((c): Finding[] => {
        const p = ctx.props(c);
        if (p["idempotency.key"] !== undefined) return [];
        const external = issuersOf(m, c.id).filter((a) => a.kind === K.actor && ctx.props(a).external === true);
        const queued = p.transport === "async";
        if (!queued && external.length === 0) return [];
        return [
          {
            severity: crit(ctx, c, ...handlersOf(m, c.id)) ? "error" : "warn",
            rule: "cqrs.command-idempotency",
            subjects: [c.id, ...external.map((a) => a.id)],
            message: queued
              ? `${c.id} is queued and has no idempotency key: a redelivery runs it twice`
              : `${ids(external)} sends ${c.id} without an idempotency key: when its call times out it retries, and ${c.id} runs twice`,
            fix: `idempotency.key=<the caller's request or business id>, and have the handler return the first outcome for a repeat`,
          },
        ];
      }),
  },
  {
    id: "cqrs.aggregate-concurrency",
    doc: "Two commands on the same aggregate instance at once overwrite each other unless concurrency is controlled.",
    check: (m, ctx) =>
      els(m, K.aggregate).flatMap((a): Finding[] => {
        const p = ctx.props(a);
        if (p.concurrency !== "none" || commandsOf(m, a.id).length === 0) return [];
        const n = p.instances as number | undefined;
        if (n === 1) return [];
        return [
          {
            severity: n !== undefined && n > 1 ? "error" : "warn",
            rule: "cqrs.aggregate-concurrency",
            subjects: [a.id],
            message:
              n !== undefined
                ? `${a.id} runs ${n} instances with concurrency=none: two commands on the same ${a.name} both load, both save, and the first change is lost`
                : `${a.id} has concurrency=none and does not say it runs one instance: concurrent commands overwrite each other`,
            fix: "concurrency=optimistic (save only if the version is still the one loaded, retry the command otherwise)",
          },
        ];
      }),
  },
  {
    id: "cqrs.saga-compensation",
    doc: "A process manager spanning several aggregates must undo the steps already done when a later one fails: there is no transaction across aggregates.",
    check: (m, ctx) =>
      els(m, K.process).flatMap((pm): Finding[] => {
        if (ctx.props(pm).compensates === true) return [];
        const touched = new Set<string>();
        for (const e of reactsTo(m, pm.id)) for (const a of emittersOf(m, e.id)) touched.add(a.id);
        for (const c of issuedBy(m, pm.id)) for (const a of handlersOf(m, c.id)) touched.add(a.id);
        if (touched.size < 2) return [];
        const span = [...touched].sort(byKey);
        return [
          {
            severity: crit(ctx, pm) ? "error" : "warn",
            rule: "cqrs.saga-compensation",
            subjects: [pm.id, ...span],
            message: `${pm.id} spans ${span.join(", ")} without compensation: when a later step fails, the earlier ones stay done`,
            fix: "a compensating command per step (e.g. cancel what was issued), then compensates=true",
          },
        ];
      }),
  },
  {
    id: "cqrs.saga-deadline",
    doc: "A process manager waiting for the outcome of a command it issued needs a deadline, or it waits forever when the outcome never comes.",
    check: (m, ctx) =>
      els(m, K.process).flatMap((pm): Finding[] => {
        if (ctx.props(pm).deadline !== undefined) return [];
        const awaited = reactsTo(m, pm.id).filter((e) => issuedBy(m, pm.id).some((c) => resultsOf(m, c.id).includes(e)));
        if (awaited.length === 0) return [];
        return [
          {
            severity: "warn",
            rule: "cqrs.saga-deadline",
            subjects: [pm.id, ...awaited.map((e) => e.id)],
            message: `${pm.id} waits for ${ids(awaited)} with no deadline: if it never comes, the process hangs half done`,
            fix: "deadline=<how long the business waits>, and say what happens then",
          },
        ];
      }),
  },
  {
    id: "cqrs.unheard-event",
    doc: "An event nobody projects, reacts to or publishes: fine for an audit trail, otherwise dead weight.",
    check: (m) =>
      els(m, K.event).flatMap((e): Finding[] =>
        projectionsOf(m, e.id).length || reactorsOf(m, e.id).length || channelsOf(m, e.id).length
          ? []
          : [{ severity: "info" as Severity, rule: "cqrs.unheard-event", subjects: [e.id], message: `nobody listens to ${e.id}` }],
      ),
  },
];
