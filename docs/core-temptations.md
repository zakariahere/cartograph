# Where the core was tempted to know about Kafka

Phase 1 had one test to pass: build the Kafka add-on without putting a Kafka concept in the core.
It passed. No Kafka concept ended up in the core. A test (`packages/core/test/workspace.test.ts`)
fails if any core source file mentions `kafka` or imports an add-on. These are the places where
it would have been easy to cheat, and what the core does instead.

| # | Temptation | What the core does instead |
| --- | --- | --- |
| 1 | **Drawing direction.** "A group *consumes* a topic" points from the group to the topic, but data flows the other way. The Excalidraw layout wanted to special-case `consumes`. | Add-ons give `reverse: true` per edge kind in their render hints. The layout is a generic longest path over the data-flow direction. |
| 2 | **Defaults.** Rules need `acks` to be `all` when it is unset, and `isolation.level` to be `read_uncommitted`. The core could have hard-coded Kafka defaults. | Defaults live in each add-on's zod schema. The core gives rules `ctx.props(el)`, which applies them. `model_get` marks defaulted values with `~` without knowing what they mean. |
| 3 | **Short keys in output.** `replication.factor` costs tokens on every line. The line renderer wanted a built-in `rf`. | Each element type declares its own `short` map. The core only looks it up. |
| 4 | **The DLQ as a property.** The brief lists "DLQ topic" as a consumer-group property. That would have made it a string reference only Kafka could check. | It is an ordinary `dlq_for` edge declared by the add-on. The core already validates that edge ends exist and have allowed kinds, so dangling DLQs are impossible. |
| 5 | **A typed reference property.** `topic.cluster` names a cluster element. A `Ref` property type in the core was tempting. | It stays a string for now. A generic "this prop references an element of kind K" would be the first real core extension, and it is domain-free. I left it out until a second add-on needs it. |
| 6 | **Kind names in examples.** Even the core's doc comments said `"kafka.topic"`, and the domain-free test caught it. | Examples in core use a made-up `acme.widget`. Core tests use a made-up `demo` add-on with boxes and bins. |
| 7 | **A Kafka-shaped tool.** Ordering needs four or five generic reads and Kafka knowledge. The temptation was to add a generic "path" query that secretly understands keys. | `kafka_check_ordering` is an add-on tool (`ToolSpec` from the core, registered only when Kafka is enabled). The core's tool list stays at eight. |

## The one real gap, for CQRS and the reliability lens

The reliability lens is meant to be *cross-cutting*: it will read Kafka elements and, later,
CQRS and MongoDB ones. The contract has no way for one add-on to depend on another's kinds, other
than knowing their string names. That is fine for phase 1, but the lens will need an explicit
`dependsOn: ["kafka"]` in `AddOn`, so the registry can refuse to enable it alone. This is still a
domain-free change.
