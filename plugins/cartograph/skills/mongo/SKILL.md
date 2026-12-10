---
name: mongo-design
description: Design and review MongoDB schemas with Cartograph. Use when choosing embed versus reference, adding indexes or access patterns, picking a shard key, or reviewing a collection in a Cartograph model.
---

# MongoDB schema design with Cartograph

Schema follows access patterns. Model the reads before the indexes.

1. Every way the application reads a collection is a `mongo.query` with `eq`, `sort`, `range`
   and `rate`, linked with `reads`. Without them the index rules have nothing to check.
2. Embed what is read with its parent and bounded (`one`, `few`, or a `max.items` cap). Reference
   what grows without bound or changes on its own. Give sizes (`doc.kb`, `item.kb`) so
   `mongo.doc-size` can warn before the 16 MB wall.
3. Indexes follow Equality, Sort, Range. Ask `mongo_plan` on the collection before and after a
   change; propose the index the plan or the rule's fix names, and drop the ones it calls idle
   unless they are unique or TTL.
4. Mark collections whose loss hurts `critical`: three data-bearing members, `write.concern`
   majority, no arbiter.
5. Shard only with a reason. Lead the shard key with a field that spreads writes and that the hot
   queries filter on; never a range key that only grows.
6. With the reliability lens on, writes into a collection carry the driver's defaults: no timeout.
   Agree a real one and declare it with `reliability:timeout` on the writing edge.
