---
name: cqrs-design
description: Design and review CQRS and event-driven systems with Cartograph. Use when modelling commands, aggregates, events, read models, queries or sagas in a Cartograph model, or when asked what happens when a command runs.
---

# CQRS design with Cartograph

Model it the way an event-storming session would, then let the rules check what stickies cannot.

1. Read with `model_outline` first. To answer "what happens when X", call `cqrs_trace` on the
   command instead of chaining `model_get`.
2. One decision, one owner: every command gets exactly one `handles`, every event one `emits`.
   Set `on` on `emits` to the commands that cause the event, so traces stay honest.
3. Say how each event leaves its transaction (`publication`). When the aggregate is also
   `stored_in` a store, only `outbox` or `cdc` is safe; `direct` is a dual write.
4. A command an external caller or a queue can repeat needs `idempotency.key`. Name the key in
   your reply (a checkout order id, a quote id), not just "add one".
5. Projections are eventual unless updated in the command's transaction. A screen that must show
   the caller its own write either waits for the version the command returned or reads elsewhere;
   do not just flip `consistency` to make the rule pass.
6. A saga that spans aggregates compensates and has a deadline. Say what happens at the deadline.
7. Bridges: `published_on` to a Kafka topic, `stored_in` to a Mongo collection, only when those
   add-ons are enabled. Then `reliability_score` grades the whole flow across all three.
8. Run `model_validate` after each change and report errors before proposing the design.
