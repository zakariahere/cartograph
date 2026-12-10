import type { EdgeType, ElementType } from "@cartograph/core";
import { z } from "zod";

export const K = {
  actor: "cqrs.actor",
  command: "cqrs.command",
  aggregate: "cqrs.aggregate",
  event: "cqrs.event",
  projection: "cqrs.projection",
  query: "cqrs.query",
  process: "cqrs.process_manager",
  issues: "cqrs.issues",
  handles: "cqrs.handles",
  emits: "cqrs.emits",
  projects: "cqrs.projects",
  reactsTo: "cqrs.reacts_to",
  asks: "cqrs.asks",
  serves: "cqrs.serves",
  publishedOn: "cqrs.published_on",
  storedIn: "cqrs.stored_in",
} as const;

const critical = z.boolean().default(false);
const poison = z
  .enum(["none", "skip", "park", "stop"])
  .default("none")
  .describe("What the handler does with a message that always fails: skip it, park it aside, or stop.");

export const elementTypes: ElementType[] = [
  {
    kind: K.actor,
    doc: "Who issues commands and asks queries: a person's UI, a partner system, a scheduler.",
    props: z.object({
      external: z.boolean().default(false).describe("True for a system outside your control, e.g. a partner."),
      critical,
    }),
  },
  {
    kind: K.command,
    doc: "An intent to change state, named in the imperative (BindPolicy). Handled by exactly one aggregate.",
    props: z.object({
      transport: z.enum(["sync", "async"]).default("sync").describe("sync: the caller waits for the outcome. async: it is queued."),
      "idempotency.key": z.string().optional().describe("What makes a repeat harmless, e.g. quoteId. Absent = a retry runs it twice."),
      critical,
    }),
    short: { transport: "via", "idempotency.key": "idem" },
  },
  {
    kind: K.aggregate,
    doc: "A consistency boundary: it handles commands, enforces invariants and emits events.",
    props: z.object({
      persistence: z.enum(["state", "event-sourced"]).default("state").describe("state: current state is saved. event-sourced: the events are the state."),
      concurrency: z.enum(["none", "optimistic", "pessimistic"]).default("none").describe("How two commands on the same instance are kept apart."),
      instances: z.int().min(1).optional().describe("Replicas of the service hosting it."),
      critical,
    }),
    short: { persistence: "store", concurrency: "cc" },
  },
  {
    kind: K.event,
    doc: "A fact that happened, named in the past tense (PolicyIssued). Owned by the one aggregate that emits it.",
    props: z.object({
      publication: z
        .enum(["outbox", "cdc", "direct", "in-memory"])
        .optional()
        .describe("How it leaves the aggregate's transaction: outbox or cdc are atomic with the state; direct is a second write; in-memory dies with the process."),
      version: z.int().min(1).optional().describe("Schema version."),
      critical,
    }),
    short: { publication: "pub", version: "v" },
  },
  {
    kind: K.projection,
    doc: "A read model built from events, shaped for the queries it serves.",
    props: z.object({
      consistency: z.enum(["eventual", "same-transaction"]).default("eventual").describe("same-transaction: updated in the command's own transaction."),
      idempotent: z.boolean().default(false).describe("True when applying the same event twice changes nothing."),
      poison,
      instances: z.int().min(1).optional(),
      critical,
    }),
    short: { consistency: "cons", idempotent: "idem" },
  },
  {
    kind: K.query,
    doc: "A question asked of a read model (GetPartnerPolicies). It never changes state.",
    props: z.object({
      consistency: z
        .enum(["eventual", "read-your-writes"])
        .default("eventual")
        .describe("read-your-writes: whoever just wrote must see the write in the answer."),
      critical,
    }),
    short: { consistency: "cons" },
  },
  {
    kind: K.process,
    doc: "A process manager (saga): reacts to events and issues commands, to run a process across aggregates.",
    props: z.object({
      compensates: z.boolean().default(false).describe("True when a failed step undoes the steps already done."),
      deadline: z
        .string()
        .regex(/^\d+(ms|s|m|h|d)$/, "use a duration like 30s, 15m, 24h")
        .optional()
        .describe("How long it waits for the next event before acting."),
      idempotent: z.boolean().default(false),
      poison,
      instances: z.int().min(1).optional(),
      critical,
    }),
    short: { compensates: "comp", idempotent: "idem" },
  },
];

/**
 * The bridges to physical add-ons are given by whoever composes the add-ons, so CQRS never names
 * one: `channels` can carry a command or an event (e.g. a topic), `stores` can hold a read model
 * or an aggregate (e.g. a collection). With no targets, the bridge edge kind is left out.
 */
export interface Bridges {
  readonly channels?: readonly string[];
  readonly stores?: readonly string[];
}

export const edgeTypes = (b: Bridges): EdgeType[] => [
  { kind: K.issues, doc: "Issues a command.", from: [K.actor, K.process], to: [K.command] },
  { kind: K.handles, doc: "This aggregate handles that command.", from: [K.aggregate], to: [K.command] },
  {
    kind: K.emits,
    doc: "This aggregate emits that event.",
    from: [K.aggregate],
    to: [K.event],
    props: z.object({
      on: z
        .string()
        .regex(/^\s*[\w.-]+(\s*,\s*[\w.-]+)*\s*$/, "command ids, comma-separated")
        .optional()
        .describe("The commands that cause it. Absent: any command of the aggregate may."),
    }),
  },
  { kind: K.projects, doc: "This projection is built from that event.", from: [K.projection], to: [K.event] },
  { kind: K.reactsTo, doc: "This process manager reacts to that event.", from: [K.process], to: [K.event] },
  { kind: K.asks, doc: "Asks a query.", from: [K.actor, K.process], to: [K.query] },
  { kind: K.serves, doc: "This projection answers that query.", from: [K.projection], to: [K.query] },
  ...(b.channels?.length
    ? [{ kind: K.publishedOn, doc: "This command or event travels on that channel.", from: [K.command, K.event], to: [...b.channels] }]
    : []),
  ...(b.stores?.length ? [{ kind: K.storedIn, doc: "This read model or aggregate is saved in that store.", from: [K.projection, K.aggregate], to: [...b.stores] }] : []),
];
