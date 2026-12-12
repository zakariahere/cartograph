import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openWorkspace, parseModel, serializeModel } from "@cartograph/core";
import { createServer } from "@cartograph/mcp";
import { exportTool } from "@cartograph/render-excalidraw";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { ADDONS } from "../src/addons.ts";
import { composition } from "./compose.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl");

const connect = async (addons: string[] = ["kafka"]) => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: composition(...addons) }));
  const ws = await openWorkspace(root, ADDONS);
  const server = createServer({ workspace: ws, author: "claude", extraTools: [exportTool] });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return (r.content as { text: string }[]).map((c) => c.text).join("\n");
  };
  return { client, call, root };
};

describe("example model (docs/architecture/shop.cg.jsonl)", () => {
  it("is canonical: load then save is byte-identical", () => {
    const text = readFileSync(FIXTURE, "utf8");
    expect(serializeModel(parseModel(text))).toBe(text);
  });

  it("exposes the core tools, the export and the Kafka tool, nothing else", async () => {
    const { client } = await connect();
    expect((await client.listTools()).tools.map((t) => t.name).sort()).toEqual([
      "comment_add",
      "comment_list",
      "comment_resolve",
      "export_excalidraw",
      "kafka_check_ordering",
      "model_diff",
      "model_get",
      "model_link",
      "model_outline",
      "model_query",
      "model_remove",
      "model_upsert",
      "model_validate",
    ]);
  });

  it("model_validate reports the planted problems", async () => {
    const { call } = await connect();
    const out = await call("model_validate");
    expect(out).toMatch(/^E kafka\.critical-durability iot-gw: critical producer with acks=1/m);
    expect(out).toMatch(/^W kafka\.idle-members billing,orders: 4 members for 3 partition/m);
    expect(out).toMatch(/^W kafka\.no-dlq analytics:/m);
    expect(out).toMatchSnapshot();
  });

  it("model_outline snapshot", async () => {
    const { call } = await connect();
    expect(await call("model_outline")).toMatchSnapshot();
  });

  it("model_get and kafka_check_ordering snapshots", async () => {
    const { call } = await connect();
    expect(await call("model_get", { id: "orders" })).toMatchSnapshot();
    expect(await call("kafka_check_ordering", { topic: "orders" })).toMatchSnapshot();
  });

  it("fixing the planted problems through the tools clears them", async () => {
    const { call } = await connect();
    expect(await call("model_upsert", { items: [{ id: "iot-gw", props: { acks: "all" } }, { id: "billing", props: { members: 3 } }] })).toMatch(/^ok v\d+/);
    expect(await call("model_upsert", { items: [{ id: "analytics", props: { iso: "read_committed", poison: "stop" } }] })).toMatch(/^ok/);
    expect(await call("model_validate")).toBe("0 error · 0 warn · 0 info");
  });

  it("writes the drawing inside the workspace only", async () => {
    const { call, root } = await connect();
    expect(await call("export_excalidraw")).toBe("wrote docs/architecture/shop.excalidraw · 13 boxes · 9 arrows · 4 notes");
    expect(JSON.parse(readFileSync(join(root, "docs/architecture/shop.excalidraw"), "utf8")).type).toBe("excalidraw");
    expect(await call("export_excalidraw", { path: "../escape.excalidraw" })).toMatch(/inside the workspace/);
  });
});

describe("example model with the reliability lens", () => {
  const lens = () => connect(["kafka", "reliability"]);

  it("adds reliability_score and nothing else", async () => {
    const { client } = await lens();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names.filter((n) => !n.startsWith("model_") && !n.startsWith("comment_") && n !== "export_excalidraw").sort()).toEqual(["kafka_check_ordering", "reliability_score"]);
  });

  it("adds its own gaps to model_validate, without repeating Kafka's", async () => {
    const { call } = await lens();
    const out = await call("model_validate");
    expect(out).toMatch(/^W reliability\.no-bulkhead analytics,orders,payments:/m);
    expect(out).toMatch(/^W reliability\.single-instance iot-gw:/m);
    expect(out).toMatch(/^W reliability\.retry-not-idempotent iot-gw,/m);
    expect(out).not.toMatch(/reliability\.no-failure-path analytics/);
    expect(out).not.toMatch(/reliability\.not-durable/);
  });

  it("reliability_score snapshot", async () => {
    const { call } = await lens();
    expect(await call("reliability_score")).toMatchSnapshot();
  });

  it("fixing the payment flow through the tools lifts it to an A", async () => {
    const { call } = await lens();
    expect(await call("reliability_score", { flow: "payment-svc" })).toMatch(/^E payment-svc/m);
    expect(await call("model_upsert", { items: [{ id: "analytics", props: { poison: "skip", iso: "read_committed", "reliability:bulkhead": true } }] })).toMatch(/^ok/);
    expect(
      await call("model_link", { items: [{ from: "analytics", kind: "consumes", to: "payments", props: { "reliability:idempotent": true, "reliability:max-lag": "2m" } }] }),
    ).toMatch(/^ok/);
    expect(await call("reliability_score", { flow: "payment-svc" })).toMatch(/^A payment-svc "Payment service \(critical\)" 7\/7$/m);
  });

  it("refuses a resilience prop that does not fit", async () => {
    const { call } = await lens();
    expect(await call("model_upsert", { items: [{ id: "main", props: { "reliability:instances": 3 } }] })).toMatch(/reliability: props do not apply to cluster/);
    expect(await call("model_upsert", { items: [{ id: "billing", props: { "reliability:backoff": "lots" } }] })).toMatch(/billing\.reliability:backoff/);
  });
});
