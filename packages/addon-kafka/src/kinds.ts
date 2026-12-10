import type { EdgeType, ElementType } from "@cartograph/core";
import { z } from "zod";

export const K = {
  cluster: "kafka.cluster",
  topic: "kafka.topic",
  producer: "kafka.producer",
  group: "kafka.consumer_group",
  connector: "kafka.connector",
  streams: "kafka.streams_app",
  produces: "kafka.produces",
  consumes: "kafka.consumes",
  dlqFor: "kafka.dlq_for",
} as const;

const duration = z
  .string()
  .regex(/^(\d+(ms|s|m|h|d|w)|-1|infinite)$/, "use a duration like 7d, 12h, 30m, or -1 for infinite");

export const elementTypes: ElementType[] = [
  {
    kind: K.cluster,
    doc: "A Kafka cluster.",
    props: z.object({
      brokers: z.int().min(1).optional(),
      version: z.string().optional(),
      provider: z.string().optional().describe("e.g. self-managed, MSK, Confluent Cloud"),
    }),
  },
  {
    kind: K.topic,
    doc: "A topic. 'key' describes what the record key is; 'ordering' says whether consumers rely on per-key order.",
    props: z.object({
      partitions: z.int().min(1),
      "replication.factor": z.int().min(1),
      "min.insync.replicas": z.int().min(1).default(1),
      retention: duration.optional(),
      "cleanup.policy": z.enum(["delete", "compact", "compact,delete"]).default("delete"),
      key: z.string().optional(),
      ordering: z.enum(["none", "per-key"]).default("none"),
      critical: z.boolean().default(false),
      cluster: z.string().optional(),
    }),
    short: {
      partitions: "p",
      "replication.factor": "rf",
      "min.insync.replicas": "isr",
      retention: "ret",
      "cleanup.policy": "cleanup",
      ordering: "order",
    },
  },
  {
    kind: K.producer,
    doc: "An application producing to topics. acks is a string: '0', '1' or 'all'.",
    props: z.object({
      acks: z.enum(["0", "1", "all"]).default("all"),
      "enable.idempotence": z.boolean().default(true),
      "transactional.id": z.string().optional(),
      "key.strategy": z.string().optional().describe("What the record key is, e.g. orderId. Absent = no key."),
      "key.stable": z.boolean().default(true).describe("False when the key of one entity can change over time."),
      critical: z.boolean().default(false),
    }),
    short: { "enable.idempotence": "idem", "transactional.id": "txn", "key.strategy": "key", "key.stable": "stable" },
  },
  {
    kind: K.group,
    doc: "A consumer group. Its DLQ is a topic linked with dlq_for; poison.strategy says what happens to a record that always fails.",
    props: z.object({
      members: z.int().min(1).default(1),
      "isolation.level": z.enum(["read_uncommitted", "read_committed"]).default("read_uncommitted"),
      "commit.strategy": z.enum(["auto", "sync", "async", "manual"]).default("auto"),
      "poison.strategy": z.enum(["none", "skip", "retry-then-dlq", "stop"]).default("none"),
      critical: z.boolean().default(false),
    }),
    short: { "isolation.level": "iso", "commit.strategy": "commit", "poison.strategy": "poison" },
  },
  {
    kind: K.connector,
    doc: "A Kafka Connect connector. A source produces to topics, a sink consumes from them.",
    props: z.object({
      type: z.enum(["source", "sink"]),
      class: z.string().optional(),
      tasks: z.int().min(1).default(1),
    }),
  },
  {
    kind: K.streams,
    doc: "A Kafka Streams application; it consumes and produces.",
    props: z.object({
      "application.id": z.string().optional(),
      "processing.guarantee": z.enum(["at_least_once", "exactly_once_v2"]).default("at_least_once"),
      critical: z.boolean().default(false),
    }),
    short: { "application.id": "app", "processing.guarantee": "pg" },
  },
];

export const edgeTypes: EdgeType[] = [
  { kind: K.produces, doc: "Writes records to a topic.", from: [K.producer, K.connector, K.streams], to: [K.topic] },
  { kind: K.consumes, doc: "Reads records from a topic.", from: [K.group, K.connector, K.streams], to: [K.topic] },
  { kind: K.dlqFor, doc: "This topic is the dead-letter queue of that consumer.", from: [K.topic], to: [K.group, K.connector, K.streams] },
];
