---
name: kafka-design
description: Team conventions for designing Kafka topologies with Cartograph. Use when adding or reviewing topics, producers, consumer groups or connectors in a Cartograph model.
---

# Kafka design conventions (stub, phase 1)

The tools give ability; this skill gives judgment. Phase 1 ships the shape only.

- Read with `model_outline` first, then `model_get` on what you change. Never ask for the whole model.
- New topics: `replication.factor=3`, `min.insync.replicas=2`, an explicit `key`, and `ordering` set on purpose.
- Every consumer group gets a DLQ topic (`dlq_for`) or an explicit `poison.strategy`.
- Run `model_validate` after every write and fix errors before proposing the change.
- Ask `kafka_check_ordering` before changing keys or partitions of a topic with `ordering=per-key`.

To fill in: naming rules, retention defaults per data class, who owns which cluster.
