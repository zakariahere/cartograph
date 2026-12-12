# The reliability lens

The reliability lens (`packages/addon-reliability`, add-on id `reliability`) is the first
cross-cutting add-on. It owns no kinds. It reads the kinds of other add-ons, finds resilience
gaps, draws what protects each route, and grades each flow against the AWS Well-Architected
reliability pillar. Kafka is the first domain it reads.

## Ports and adapters

The lens owns a small, domain-free vocabulary, the **port** (`src/port.ts`):

- **Node roles**: `service` (runs code, has instances), `buffer` (holds messages), `store` (holds
  data at rest), `message` (a message type with no runtime: flows pass through it), `infra` (ignored).
- **Edge roles**: `call` (sync), `send` (async write), `receive` (a service reading a buffer),
  `dead-letter` (where a receiver parks what it cannot process), `handoff` (an in-process step:
  carries the flow, takes no check). Each mapping says whether data flows from `to` to `from`, and
  may be computed per edge when the design decides (a sync command is a call, an async one a send).
- **Facts**: `critical`, `timeout`, `retries`, `backoff`, `idempotent`, `circuitBreaker`,
  `fallback`, `delivery`, `failurePath`, `replicas`, `durableWrites`, `retention`, `instances`,
  `bulkhead`, `maxLag`, each with an optional `source` that says where an implied value came from.

Each domain add-on ships an **adapter** onto that port. The adapter belongs to the domain,
because only Kafka knows that an unset `retries` means "until `delivery.timeout.ms`", or that
`acks=1` quietly turns idempotence off. `packages/addon-kafka/src/reliability.ts` imports the port
as types only, so Kafka still works with the lens off.

An adapter may also say, through `inbound`, what its domain's client does to anything another
domain draws into one of its nodes: Kafka gives a CQRS publish into a topic the producer
defaults, MongoDB gives a write into a collection the driver's (no timeout, one retryable write,
`w` from the collection). The edge's own domain still wins, and declared facets win over both.

Nobody imports both sides. Each domain package contributes its adapter to the lens's extension
point, and the lens takes the adapters of whichever add-ons the workspace turned on:

```ts
// packages/addon-kafka/src/index.ts
export const cartograph: AddOnPackage = { contract: 1, id: "kafka", create: () => kafka, contributes: { "reliability.adapter": kafkaReliability } };

// packages/addon-reliability/src/index.ts
export const cartograph: AddOnPackage = { contract: 1, id: "reliability", create: (_o, ctx) => reliability(ctx.contributions<Adapter>(ADAPTER_POINT)) };
```

A test fails if a lens source file names a domain, as one already does for the core.

## What the core gained

Two domain-free extensions to the `AddOn` contract, both generic enough for the next lens:

1. **Facets.** `AddOn.facet` declares props the add-on may put on other add-ons' kinds. They are
   stored with the target's own props as `<add-on id>:<key>` (for example
   `reliability:max-lag=5m` on a `consumes` edge), checked against the facet's schema and its list
   of target kinds, and read by rules with `ctx.facet(target, addonId)`. The JSONL format and the
   six ops do not change, so `model_upsert` and `model_link` write them. Facet props of an add-on
   that is not enabled ride along untouched, so turning a lens off never locks the elements it
   annotated.
2. **Overlays.** `AddOn.overlay(model, ctx, findings)` returns badges per element or edge and
   graded scorecards. It sees every enabled add-on's findings. The web view draws them without
   knowing what they mean.

No `dependsOn` was needed: the lens does nothing without adapters, and wiring happens where the
add-ons are listed.

## Nothing is checked twice

An adapter declares which lens checks its own rules already make, more precisely, and on which
kinds:

| Lens check | Refined by | On |
| --- | --- | --- |
| `reliability.no-failure-path` | `kafka.no-dlq` | consumer groups |
| `reliability.not-durable` | `kafka.critical-durability`, `kafka.min-isr-vs-rf` | topics, producers |
| `reliability.not-durable` | `mongo.durability` | collections |
| `reliability.retry-not-idempotent` | `cqrs.idempotent-handlers`, `cqrs.command-idempotency` | projections, process managers, commands |

The lens skips the check when any element its finding names is of a refined kind, and scores the
refining rules' findings in its place. Sink connectors and Streams apps have no Kafka rule for a
failure path, so the lens still checks them.

## The checks

| Check | Practice | Fires when |
| --- | --- | --- |
| `no-timeout` | REL05-BP05 Set client timeouts | a call or send has no timeout |
| `no-retry-policy` | REL05-BP03 Control and limit retry calls | a call or send declares no retry policy at all |
| `retry-no-backoff` | REL05-BP03 | something retries without backoff (retry storm) |
| `retry-not-idempotent` | REL04-BP04 Make mutating operations idempotent | a retried write, or an at-least-once delivery, is not idempotent |
| `no-circuit-breaker` | REL05-BP01 Graceful degradation | a sync call has neither a breaker nor a fallback (not asked of a caller that works off a buffer, nor of a write to a store) |
| `no-failure-path` | REL05 | a receiver has no dead-letter, skip or stop plan |
| `unwatched-backlog` | REL05-BP04 Fail fast and limit queues | nobody watches a receiver's lag, so messages expire unread or pile up |
| `no-bulkhead` | REL10 Fault isolation | one service takes critical and minor input through the same path (message types on one buffer are one input) |
| `single-instance` | REL11 Withstand component failures | a critical service runs one instance (or does not say) |
| `not-durable` | REL11 | a critical buffer or store keeps fewer than 3 replicas, or a write to it is not replicated |

Severity follows criticality: `warn` where something critical is involved, `info` otherwise
(`not-durable` is an `error`). "Not declared" counts as "not there": a design that does not say it
retries does not retry. Domain defaults count as declared, with their source shown.

## Flows and grades

A flow is derived, never drawn: it starts at a service that sends or calls and receives nothing,
and holds everything its data reaches. In the shop model that gives four flows: Order service,
Payment service, IoT gateway and the Debezium source.

A practice **applies** to a flow when one of its checks looked at something in it. It **fails**
when a warning or error of its checks (or of a refining domain rule) is shown on something in the
flow; a finding about an edge counts only for flows that contain that edge. Info findings are
listed as notes and do not fail a practice. The score is passing over applicable practices: A at
100%, B from 85%, C from 70%, D from 50%, E below.

`reliability_score(flow?)` answers worst flow first, one line per practice:

```
E payment-svc "Payment service (critical)" 3/7
  ok   REL05-BP05 Client timeouts
  FAIL REL10 Fault isolation (bulkheads): analytics handles critical payments and minor orders in one place ...
```

## Declaring resilience

On any service, buffer or edge an adapter maps (never on infra such as a Kafka cluster):

| Key | Values |
| --- | --- |
| `reliability:timeout` | `500ms`, `2s`, `5m`, or `none` |
| `reliability:retries` | 0 or more |
| `reliability:backoff` | `none`, `fixed`, `exponential` |
| `reliability:idempotent` | true / false |
| `reliability:circuit-breaker` | true / false |
| `reliability:fallback` | what the caller does instead, e.g. `cached price` |
| `reliability:delivery` | `at-most-once`, `at-least-once`, `exactly-once` |
| `reliability:failure-path` | `dead-letter`, `skip`, `stop`, `none` |
| `reliability:instances` | 1 or more |
| `reliability:bulkhead` | true when inputs are isolated |
| `reliability:max-lag` | lag at which an alert fires, e.g. `5m` |
| `reliability:critical` | for domains without their own criticality |

Declared values win over what the domain implies.

## Later

`importers` declares `reliability.resilience4j` and `reliability.play-ws`. Both are hooks only: an
importer reads retry, time limiter, circuit breaker and bulkhead config, or Play WS client
timeouts, from code, and writes the same `reliability:` props a person would. CQRS and MongoDB
ship adapters ([cqrs-and-mongo.md](cqrs-and-mongo.md)); plain HTTP services would be next.
