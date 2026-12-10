import type { Edge, Element, Model, RuleCtx } from "@cartograph/core";

/**
 * The port: the reliability vocabulary every domain add-on maps its kinds onto.
 * It is deliberately small and domain-free. The lens reasons only in these words;
 * what "acks=1" or "poison.strategy" mean stays in the domain's adapter.
 */

/**
 * service: runs code and has instances. buffer: holds messages between services (a topic, a queue).
 * store: holds data at rest (a table, a collection), written and read by calls.
 * message: a message type (a command, an event, a query) with no runtime of its own: flows pass
 * through it and no node check applies to it. infra: anything else (ignored).
 */
export type NodeRole = "service" | "buffer" | "store" | "message" | "infra";

/**
 * call: synchronous request/response. send: asynchronous write to a buffer.
 * receive: a service reading a buffer. dead-letter: where a receiver parks what it cannot process.
 * handoff: an in-process step with no network hop and no buffer: it carries a flow and takes no check.
 */
export type EdgeRole = "call" | "send" | "receive" | "dead-letter" | "handoff";

export type Backoff = "none" | "fixed" | "exponential";
export type Delivery = "at-most-once" | "at-least-once" | "exactly-once";
export type FailurePath = "dead-letter" | "skip" | "stop" | "none";

/**
 * What the lens knows about one element or edge. Absent means "not declared", which the lens
 * treats as "not there": a design that does not say it retries does not retry.
 */
export interface Facts {
  readonly critical?: boolean;
  /** A duration such as "2s", or "none". */
  readonly timeout?: string;
  /** Retries after the first attempt. Infinity: retried until the timeout. */
  readonly retries?: number;
  readonly backoff?: Backoff;
  readonly idempotent?: boolean;
  readonly circuitBreaker?: boolean;
  readonly fallback?: string;
  readonly delivery?: Delivery;
  readonly failurePath?: FailurePath;
  /** Copies of the data that survive a node loss. */
  readonly replicas?: number;
  /** True when a write is acknowledged only once it is replicated. */
  readonly durableWrites?: boolean;
  /** How long a buffer keeps messages: a duration, or "infinite". */
  readonly retention?: string;
  readonly instances?: number;
  readonly bulkhead?: boolean;
  /** Lag at which someone is alerted or backpressure applies, e.g. "5m". */
  readonly maxLag?: string;
  /** Where a value came from when it is not explicit, e.g. { timeout: "delivery.timeout.ms default" }. */
  readonly source?: Readonly<Partial<Record<FactKey, string>>>;
}

export type FactKey = Exclude<keyof Facts, "source">;

/** The Well-Architected reliability practices the lens scores against. */
export const PRACTICES = {
  "REL05-BP05": "Client timeouts",
  "REL05-BP03": "Limited retries with backoff",
  "REL04-BP04": "Idempotent operations",
  "REL05-BP01": "Graceful degradation",
  REL05: "A failure path for bad messages",
  "REL05-BP04": "Bounded, watched queues",
  REL10: "Fault isolation (bulkheads)",
  REL11: "Redundancy and durability",
} as const;

export type PracticeId = keyof typeof PRACTICES;

export const CHECK_IDS = [
  "reliability.no-timeout",
  "reliability.no-retry-policy",
  "reliability.retry-no-backoff",
  "reliability.retry-not-idempotent",
  "reliability.no-circuit-breaker",
  "reliability.no-failure-path",
  "reliability.unwatched-backlog",
  "reliability.no-bulkhead",
  "reliability.single-instance",
  "reliability.not-durable",
] as const;

export type CheckId = (typeof CHECK_IDS)[number];

export interface EdgeMapping {
  readonly role: EdgeRole;
  /** True when data flows from the edge's `to` to its `from` (e.g. "group consumes topic"). */
  readonly reverse?: boolean;
}

export type EdgeMapper = (edge: Edge, m: Model, ctx: RuleCtx) => EdgeMapping | undefined;

/**
 * The adapter: one per domain add-on, written by that add-on, because the domain knows its own
 * defaults and semantics. The lens never names a domain kind; it only reads adapters.
 */
export interface Adapter {
  /** The add-on whose kinds this adapter maps. */
  readonly addon: string;
  readonly nodes: Readonly<Record<string, NodeRole>>;
  /**
   * Edge kinds, mapped once, or per edge when the role depends on the design: a command sent
   * synchronously is a call, the same kind sent through a queue is a send. undefined: ignore this edge.
   */
  readonly edges: Readonly<Record<string, EdgeMapping | EdgeMapper>>;
  /** Facts the domain implies for an element or edge, its defaults included. The lens's facet props override them. */
  facts(target: Element | Edge, m: Model, ctx: RuleCtx): Facts;
  /**
   * Facts this domain implies for a call or send from another domain that ends at one of its
   * nodes: the defaults of its own client or driver. They fill what the edge's adapter leaves open.
   */
  inbound?(edge: Edge, role: EdgeRole, m: Model, ctx: RuleCtx): Facts;
  /** Lens checks this add-on's own rules already make, more precisely. */
  readonly refines?: Readonly<Partial<Record<CheckId, Refinement>>>;
}

/**
 * "My rules already check this, better, on these kinds." The lens skips the check where its
 * finding would be shown on one of the kinds, and scores the rules' findings in its place,
 * so nothing is checked twice and nothing falls between the two.
 */
export interface Refinement {
  readonly rules: readonly string[];
  readonly kinds: readonly string[];
}
