import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openWorkspace, parseModel, serializeModel } from "@cartograph/core";
import { createServer } from "@cartograph/mcp";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { ADDONS } from "../src/addons.ts";
import { composition } from "./compose.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/insurance.cg.jsonl");

const connect = async () => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/insurance.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: composition("kafka", "mongo", "cqrs", "reliability") }));
  const ws = await openWorkspace(root, ADDONS);
  const server = createServer({ workspace: ws, author: "claude" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await client.callTool({ name, arguments: args });
    return (r.content as { text: string }[]).map((c) => c.text).join("\n");
  };
  return { client, call };
};

describe("embedded-insurance example (docs/architecture/insurance.cg.jsonl)", () => {
  it("is canonical: load then save is byte-identical", () => {
    const text = readFileSync(FIXTURE, "utf8");
    expect(serializeModel(parseModel(text))).toBe(text);
  });

  it("adds one tool per add-on that earns one", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).filter((n) => !n.startsWith("model_") && !n.startsWith("comment_"));
    expect(names.sort()).toEqual(["cqrs_trace", "kafka_check_ordering", "mongo_plan", "reliability_score"]);
  });

  it("finds the planted problems across CQRS, Kafka and MongoDB", async () => {
    const { call } = await connect();
    const out = await call("model_validate");
    for (const line of [
      /^E cqrs\.command-idempotency BindPolicy,checkout:/m,
      /^E cqrs\.aggregate-concurrency policy:/m,
      /^E cqrs\.dual-write PolicyIssued,policy,policies,policy\.events:/m,
      /^E cqrs\.read-your-writes GetPolicyStatus,policy-summary,checkout:/m,
      /^E mongo\.unbounded-array claims,policies:/m,
      /^W mongo\.esr q-partner-list,ix-summary-partner,policy_summaries:/m,
      /^W kafka\.no-dlq partner-webhooks:/m,
      /^W reliability\.no-timeout policy,policies,policy>cqrs\.stored_in>policies:/m,
    ])
      expect(out).toMatch(line);
    expect(out).toMatchSnapshot();
  });

  it("cqrs_trace, mongo_plan and reliability_score snapshots", async () => {
    const { call } = await connect();
    expect(await call("cqrs_trace", { command: "BindPolicy" })).toMatchSnapshot();
    expect(await call("mongo_plan", { collection: "policy_summaries" })).toMatchSnapshot();
    expect(await call("reliability_score")).toMatchSnapshot();
  });

  it("fixing the bind through the tools clears its CQRS errors", async () => {
    const { call } = await connect();
    expect(
      await call("model_upsert", {
        items: [
          { id: "BindPolicy", props: { "idempotency.key": "checkoutOrderId" } },
          { id: "policy", props: { concurrency: "optimistic" } },
          { id: "PolicyIssued", props: { publication: "outbox" } },
          { id: "PolicyCancelled", props: { publication: "outbox" } },
          { id: "GetPolicyStatus", props: { consistency: "eventual" } },
        ],
      }),
    ).toMatch(/^ok/);
    const trace = await call("cqrs_trace", { command: "BindPolicy" });
    expect(trace).not.toMatch(/^ {2}E /m);
    expect(trace).toMatch(/1 problem\(s\) on this path:\n {2}W cqrs\.saga-deadline/);
  });
});
