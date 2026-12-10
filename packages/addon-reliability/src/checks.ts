import type { Finding, Severity } from "@cartograph/core";
import type { Graph, REdge, RNode } from "./graph.ts";
import type { CheckId, PracticeId } from "./port.ts";

/**
 * The lens's own checks, all in port words. Each one says which subjects it looked at
 * (so the score knows where a practice applies) and what it found.
 */
export interface CheckResult {
  readonly evaluated: readonly string[];
  readonly findings: readonly Finding[];
}

export interface Check {
  readonly id: CheckId;
  readonly practice: PracticeId;
  readonly doc: string;
  readonly run: (g: Graph) => CheckResult;
}

const sev = (critical: boolean): Severity => (critical ? "warn" : "info");
const isRetrying = (e: REdge) => (e.facts.retries ?? 0) > 0;
const times = (n: number) => (n === Infinity ? "until the timeout" : `${n}x`);
const touchesCritical = (g: Graph, n: RNode) =>
  n.facts.critical === true || g.edges.some((e) => e.critical && (e.src === n.el.id || e.dst === n.el.id));
const verb: Record<REdge["role"], string> = { call: "calls", send: "writes to", receive: "reads", "dead-letter": "dead-letters to", handoff: "hands to" };

/** Subjects of an edge finding: the service that acts, then the other end, then the edge. */
const subjects = (e: REdge) => (e.role === "receive" ? [e.dst, e.src, e.edge.id] : [e.src, e.dst, e.edge.id]);
const actor = (e: REdge) => (e.role === "receive" ? e.dst : e.src);
const other = (e: REdge) => (e.role === "receive" ? e.src : e.dst);

const edgeCheck = (
  id: CheckId,
  practice: PracticeId,
  doc: string,
  applies: (e: REdge, g: Graph) => boolean,
  find: (e: REdge, g: Graph) => Omit<Finding, "rule" | "subjects"> | undefined,
): Check => ({
  id,
  practice,
  doc,
  run: (g) => {
    const edges = g.edges.filter((e) => applies(e, g));
    return {
      evaluated: edges.map((e) => e.edge.id),
      findings: edges.flatMap((e) => {
        const f = find(e, g);
        return f ? [{ ...f, rule: id, subjects: subjects(e) }] : [];
      }),
    };
  },
});

/**
 * Where a receiver really reads from: a message type sent onto a buffer is read from that buffer.
 * Two message types on the same topic are one input, and share its retention.
 */
export const carrier = (g: Graph, id: string): string => {
  if (g.nodes.get(id)?.role !== "message") return id;
  const onto = g.edges.find((e) => e.src === id && e.role === "send" && g.nodes.get(e.dst)?.role === "buffer");
  return onto ? onto.dst : id;
};

const outbound = (e: REdge) => e.role === "call" || e.role === "send";
const receiving = (e: REdge) => e.role === "receive";

export const CHECKS: readonly Check[] = [
  edgeCheck(
    "reliability.no-timeout",
    "REL05-BP05",
    "A call or send with no timeout: a slow dependency holds the caller's threads and connections until they run out.",
    outbound,
    (e) =>
      e.facts.timeout === undefined || e.facts.timeout === "none"
        ? {
            severity: sev(e.critical),
            message: `${e.src} ${verb[e.role]} ${e.dst} with no timeout: when ${e.dst} is slow, ${e.src} waits with it`,
            fix: `reliability:timeout on ${e.edge.id}, shorter than ${e.src}'s own callers wait`,
          }
        : undefined,
  ),
  edgeCheck(
    "reliability.no-retry-policy",
    "REL05-BP03",
    "A call or send with no retry policy at all: decide between retrying with backoff and failing fast.",
    outbound,
    (e) =>
      e.facts.retries === undefined
        ? {
            severity: sev(e.critical),
            message: `${e.src} ${verb[e.role]} ${e.dst} with no retry policy: a transient error becomes a failed request`,
            fix: `reliability:retries=2 with reliability:backoff=exponential, or reliability:retries=0 to fail fast on purpose`,
          }
        : undefined,
  ),
  edgeCheck(
    "reliability.retry-no-backoff",
    "REL05-BP03",
    "Retries without backoff turn a brief outage into a retry storm that keeps the dependency down.",
    (e) => e.role !== "dead-letter" && e.role !== "handoff",
    (e) =>
      isRetrying(e) && (e.facts.backoff === undefined || e.facts.backoff === "none")
        ? {
            severity: sev(e.critical),
            message: `${actor(e)} retries ${times(e.facts.retries!)} against ${other(e)} with no backoff: every client retries at once during an outage`,
            fix: `reliability:backoff=exponential (with jitter) on ${e.edge.id}`,
          }
        : undefined,
  ),
  edgeCheck(
    "reliability.retry-not-idempotent",
    "REL04-BP04",
    "A retried write, or an at-least-once delivery, must be idempotent or it duplicates its effect.",
    (e) => (outbound(e) && isRetrying(e)) || (receiving(e) && e.facts.delivery !== "exactly-once" && e.facts.delivery !== "at-most-once"),
    (e) => {
      if (e.facts.idempotent === true) return undefined;
      if (receiving(e))
        return {
          severity: sev(e.critical),
          message: `${e.dst} gets ${e.src} at least once but its processing is not declared idempotent: a redelivery after a crash or rebalance applies twice`,
          fix: `make the handler idempotent (dedupe on a key) and set reliability:idempotent=true on ${e.edge.id}`,
        };
      return {
        severity: sev(e.critical),
        message: `${e.src} retries ${times(e.facts.retries!)} on ${e.dst} without idempotency: a retry after a lost response writes twice`,
        fix: `send an idempotency key, or use the platform's idempotent mode, then reliability:idempotent=true`,
      };
    },
  ),
  edgeCheck(
    "reliability.no-circuit-breaker",
    "REL05-BP01",
    "A synchronous dependency with neither a circuit breaker nor a fallback makes the caller fail whenever it fails. " +
      "A caller that works off a buffer is exempt: nobody waits on it, so it degrades by falling behind. So is a write to a store: " +
      "a service's own data is part of it, and its callers are the ones to degrade.",
    (e, g) => e.role === "call" && g.nodes.get(e.dst)?.role !== "store" && !g.edges.some((x) => x.role === "receive" && x.dst === e.src),
    (e) =>
      e.facts.circuitBreaker !== true && e.facts.fallback === undefined
        ? {
            severity: sev(e.critical),
            message: `${e.src} hard-depends on ${e.dst}: no circuit breaker and no fallback, so ${e.dst} down means ${e.src} down`,
            fix: `reliability:circuit-breaker=true and a reliability:fallback on ${e.edge.id}`,
          }
        : undefined,
  ),
  {
    id: "reliability.no-failure-path",
    practice: "REL05",
    doc: "A receiver needs a plan for a message that always fails: a dead-letter destination, or an explicit skip or stop.",
    run: (g) => {
      const receivers = [...g.nodes.values()].filter((n) => g.edges.some((e) => e.role === "receive" && e.dst === n.el.id));
      return {
        evaluated: receivers.map((n) => n.el.id),
        findings: receivers.flatMap((n): Finding[] => {
          const parked = g.edges.some((e) => e.role === "dead-letter" && e.src === n.el.id);
          const path = parked ? "dead-letter" : n.facts.failurePath;
          if (path !== undefined && path !== "none") return [];
          return [
            {
              severity: sev(touchesCritical(g, n)),
              rule: "reliability.no-failure-path",
              subjects: [n.el.id],
              message: `${n.el.id} has no failure path: one message that always fails blocks it or is lost`,
              fix: `a dead-letter destination, or reliability:failure-path=skip|stop on ${n.el.id}`,
            },
          ];
        }),
      };
    },
  },
  edgeCheck(
    "reliability.unwatched-backlog",
    "REL05-BP04",
    "A receiver whose lag nobody watches: the backlog grows unseen, and past the buffer's retention messages expire unread.",
    receiving,
    (e, g) => {
      if ((e.facts.maxLag ?? g.nodes.get(e.dst)!.facts.maxLag) !== undefined) return undefined;
      const retention = g.nodes.get(carrier(g, e.src))!.facts.retention;
      const bounded = retention !== undefined && retention !== "infinite";
      return {
        severity: sev(e.critical),
        message: bounded
          ? `nobody watches ${e.dst}'s lag on ${e.src}: past ${retention} of lag, messages expire unread`
          : `nobody watches ${e.dst}'s lag on ${e.src}: the backlog can grow without bound`,
        fix: `alert on lag and set reliability:max-lag on ${e.edge.id}`,
      };
    },
  ),
  {
    id: "reliability.no-bulkhead",
    practice: "REL10",
    doc: "A service that takes critical and non-critical work through the same path: a flood or a poison message in the minor input stalls the critical one.",
    run: (g) => {
      // Inputs are what a service really reads: message types on one buffer are one input.
      const inputs = (n: RNode) => {
        const by = new Map<string, boolean>();
        for (const e of g.edges.filter((x) => x.role === "receive" && x.dst === n.el.id)) {
          const c = carrier(g, e.src);
          by.set(c, (by.get(c) ?? false) || e.critical);
        }
        return by;
      };
      const mixed = [...g.nodes.values()].filter((n) => inputs(n).size > 1);
      return {
        evaluated: mixed.map((n) => n.el.id),
        findings: mixed.flatMap((n): Finding[] => {
          const ins = [...inputs(n)];
          const crit = ins.filter(([, c]) => c).map(([id]) => id);
          if (n.facts.bulkhead === true || crit.length === 0 || crit.length === ins.length) return [];
          const minor = ins.filter(([, c]) => !c).map(([id]) => id);
          return [
            {
              severity: "warn",
              rule: "reliability.no-bulkhead",
              subjects: [n.el.id, ...ins.map(([id]) => id)],
              message: `${n.el.id} handles critical ${crit.join(",")} and minor ${minor.join(",")} in one place: a backlog or poison message in the minor input stalls the critical one`,
              fix: `split ${n.el.id} per criticality, or isolate the inputs and set reliability:bulkhead=true`,
            },
          ];
        }),
      };
    },
  },
  {
    id: "reliability.single-instance",
    practice: "REL11",
    doc: "A critical service with one instance is a single point of failure.",
    run: (g) => {
      const critical = [...g.nodes.values()].filter((n) => n.role === "service" && touchesCritical(g, n));
      return {
        evaluated: critical.map((n) => n.el.id),
        findings: critical.flatMap((n): Finding[] => {
          const i = n.facts.instances;
          if (i !== undefined && i > 1) return [];
          return [
            {
              severity: i === 1 ? "warn" : "info",
              rule: "reliability.single-instance",
              subjects: [n.el.id],
              message: i === 1 ? `${n.el.id} is critical and runs one instance: a single point of failure` : `${n.el.id} is critical but its instance count is not declared`,
              fix: `run at least 2 instances and set reliability:instances on ${n.el.id}`,
            },
          ];
        }),
      };
    },
  },
  {
    id: "reliability.not-durable",
    practice: "REL11",
    doc: "A critical buffer or store must survive a node loss: at least 3 replicas, and writes acknowledged only once replicated.",
    run: (g) => {
      const buffers = [...g.nodes.values()].filter((n) => (n.role === "buffer" || n.role === "store") && touchesCritical(g, n));
      return {
        evaluated: buffers.map((n) => n.el.id),
        findings: buffers.flatMap((n): Finding[] => {
          const out: Finding[] = [];
          const r = n.facts.replicas;
          if (r === undefined || r < 3)
            out.push({
              severity: "error",
              rule: "reliability.not-durable",
              subjects: [n.el.id],
              message: `critical ${n.el.id} keeps ${r ?? "an undeclared number of"} replica(s): one node loss away from losing data`,
              fix: "3 replicas",
            });
          for (const e of g.edges.filter((x) => (x.role === "send" || x.role === "call") && x.dst === n.el.id && x.facts.durableWrites === false))
            out.push({
              severity: "error",
              rule: "reliability.not-durable",
              subjects: [e.src, n.el.id, e.edge.id],
              message: `${e.src} writes to critical ${n.el.id} without waiting for replication: a failover drops acknowledged messages`,
              fix: "acknowledge writes only once replicated",
            });
          return out;
        }),
      };
    },
  },
];

export interface LensResult {
  readonly findings: Finding[];
  readonly evaluated: ReadonlyMap<CheckId, readonly string[]>;
}

/**
 * Runs every check, then drops what a domain already checks itself: a finding goes when the
 * adapter of one of the elements it names refines that check for that element's kind. A write
 * from one domain into another domain's store is then left to the store's own rule.
 */
export const runChecks = (g: Graph): LensResult => {
  const evaluated = new Map<CheckId, readonly string[]>();
  const findings: Finding[] = [];
  for (const c of CHECKS) {
    const r = c.run(g);
    evaluated.set(c.id, r.evaluated);
    findings.push(
      ...r.findings.filter((f) =>
        f.subjects.every((s) => {
          const n = g.nodes.get(s);
          return !n?.adapter.refines?.[c.id]?.kinds.includes(n.el.kind);
        }),
      ),
    );
  }
  return { findings, evaluated };
};
