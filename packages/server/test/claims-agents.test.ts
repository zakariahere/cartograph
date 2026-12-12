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

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/claims-agents.cg.jsonl");

const connect = async () => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/claims-agents.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: composition("agents", "reliability") }));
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

describe("claims-desk agents example (docs/architecture/claims-agents.cg.jsonl)", () => {
  it("is canonical: load then save is byte-identical", () => {
    const text = readFileSync(FIXTURE, "utf8");
    expect(serializeModel(parseModel(text))).toBe(text);
  });

  it("finds the planted problems", async () => {
    const { call } = await connect();
    const out = await call("model_validate");
    for (const line of [
      "E agents.irreversible-needs-approval payout,issue-refund",
      "E agents.memory-scope desk-notes,intake",
      "E agents.mcp-version claims-mcp,intake",
      "W agents.mcp-sessions claims-mcp",
      "E agents.remote-no-auth repair-partner,repair-quote",
      "E agents.unbounded-loop payout",
      "W agents.oauth-pkce claims-oauth",
      "W agents.over-budget claims-desk",
      "I agents.confused-deputy claims-mcp,intake",
      "I reliability.retry-not-idempotent intake,claims-mcp",
    ])
      expect(out).toContain(line);
  });

  it("prices the desk, and capping the payout loop turns 'unbounded' into minutes", async () => {
    const { call } = await connect();
    expect(await call("agents_budget", { agent: "claims-desk" })).toMatch(/latency unbounded: no worst case at all against a 45s budget\n {2}gap: payout has no loop cap/);
    await call("model_upsert", { items: [{ id: "payout", props: { "max-tool-calls": 4 } }] });
    const after = await call("agents_budget", { agent: "claims-desk" });
    expect(after).toMatch(/LLM calls 8, tool calls 16, memory calls 3/);
    expect(after).toMatch(/latency 14m 1s: OVER budget 45s by 13m 16s/);
  });
});
