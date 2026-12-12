# CQRS and MongoDB

Two more domain add-ons, both seen by the reliability lens. CQRS is the logical layer: who
decides what, which facts it records, who reads them. MongoDB is physical: where state and read
models live and how they are read. Kafka is the other physical layer. None of the three imports
another. The workspace's `cartograph.json` is the only place where they meet ([add-on-packages.md](add-on-packages.md)).

## CQRS (`packages/addon-cqrs`, id `cqrs`)

The kinds are the event-storming vocabulary, in its colours, so a team that knows sticky notes
can read the board on day one. The difference is that this board is checked.

| Kind | Is | Key props |
| --- | --- | --- |
| `actor` | who issues commands and asks queries | `external` |
| `command` | an intent, in the imperative | `transport` sync/async, `idempotency.key` |
| `aggregate` | a consistency boundary that decides | `persistence` state/event-sourced, `concurrency`, `instances` |
| `event` | a fact, in the past tense | `publication` outbox/cdc/direct/in-memory, `version` |
| `projection` | a read model built from events | `consistency` eventual/same-transaction, `idempotent`, `poison` |
| `query` | a question asked of a read model | `consistency` eventual/read-your-writes |
| `process_manager` | a saga: reacts to events, issues commands | `compensates`, `deadline`, `idempotent`, `poison` |

Edges: `issues`, `handles`, `emits` (with `on`, the commands that cause the event), `projects`,
`reacts_to`, `asks`, `serves`. A query can only be served by a projection: the schema refuses a
query answered by the write model.

### The bridges

`published_on` (a command or event travels on a channel) and `stored_in` (an aggregate or read
model is saved in a store) are CQRS edge kinds whose target kinds CQRS does not know. The
workspace passes them as CQRS's options in `cartograph.json`:

```json
"cqrs": { "channels": ["kafka.topic"], "stores": ["mongo.collection"] }
```

Without targets the edge kind is left out. The pattern is the one the reliability adapters
already use: the add-on declares a slot, and whoever composes the add-ons fills it. No core change.

### Rules

| Rule | Fires when |
| --- | --- |
| `command-handler` | a command has no handler, or more than one |
| `event-owner` | an event has no emitter, or more than one |
| `dual-write` | an aggregate saves to a store and publishes its event to a channel as two writes (not outbox, not CDC) |
| `read-your-writes` | a query promises read-your-writes but its projection is eventual; names the actor that writes then reads |
| `idempotent-handlers` | a projection or process manager applies at-least-once events without being idempotent |
| `command-idempotency` | an external caller or a queue can deliver a command twice and it has no idempotency key |
| `aggregate-concurrency` | an aggregate with several instances (or an unknown count) has no concurrency control |
| `saga-compensation` | a process manager spans several aggregates and undoes nothing when a step fails |
| `saga-deadline` | a process manager waits for the outcome of its own command with no deadline |
| `unheard-event` | nobody projects, reacts to or publishes an event (info) |

`cqrs_trace(command)` walks one command end to end: the aggregate that decides, where it is
saved, the events it causes and where they go, the read models and queries they update, the
sagas they trigger and their next commands. It marks the point where the flow turns eventual and
lists the problems on the path. With generic tools that is a dozen calls and the CQRS reasoning
left to the reader.

## MongoDB (`packages/addon-mongo`, id `mongo`)

| Kind | Is | Key props |
| --- | --- | --- |
| `cluster` | replica set, sharded cluster or standalone | `topology`, `members` (3), `arbiter` |
| `collection` | a collection | `cluster`, `doc.kb`, `docs`, `shard.key`, `write.concern` (majority), `critical` |
| `embedded` | data embedded in a document | `cardinality` one/few/many/unbounded, `max.items`, `item.kb`, `updated.separately` |
| `index` | an index, keys in order | `keys` (`partnerId:1, issuedAt:-1`), `unique`, `ttl`, `partial` |
| `query` | an access pattern | `eq`, `sort`, `range`, `rate` hot/warm/cold, `read.preference` |

Edges: `embeds`, `references`, `indexes` (index on collection), `reads` (access pattern reads
collection). Embed versus reference is an edge choice, so the decision is visible and reviewable.

A small design-time planner (`src/plan.ts`) follows the Equality, Sort, Range guideline: for each
access pattern it picks the best declared index (the implicit `_id` index included) and says
whether the sort happens in memory, whether a range or a sort sits in front of an equality, and
what is only checked on fetched documents. It is an estimate for a design review, not MongoDB's
planner.

| Rule | Fires when |
| --- | --- |
| `unbounded-array` | embedded data is unbounded, or "many" with no cap |
| `doc-size` | the estimated document passes 1 MB (warn) or 16 MB (error) |
| `shared-embed` | embedded data changes on its own (warn), or is copied into several collections (info) |
| `query-no-index` | an access pattern has no index to use; proposes the ESR index |
| `esr` | the index it gets holds the fields out of ESR order |
| `unused-index` | no modelled access pattern uses an index (unique and TTL indexes excepted) |
| `shard-key` | a collection on a sharded cluster has no shard key, a range key that only grows, or a hot query that does not filter on it |
| `durability` | a critical collection has fewer than 3 data-bearing members, `w` below majority, or an arbiter |

`mongo_plan(collection)` gives each access pattern's plan, the idle indexes and the estimated
document size.

## What the reliability lens learned

The port grew in domain-free steps only (see [reliability-lens.md](reliability-lens.md)):

- node roles `message` (commands, events, queries: flows pass through, no node check) and
  `store` (a collection: durability checked like a buffer);
- edge role `handoff` (in-process: carries the flow, no check);
- per-edge mappings: a sync command is a `call` then a `handoff`, an async one a `send` then a
  `receive`; a projection updated in the command's transaction is a `handoff`;
- `Adapter.inbound`: what a domain's client does to anything that writes into it. Kafka says a
  send into a topic gets the producer defaults (120 s, retries, idempotence). MongoDB says a write
  into a collection gets the driver's: no timeout (`socketTimeoutMS=0`, no `timeoutMS`), one
  retryable write, `w` from the collection;
- a message type sent onto a buffer is read from that buffer: two events on one topic are one
  input for the bulkhead check, and expire with the topic's retention;
- no circuit breaker is asked for on a write to a service's own store.

Refinements keep each concern in one place: CQRS's `idempotent-handlers` and
`command-idempotency` refine `retry-not-idempotent` on its kinds; MongoDB's `durability` refines
`not-durable` on collections, including the writer's finding about an unreplicated write.

## The example

`docs/architecture/insurance.cg.jsonl`, built by `node scripts/insurance.mjs`. Ohmstead, a
fictional electronics retailer, sells our device protection at its checkout: quote, bind, collect
the first premium, cancel when payment fails, and a partner portal listing policies. CQRS on
Kafka and MongoDB, 40 elements. Open it with the layers toggled (`?hide=kafka,mongo`) to read the
event-storming board alone.
