import type { AddOn, AddOnPackage, PaletteEntry, RenderHints } from "@cartograph/core";
import { kafkaReliability } from "./reliability.ts";
import { K, edgeTypes, elementTypes } from "./kinds.ts";
import { rules } from "./rules.ts";
import { tools } from "./tools.ts";

export { K } from "./kinds.ts";
export { checkOrdering } from "./tools.ts";
export { kafkaReliability } from "./reliability.ts";

/** Colours from the zakaria.lu palette: graphite, cloud, electric blue, ice, amber for retries. */
const render: RenderHints = {
  kinds: {
    [K.cluster]: { shape: "rectangle", fill: "#edf1f8", stroke: "#4b6080", label: "cluster" },
    [K.topic]: { shape: "rectangle", fill: "#e3ecff", stroke: "#315cfd", label: "topic" },
    [K.producer]: { shape: "rectangle", fill: "#ffffff", stroke: "#0b1018", label: "producer" },
    [K.group]: { shape: "ellipse", fill: "#ffffff", stroke: "#0b1018", label: "consumer group" },
    [K.connector]: { shape: "rectangle", fill: "#f5f7fb", stroke: "#5d6b82", label: "connector" },
    [K.streams]: { shape: "diamond", fill: "#f1efff", stroke: "#a79cff", label: "streams app" },
  },
  edges: {
    [K.produces]: { label: "produces" },
    [K.consumes]: { label: "consumes", reverse: true },
    [K.dlqFor]: { label: "DLQ", reverse: true, dashed: true },
  },
};

/** A topic starts as production would want it: three replicas, two in sync. The rules say the rest. */
const palette: PaletteEntry[] = [
  { kind: K.topic, props: { partitions: 6, "replication.factor": 3, "min.insync.replicas": 2 } },
  { kind: K.connector, label: "source connector", hint: "Kafka Connect, reading from another system into topics.", props: { type: "source" } },
  { kind: K.connector, label: "sink connector", hint: "Kafka Connect, writing topics out to another system.", props: { type: "sink" } },
];

export const kafka: AddOn = {
  id: "kafka",
  doc: "Kafka topology: clusters, topics, producers, consumer groups, connectors and Streams apps, with durability, ordering and failure-handling rules.",
  elementTypes,
  edgeTypes,
  rules,
  tools,
  render,
  palette,
  importers: [],
  exporters: [],
};

/**
 * The package as a host loads it: Kafka on its own, plus its adapter for the reliability lens.
 * The contract is a literal on purpose: it says what this code was built for.
 */
export const cartograph: AddOnPackage = {
  contract: 1,
  id: "kafka",
  create: () => kafka,
  contributes: { "reliability.adapter": kafkaReliability },
};
