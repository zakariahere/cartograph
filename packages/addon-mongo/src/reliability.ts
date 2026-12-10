import type { Adapter, Facts } from "@cartograph/addon-reliability";
import type { Element } from "@cartograph/core";
import { K } from "./kinds.ts";
import { replicasOf } from "./rules.ts";

/**
 * MongoDB seen by the reliability lens: a collection is a store. Mongo owns no call edges; the
 * services that write a collection come from other add-ons. What Mongo knows is what its driver
 * does to every one of those writes, whoever draws them, so it says so through `inbound`:
 * retryable writes retry once after selecting a new primary, and nothing times out by default.
 */

const DRIVER: Facts = {
  timeout: "none",
  retries: 1,
  backoff: "fixed",
  idempotent: true,
  source: {
    timeout: "driver default: socketTimeoutMS=0 and no timeoutMS",
    retries: "retryWrites default: one retry",
    backoff: "the retry waits for a new primary to be selected",
    idempotent: "retryable writes are deduplicated by the server",
  },
};

export const mongoReliability: Adapter = {
  addon: "mongo",
  nodes: { [K.collection]: "store", [K.cluster]: "infra", [K.embedded]: "infra", [K.index]: "infra", [K.query]: "infra" },
  edges: {},
  facts: (t, m, ctx) => {
    if ("from" in t) return {};
    const el = t as Element;
    if (el.kind !== K.collection) return {};
    const p = ctx.props(el);
    const r = replicasOf(m, ctx, el);
    return { critical: p.critical === true, ...(r !== undefined ? { replicas: r, source: { replicas: "data-bearing members of its cluster" } } : {}) };
  },
  inbound: (e, _role, m, ctx) => {
    const coll = m.elements.get(e.to)!;
    const w = ctx.props(coll)["write.concern"];
    return { ...DRIVER, durableWrites: w === "majority", source: { ...DRIVER.source, durableWrites: `write.concern=${w}` } };
  },
  refines: { "reliability.not-durable": { rules: ["mongo.durability"], kinds: [K.collection] } },
};
