// Rebuilds the example model (docs/architecture/shop.cg.jsonl) by driving the bundled server
// over stdio, exactly as Claude Code would, then draws it.
//   npm run build; node scripts/example.mjs
import { existsSync, rmSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

for (const f of ["docs/architecture/shop.cg.jsonl", ".cartograph/shop.ops.jsonl"]) if (existsSync(f)) rmSync(f);

const transport = new StdioClientTransport({
  command: process.execPath,
  args: ["dist/cartograph.mjs", "--root", "."],
  env: { ...process.env, CARTOGRAPH_AUTHOR: "example" },
  stderr: "inherit",
});
const client = new Client({ name: "example", version: "1" });
await client.connect(transport);

const call = async (name, args) => {
  const r = await client.callTool({ name, arguments: args });
  const text = r.content.map((c) => c.text).join("\n");
  if (r.isError) throw new Error(`${name}: ${text}`);
  return text;
};

await call("model_upsert", {
  model: "shop",
  items: [
    { id: "platform", kind: "group", name: "Platform" },
    { id: "orders-domain", kind: "group", name: "Orders" },
    { id: "payments-domain", kind: "group", name: "Payments" },
    { id: "iot", kind: "group", name: "IoT" },
    { id: "main", kind: "kafka.cluster", name: "Main cluster", group: "platform", props: { brokers: 3, provider: "self-managed" } },

    { id: "orders", kind: "topic", group: "orders-domain", props: { partitions: 3, "replication.factor": 2, key: "orderId", ordering: "per-key", retention: "7d", cluster: "main" } },
    { id: "db.orders", kind: "topic", name: "db.orders (CDC)", group: "orders-domain", props: { partitions: 3, "replication.factor": 3, "min.insync.replicas": 2, "cleanup.policy": "compact", key: "orders.id", cluster: "main" } },
    { id: "payments", kind: "topic", group: "payments-domain", props: { partitions: 6, "replication.factor": 3, "min.insync.replicas": 2, key: "paymentId", ordering: "per-key", critical: true, cluster: "main" } },
    { id: "billing.dlq", kind: "topic", group: "payments-domain", props: { partitions: 1, "replication.factor": 3, "min.insync.replicas": 2, retention: "30d", cluster: "main" } },
    { id: "iot-telemetry", kind: "topic", group: "iot", props: { partitions: 12, "replication.factor": 3, "min.insync.replicas": 2, key: "deviceId", retention: "3d", cluster: "main" } },

    { id: "order-svc", kind: "producer", name: "Order service", group: "orders-domain", props: { "key.strategy": "orderId" } },
    { id: "payment-svc", kind: "producer", name: "Payment service", group: "payments-domain", props: { "transactional.id": "payment-svc-tx", "key.strategy": "paymentId" } },
    { id: "iot-gw", kind: "producer", name: "IoT gateway", group: "iot", props: { acks: "1", critical: true, "key.strategy": "deviceId" } },

    { id: "billing", kind: "consumer_group", group: "payments-domain", props: { members: 4, "isolation.level": "read_committed", "commit.strategy": "sync" } },
    { id: "analytics", kind: "consumer_group", group: "platform", props: { members: 2 } },

    { id: "debezium-orders", kind: "connector", name: "Debezium source (orders DB)", group: "orders-domain", props: { type: "source", class: "io.debezium.connector.postgresql.PostgresConnector" } },
    { id: "es-sink", kind: "connector", name: "Elasticsearch sink", group: "iot", props: { type: "sink", class: "io.confluent.connect.elasticsearch.ElasticsearchSinkConnector", tasks: 3 } },
  ],
});

await call("model_link", {
  model: "shop",
  items: [
    { from: "order-svc", kind: "produces", to: "orders" },
    { from: "payment-svc", kind: "produces", to: "payments" },
    { from: "iot-gw", kind: "produces", to: "iot-telemetry" },
    { from: "debezium-orders", kind: "produces", to: "db.orders" },
    { from: "billing", kind: "consumes", to: "orders" },
    { from: "analytics", kind: "consumes", to: "orders" },
    { from: "analytics", kind: "consumes", to: "payments" },
    { from: "es-sink", kind: "consumes", to: "iot-telemetry" },
    { from: "billing.dlq", kind: "dlq_for", to: "billing" },
  ],
});

// What the design declares about resilience, as reliability: props on Kafka's own elements and edges.
// Some gaps stay on purpose: analytics mixes critical and minor topics, nobody watches its lag,
// and the IoT gateway is critical but runs one instance.
await call("model_upsert", {
  model: "shop",
  items: [
    { id: "order-svc", props: { "reliability:instances": 2 } },
    { id: "payment-svc", props: { "reliability:instances": 3 } },
    { id: "iot-gw", props: { "reliability:instances": 1 } },
  ],
});
await call("model_link", {
  model: "shop",
  items: [
    { from: "billing", kind: "consumes", to: "orders", props: { "reliability:idempotent": true, "reliability:max-lag": "5m" } },
    { from: "es-sink", kind: "consumes", to: "iot-telemetry", props: { "reliability:idempotent": true, "reliability:max-lag": "15m" } },
  ],
});

console.log(await call("model_outline", {}));
console.log();
console.log(await call("model_validate", {}));
console.log();
console.log(await call("reliability_score", {}));
console.log();
console.log(await call("export_excalidraw", {}));
await client.close();
