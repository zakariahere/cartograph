import type { AddOn, AddOnPackage, PaletteEntry, RenderHints } from "@cartograph/core";
import { mongoReliability } from "./reliability.ts";
import { K, edgeTypes, elementTypes } from "./kinds.ts";
import { rules } from "./rules.ts";
import { tools } from "./tools.ts";

export { K } from "./kinds.ts";
export { planCollection } from "./tools.ts";
export { bestPlan, planWith, parseKeys } from "./plan.ts";
export { mongoReliability } from "./reliability.ts";

/** Brand graphite and cool white, with a leaf green for data at rest. */
const render: RenderHints = {
  kinds: {
    [K.cluster]: { shape: "rectangle", fill: "#edf1f8", stroke: "#4b6080", label: "mongo cluster" },
    [K.collection]: { shape: "rectangle", fill: "#e6f4ea", stroke: "#1f7a46", label: "collection" },
    [K.embedded]: { shape: "rectangle", fill: "#f6fbf7", stroke: "#7fb894", label: "embedded" },
    [K.index]: { shape: "diamond", fill: "#f5f7fb", stroke: "#5d6b82", label: "index" },
    [K.query]: { shape: "ellipse", fill: "#ffffff", stroke: "#1f7a46", label: "access pattern" },
  },
  edges: {
    [K.embeds]: { label: "embeds" },
    [K.references]: { label: "refs", dashed: true },
    [K.indexes]: { label: "on" },
    [K.reads]: { label: "reads", reverse: true },
  },
};

/** An index needs its keys: it starts on _id, to be replaced by the access pattern's Equality, Sort, Range fields. */
const palette: PaletteEntry[] = [{ kind: K.index, hint: "Set keys in Equality, Sort, Range order, e.g. partnerId:1, createdAt:-1.", props: { keys: "_id:1" } }];

export const mongo: AddOn = {
  id: "mongo",
  doc:
    "MongoDB schema design: clusters, collections, embedded data versus references, indexes and access patterns, with rules for unbounded arrays, " +
    "document size, Equality-Sort-Range indexing, shard keys and durability.",
  elementTypes,
  edgeTypes,
  rules,
  tools,
  render,
  palette,
  importers: [{ id: "mongo.introspect", doc: "Later: read collections, indexes and sampled document shapes from a live database." }],
  exporters: [{ id: "mongo.indexes", doc: "Later: write createIndex commands for the modelled indexes." }],
};

/** The package as a host loads it: MongoDB on its own, plus its adapter for the reliability lens. */
export const cartograph: AddOnPackage = {
  contract: 1,
  id: "mongo",
  create: () => mongo,
  contributes: { "reliability.adapter": mongoReliability },
};
