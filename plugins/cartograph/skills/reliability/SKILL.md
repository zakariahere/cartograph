---
name: reliability-review
description: Review and improve the resilience of a Cartograph design with the reliability lens. Use when asked whether a design is reliable or production-ready, to score flows, or to add timeouts, retries, DLQs, bulkheads or redundancy to a Cartograph model.
---

# Reliability review with Cartograph

The lens grades each flow (an entry service and everything its data reaches) against the
Well-Architected reliability practices. It reads Kafka, MongoDB and CQRS through their adapters,
so each domain's own rules still own what they check better (DLQs, collection durability,
handler idempotency); the lens adds what crosses domains, such as a CQRS write into a Mongo
collection that never times out.

1. `reliability_score` first. Work on the worst flow, and on `FAIL` lines before notes.
2. For each failing practice, read the subjects with `model_get` before proposing anything.
3. Fix the design, not the score. Declare only what the system really does: a `reliability:`
   prop is a claim a reviewer will hold the team to.
   - Lag nobody watches: agree the alert threshold, then `reliability:max-lag`.
   - At-least-once without idempotency: name the dedupe key in the reply, then `reliability:idempotent=true`.
   - Mixed critical and minor input: prefer splitting the consumer; `reliability:bulkhead=true` only when the inputs really are isolated.
   - Single instance: `reliability:instances` with the real count.
4. Write facet props with `model_upsert` (elements) or `model_link` (edges), then run
   `reliability_score` again and report the grade before and after.
5. Never set a `reliability:` prop just to silence a finding. If the gap is accepted, say so in
   the reply and leave the finding visible.

Out of scope for now: reading Resilience4j or Play WS config from code.
