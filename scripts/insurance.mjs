// Builds the embedded-insurance example (docs/architecture/insurance.cg.jsonl) by driving the
// bundled server over stdio, as Claude Code would. Fictional: Ohmstead, an electronics retailer,
// sells our device protection at its checkout. CQRS for the logic, Kafka for the events,
// MongoDB for the state and read models. Some gaps are planted on purpose; the tool finds them.
//   npm run build; node scripts/insurance.mjs
import { existsSync, rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const MODEL = "insurance";
for (const f of [`docs/architecture/${MODEL}.cg.jsonl`, `.cartograph/${MODEL}.ops.jsonl`]) if (existsSync(f)) rmSync(f);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/cartograph.mjs", "--root", ".", "--no-ui"],
  env: { ...process.env, CARTOGRAPH_AUTHOR: "example" },
  stderr: "inherit",
});
const client = new Client({ name: "insurance-example", version: "1" });
await client.connect(transport);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: { model: MODEL, ...args } });
  const text = r.content.map((c) => c.text).join("\n");
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
};

// Groups first, then the physical platform, then the logic that runs on it.
await call("model_upsert", {
  items: [
    { id: "ohmstead", kind: "group", name: "Ohmstead (partner)" },
    { id: "quoting", kind: "group", name: "Quoting" },
    { id: "policy-ctx", kind: "group", name: "Policy" },
    { id: "billing", kind: "group", name: "Billing" },
    { id: "read-side", kind: "group", name: "Partner read side" },
    { id: "platform", kind: "group", name: "Platform" },

    { id: "events", kind: "kafka.cluster", name: "Event backbone", group: "platform", props: { brokers: 3, provider: "MSK" } },
    { id: "ins-rs", kind: "mongo.cluster", name: "Insurance replica set", group: "platform", props: { provider: "Atlas", members: 3 } },

    // Kafka: where the events travel.
    { id: "policy.events", kind: "kafka.topic", group: "policy-ctx", props: { partitions: 12, "replication.factor": 3, "min.insync.replicas": 2, key: "policyId", ordering: "per-key", critical: true, cluster: "events" } },
    { id: "billing.events", kind: "kafka.topic", group: "billing", props: { partitions: 6, "replication.factor": 3, "min.insync.replicas": 2, key: "policyId", ordering: "per-key", cluster: "events" } },
    { id: "partner-webhooks", kind: "kafka.consumer_group", name: "Partner webhooks", group: "ohmstead", props: { members: 2, "commit.strategy": "sync" } },

    // MongoDB: where the state and the read models live.
    { id: "quotes", kind: "mongo.collection", group: "quoting", props: { cluster: "ins-rs", "doc.kb": 2, docs: 40000000 } },
    { id: "policies", kind: "mongo.collection", group: "policy-ctx", props: { cluster: "ins-rs", "doc.kb": 3, docs: 6000000, critical: true } },
    { id: "premium_events", kind: "mongo.collection", name: "premium_events (event store)", group: "billing", props: { cluster: "ins-rs", "doc.kb": 1, docs: 50000000, critical: true } },
    { id: "policy_summaries", kind: "mongo.collection", group: "read-side", props: { cluster: "ins-rs", "doc.kb": 1, docs: 6000000 } },

    { id: "device", kind: "mongo.embedded", name: "insured device", group: "policy-ctx", props: { cardinality: "one", "item.kb": 1 } },
    { id: "claims", kind: "mongo.embedded", name: "claims history", group: "policy-ctx", props: { cardinality: "unbounded", "item.kb": 4 } },
    { id: "partner-terms", kind: "mongo.embedded", name: "partner commission terms", group: "policy-ctx", props: { cardinality: "one", "item.kb": 1, "updated.separately": true } },

    { id: "ix-quote-ttl", kind: "mongo.index", group: "quoting", props: { keys: "expiresAt:1", ttl: "7d" } },
    { id: "ix-quote-cart", kind: "mongo.index", group: "quoting", props: { keys: "cartId:1", unique: true } },
    { id: "ix-policy-number", kind: "mongo.index", group: "policy-ctx", props: { keys: "policyNumber:1", unique: true } },
    { id: "ix-stream", kind: "mongo.index", group: "billing", props: { keys: "aggregateId:1, version:1", unique: true } },
    { id: "ix-summary-partner", kind: "mongo.index", group: "read-side", props: { keys: "partnerId:1, issuedAt:-1, status:1" } },

    { id: "q-quote-by-cart", kind: "mongo.query", name: "quote by cart", group: "quoting", props: { eq: "cartId", rate: "hot" } },
    { id: "q-policy-by-number", kind: "mongo.query", name: "policy by number", group: "policy-ctx", props: { eq: "policyNumber", rate: "hot" } },
    { id: "q-policy-by-serial", kind: "mongo.query", name: "policy by device serial", group: "policy-ctx", props: { eq: "device.serial", rate: "warm" } },
    { id: "q-load-stream", kind: "mongo.query", name: "load premium stream", group: "billing", props: { eq: "aggregateId", sort: "version:1", rate: "hot" } },
    { id: "q-partner-list", kind: "mongo.query", name: "partner's policies by status", group: "read-side", props: { eq: "partnerId, status", sort: "issuedAt:-1", rate: "hot" } },

    // CQRS: who asks for what, who decides, what happened, who reads it.
    { id: "checkout", kind: "cqrs.actor", name: "Ohmstead checkout", group: "ohmstead", props: { external: true, critical: true } },
    { id: "portal", kind: "cqrs.actor", name: "Ohmstead partner portal", group: "ohmstead", props: { external: true } },

    { id: "QuoteDevice", kind: "cqrs.command", group: "quoting", props: { "idempotency.key": "cartId" } },
    { id: "BindPolicy", kind: "cqrs.command", group: "policy-ctx", props: { critical: true } },
    { id: "CancelPolicy", kind: "cqrs.command", group: "policy-ctx", props: { "idempotency.key": "policyId" } },
    { id: "CollectPremium", kind: "cqrs.command", group: "billing", props: { transport: "async", "idempotency.key": "policyId" } },

    { id: "quote", kind: "cqrs.aggregate", name: "Quote", group: "quoting", props: { concurrency: "optimistic", instances: 2 } },
    { id: "policy", kind: "cqrs.aggregate", name: "Policy", group: "policy-ctx", props: { concurrency: "none", instances: 3, critical: true } },
    { id: "premium", kind: "cqrs.aggregate", name: "Premium", group: "billing", props: { persistence: "event-sourced", concurrency: "optimistic", instances: 2 } },

    { id: "QuoteIssued", kind: "cqrs.event", group: "quoting", props: { publication: "in-memory" } },
    { id: "PolicyIssued", kind: "cqrs.event", group: "policy-ctx", props: { publication: "direct", version: 2, critical: true } },
    { id: "PolicyCancelled", kind: "cqrs.event", group: "policy-ctx", props: { publication: "direct" } },
    { id: "PremiumCollected", kind: "cqrs.event", group: "billing", props: { publication: "cdc" } },
    { id: "PaymentFailed", kind: "cqrs.event", group: "billing", props: { publication: "cdc" } },

    { id: "premium-saga", kind: "cqrs.process_manager", name: "Premium collection", group: "billing", props: { compensates: true, idempotent: true, poison: "park", instances: 2 } },
    { id: "policy-summary", kind: "cqrs.projection", name: "Policy summary", group: "read-side", props: { idempotent: true, poison: "park", instances: 2 } },

    { id: "GetPolicyStatus", kind: "cqrs.query", group: "read-side", props: { consistency: "read-your-writes", critical: true } },
    { id: "ListPartnerPolicies", kind: "cqrs.query", group: "read-side" },
  ],
});

await call("model_link", {
  items: [
    // Kafka and Mongo structure.
    { from: "partner-webhooks", kind: "kafka.consumes", to: "policy.events" },
    { from: "quotes", kind: "mongo.embeds", to: "device" },
    { from: "policies", kind: "mongo.embeds", to: "device" },
    { from: "policies", kind: "mongo.embeds", to: "claims" },
    { from: "policies", kind: "mongo.embeds", to: "partner-terms" },
    { from: "ix-quote-ttl", kind: "mongo.indexes", to: "quotes" },
    { from: "ix-quote-cart", kind: "mongo.indexes", to: "quotes" },
    { from: "ix-policy-number", kind: "mongo.indexes", to: "policies" },
    { from: "ix-stream", kind: "mongo.indexes", to: "premium_events" },
    { from: "ix-summary-partner", kind: "mongo.indexes", to: "policy_summaries" },
    { from: "q-quote-by-cart", kind: "mongo.reads", to: "quotes" },
    { from: "q-policy-by-number", kind: "mongo.reads", to: "policies" },
    { from: "q-policy-by-serial", kind: "mongo.reads", to: "policies" },
    { from: "q-load-stream", kind: "mongo.reads", to: "premium_events" },
    { from: "q-partner-list", kind: "mongo.reads", to: "policy_summaries" },

    // The checkout quotes, then binds. It degrades by hiding the offer when quoting is slow,
    // and retries a bind that timed out.
    { from: "checkout", kind: "cqrs.issues", to: "QuoteDevice", props: { "reliability:timeout": "800ms", "reliability:retries": 0, "reliability:fallback": "hide the protection offer" } },
    { from: "checkout", kind: "cqrs.issues", to: "BindPolicy", props: { "reliability:timeout": "3s", "reliability:retries": 2, "reliability:backoff": "exponential" } },
    { from: "checkout", kind: "cqrs.asks", to: "GetPolicyStatus", props: { "reliability:timeout": "1s", "reliability:retries": 0, "reliability:circuit-breaker": true } },
    { from: "portal", kind: "cqrs.asks", to: "ListPartnerPolicies", props: { "reliability:timeout": "2s", "reliability:retries": 1, "reliability:backoff": "fixed", "reliability:circuit-breaker": true } },

    { from: "quote", kind: "cqrs.handles", to: "QuoteDevice" },
    { from: "policy", kind: "cqrs.handles", to: "BindPolicy" },
    { from: "policy", kind: "cqrs.handles", to: "CancelPolicy" },
    { from: "premium", kind: "cqrs.handles", to: "CollectPremium" },

    { from: "quote", kind: "cqrs.emits", to: "QuoteIssued", props: { on: "QuoteDevice" } },
    { from: "policy", kind: "cqrs.emits", to: "PolicyIssued", props: { on: "BindPolicy" } },
    { from: "policy", kind: "cqrs.emits", to: "PolicyCancelled", props: { on: "CancelPolicy" } },
    { from: "premium", kind: "cqrs.emits", to: "PremiumCollected", props: { on: "CollectPremium" } },
    { from: "premium", kind: "cqrs.emits", to: "PaymentFailed", props: { on: "CollectPremium" } },

    { from: "PolicyIssued", kind: "cqrs.published_on", to: "policy.events" },
    { from: "PolicyCancelled", kind: "cqrs.published_on", to: "policy.events" },
    { from: "PremiumCollected", kind: "cqrs.published_on", to: "billing.events" },
    { from: "PaymentFailed", kind: "cqrs.published_on", to: "billing.events" },
    { from: "CollectPremium", kind: "cqrs.published_on", to: "billing.events" },

    { from: "quote", kind: "cqrs.stored_in", to: "quotes" },
    { from: "policy", kind: "cqrs.stored_in", to: "policies" },
    { from: "premium", kind: "cqrs.stored_in", to: "premium_events" },
    { from: "policy-summary", kind: "cqrs.stored_in", to: "policy_summaries" },

    // The saga collects the first premium once a policy is issued, and cancels it when payment fails.
    { from: "premium-saga", kind: "cqrs.reacts_to", to: "PolicyIssued", props: { "reliability:max-lag": "1m" } },
    { from: "premium-saga", kind: "cqrs.reacts_to", to: "PaymentFailed", props: { "reliability:max-lag": "1m" } },
    { from: "premium-saga", kind: "cqrs.reacts_to", to: "PremiumCollected", props: { "reliability:max-lag": "1m" } },
    { from: "premium-saga", kind: "cqrs.issues", to: "CollectPremium", props: { "reliability:timeout": "5s" } },
    { from: "premium-saga", kind: "cqrs.issues", to: "CancelPolicy", props: { "reliability:timeout": "2s", "reliability:retries": 3, "reliability:backoff": "exponential", "reliability:circuit-breaker": true } },
    { from: "premium", kind: "cqrs.handles", to: "CollectPremium", props: { "reliability:max-lag": "5m" } },

    { from: "policy-summary", kind: "cqrs.projects", to: "PolicyIssued", props: { "reliability:max-lag": "30s" } },
    { from: "policy-summary", kind: "cqrs.projects", to: "PolicyCancelled", props: { "reliability:max-lag": "30s" } },
    { from: "policy-summary", kind: "cqrs.serves", to: "GetPolicyStatus" },
    { from: "policy-summary", kind: "cqrs.serves", to: "ListPartnerPolicies" },
  ],
});

for (const [tool, args] of [
  ["model_validate", {}],
  ["cqrs_trace", { command: "BindPolicy" }],
  ["mongo_plan", { collection: "policy_summaries" }],
  ["reliability_score", {}],
]) {
  console.log(`--- ${tool} ${JSON.stringify(args)}`);
  console.log(await call(tool, args));
  console.log();
}
await client.close();
