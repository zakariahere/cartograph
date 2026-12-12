import type { AddOn, AddOnPackage, RenderHints } from "@cartograph/core";
import { z } from "zod";
import { cqrsReliability } from "./reliability.ts";
import { type Bridges, K, edgeTypes, elementTypes } from "./kinds.ts";
import { rules } from "./rules.ts";
import { tools } from "./tools.ts";

export { type Bridges, K } from "./kinds.ts";
export { traceCommand } from "./tools.ts";
export { cqrsReliability } from "./reliability.ts";

/**
 * Event-storming colours, the language teams already know from sticky notes, tinted to sit on
 * the graphite and cool-white brand: blue commands, orange events, yellow aggregates, green
 * read models, lilac process managers.
 */
const render: RenderHints = {
  kinds: {
    [K.actor]: { shape: "ellipse", fill: "#fffbe8", stroke: "#8a7a2e", label: "actor" },
    [K.command]: { shape: "rectangle", fill: "#e3ecff", stroke: "#315cfd", label: "command" },
    [K.aggregate]: { shape: "rectangle", fill: "#fff4cc", stroke: "#b8901a", label: "aggregate" },
    [K.event]: { shape: "rectangle", fill: "#ffe8d6", stroke: "#e0711b", label: "event" },
    [K.projection]: { shape: "rectangle", fill: "#e2f5e9", stroke: "#2f9e5b", label: "read model" },
    [K.query]: { shape: "ellipse", fill: "#ecf8f1", stroke: "#2f9e5b", label: "query" },
    [K.process]: { shape: "diamond", fill: "#f1ebff", stroke: "#8b5cf6", label: "process manager" },
  },
  edges: {
    [K.issues]: { label: "issues" },
    [K.handles]: { label: "handled by", reverse: true },
    [K.emits]: { label: "emits" },
    [K.projects]: { label: "projects", reverse: true },
    [K.reactsTo]: { label: "reacts", reverse: true },
    [K.asks]: { label: "asks" },
    [K.serves]: { label: "serves" },
    [K.publishedOn]: { label: "published on", dashed: true },
    [K.storedIn]: { label: "saved in", dashed: true },
  },
};

/**
 * The CQRS add-on. `bridges` names the physical kinds a message can travel on and a model can be
 * saved in; the workspace's cartograph.json passes them, so CQRS never imports a physical add-on.
 */
export const cqrs = (bridges: Bridges = {}): AddOn => ({
  id: "cqrs",
  doc:
    "CQRS and event-driven design: actors, commands, aggregates, events, projections (read models), queries and process managers (sagas), " +
    "with rules for ownership, dual writes, read-your-writes, idempotency, concurrency and compensation.",
  elementTypes,
  edgeTypes: edgeTypes(bridges),
  rules,
  tools,
  render,
  importers: [{ id: "cqrs.axon", doc: "Later: read command handlers, event handlers and sagas from an Axon or Akka application." }],
  exporters: [],
});

const Kinds = z.array(z.string().regex(/^[a-z][a-z0-9-]*\.[a-z][a-z0-9-]*$/, "a full kind, e.g. kafka.topic"));

/**
 * The package as a host loads it. Its options are the bridges: which kinds of other add-ons an event
 * is published on (`channels`) and a projection is stored in (`stores`), named in cartograph.json.
 */
export const cartograph: AddOnPackage<Bridges> = {
  contract: 1,
  id: "cqrs",
  options: z.object({ channels: Kinds.optional(), stores: Kinds.optional() }).strict(),
  create: (bridges) => cqrs(bridges),
  contributes: { "reliability.adapter": cqrsReliability },
};
