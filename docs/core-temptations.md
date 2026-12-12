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

## The reliability lens: what the core gained, and what it did not

The gap phase 1 predicted was real, but `dependsOn` was the wrong fix: it would have made the
lens name Kafka. The lens instead owns a domain-free port and Kafka ships an adapter onto it,
wired by the server at start (now: the add-ons cartograph.json names, see [add-on-packages.md](add-on-packages.md)). The core gained two generic extensions and nothing more
(see [reliability-lens.md](reliability-lens.md)).

| # | Temptation | What the core does instead |
| --- | --- | --- |
| 8 | **Resilience props on Kafka kinds.** Putting `timeout` or `max-lag` into Kafka's schemas would have made every domain re-invent them. | **Facets**: an add-on declares props it may put on other add-ons' kinds, stored as `<add-on>:<key>` and checked against its schema. The core checks the namespace, the target kind and the schema, nothing else. |
| 9 | **Scores and badges in the web app.** The view wanted to know about flows and grades. | **Overlays**: an add-on returns badges by id and graded scorecards. The view draws them as given. |
| 10 | **A lens rule duplicating a Kafka rule.** "Consumer with no DLQ" exists in both vocabularies. | Not a core change at all: the adapter declares which lens checks its rules refine, on which kinds. |

## CQRS and MongoDB: the core changed not at all

| # | Temptation | What happens instead |
| --- | --- | --- |
| 11 | **A core "realises" edge** between a logical element and a physical one (event on a topic, read model in a collection). | CQRS declares `published_on` and `stored_in` with target kinds passed in by the composition root. Same slot-and-wire pattern as the lens adapters. |
| 12 | **A Mongo `dependsOn` CQRS**, so collections know who writes them. | Mongo owns no write edges. Its lens adapter says, through `inbound`, what its driver does to any write into a collection, whoever draws it. |
| 13 | **Index lists as a core prop type.** | Indexes are elements linked to their collection, and keys are a string the Mongo schema validates. The planner lives in the add-on. |
| 14 | **Hiding the physical layer in the view by kind name.** | Layers come from each kind's add-on, which the view model already carries. |
