import type { EdgeType, ElementType } from "@cartograph/core";
import { z } from "zod";

export const K = {
  cluster: "mongo.cluster",
  collection: "mongo.collection",
  embedded: "mongo.embedded",
  index: "mongo.index",
  query: "mongo.query",
  embeds: "mongo.embeds",
  references: "mongo.references",
  indexes: "mongo.indexes",
  reads: "mongo.reads",
} as const;

/** "partnerId, status" -> ["partnerId", "status"] */
export const fields = (s: unknown): string[] =>
  typeof s === "string"
    ? s
        .split(",")
        .map((f) => f.trim())
        .filter(Boolean)
    : [];

const fieldList = z.string().regex(/^\s*[\w.$]+(\s*,\s*[\w.$]+)*\s*$/, "a comma-separated list of field names, e.g. partnerId, status");
const keyList = z
  .string()
  .regex(/^\s*[\w.$]+:(1|-1|hashed)(\s*,\s*[\w.$]+:(1|-1|hashed))*\s*$/, "fields with a direction, in key order, e.g. partnerId:1, createdAt:-1");

export const elementTypes: ElementType[] = [
  {
    kind: K.cluster,
    doc: "A MongoDB deployment: a replica set, a sharded cluster or a standalone server.",
    props: z.object({
      topology: z.enum(["replica-set", "sharded", "standalone"]).default("replica-set"),
      members: z.int().min(1).default(3).describe("Data-bearing members of the replica set (of each shard when sharded)."),
      arbiter: z.boolean().default(false).describe("True when an arbiter votes in place of a data-bearing member."),
      provider: z.string().optional().describe("e.g. Atlas, self-managed"),
      version: z.string().optional(),
    }),
  },
  {
    kind: K.collection,
    doc: "A collection. Its documents' shape is what it embeds; its access patterns are the queries that read it.",
    props: z.object({
      cluster: z.string().optional(),
      "doc.kb": z.number().positive().optional().describe("Average document size in KB, without what it embeds."),
      docs: z.int().min(0).optional().describe("Expected number of documents."),
      "shard.key": keyList.optional(),
      "write.concern": z.enum(["majority", "1", "0"]).default("majority").describe("w the writers use. Server default since 5.0: majority."),
      critical: z.boolean().default(false),
    }),
    short: { "doc.kb": "kb", "shard.key": "shard", "write.concern": "w" },
  },
  {
    kind: K.embedded,
    doc: "Data embedded in a document (a subdocument or an array of them), instead of a collection of its own.",
    props: z.object({
      cardinality: z.enum(["one", "few", "many", "unbounded"]).default("one").describe("Items per parent document. few: tens at most."),
      "max.items": z.int().min(1).optional().describe("A hard cap the application enforces."),
      "item.kb": z.number().positive().optional(),
      "updated.separately": z.boolean().default(false).describe("True when it changes on its own, apart from its parent."),
    }),
    short: { cardinality: "card", "max.items": "max", "item.kb": "kb", "updated.separately": "own-updates" },
  },
  {
    kind: K.index,
    doc: "An index on a collection. Keys in order, each with a direction.",
    props: z.object({
      keys: keyList,
      unique: z.boolean().default(false),
      ttl: z
        .string()
        .regex(/^\d+(s|m|h|d)$/, "use a duration like 30d")
        .optional(),
      partial: z.string().optional().describe("The partial filter, e.g. status=active."),
    }),
  },
  {
    kind: K.query,
    doc: "An access pattern: how the application reads a collection. Equality fields, a sort, range fields, and how often.",
    props: z.object({
      eq: fieldList.optional().describe("Fields matched exactly (or with $in on few values)."),
      sort: keyList.optional(),
      range: fieldList.optional().describe("Fields bounded with $gt, $lt and the like."),
      rate: z.enum(["hot", "warm", "cold"]).default("warm").describe("hot: on a request path or many times a second."),
      "read.preference": z.enum(["primary", "primaryPreferred", "secondary", "secondaryPreferred", "nearest"]).default("primary"),
    }),
    short: { "read.preference": "rp" },
  },
];

export const edgeTypes: EdgeType[] = [
  { kind: K.embeds, doc: "Documents of this collection (or embedded data) carry that embedded data.", from: [K.collection, K.embedded], to: [K.embedded] },
  {
    kind: K.references,
    doc: "Documents of this collection hold the id of documents in that one (a reference, resolved by a second read or $lookup).",
    from: [K.collection, K.embedded],
    to: [K.collection],
    props: z.object({ field: z.string().optional() }),
  },
  { kind: K.indexes, doc: "This index is on that collection.", from: [K.index], to: [K.collection] },
  { kind: K.reads, doc: "This access pattern reads that collection.", from: [K.query], to: [K.collection] },
];
