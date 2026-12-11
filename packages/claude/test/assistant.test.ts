import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { type PresenceEvent, Workspace } from "@cartograph/core";
import { kafka } from "@cartograph/addon-kafka";
import { INSTRUCTIONS, commentTools, coreTools } from "@cartograph/mcp";
import type { ClaudeEvent } from "@cartograph/web";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { Assistant, configDir, credentialSource, resolveSettings, toApiTools } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl");

// ---------------------------------------------------------------- a recorded Claude API

type Sse = Record<string, unknown>;
const sse = (events: Sse[]) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");

const start = (id: string): Sse => ({
  type: "message_start",
  message: { id, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 900, output_tokens: 1, cache_read_input_tokens: 800, cache_creation_input_tokens: 0 } },
});
const stop = (reason: string, output = 40): Sse[] => [
  { type: "message_delta", delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: output } },
  { type: "message_stop" },
];
const text = (index: number, s: string): Sse[] => [
  { type: "content_block_start", index, content_block: { type: "text", text: "" } },
  ...s.match(/.{1,6}/g)!.map((t) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text: t } })),
  { type: "content_block_stop", index },
];
/** A tool call whose JSON arrives in small fragments, as eager input streaming sends it. */
const call = (index: number, id: string, name: string, input: unknown, size = 9): Sse[] => [
  { type: "content_block_start", index, content_block: { type: "tool_use", id, name, input: {} } },
  ...JSON.stringify(input)
    .match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!
    .map((p) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: p } })),
  { type: "content_block_stop", index },
];

/** A client whose fetch plays one recorded turn per request, slowly enough for partial inputs to show. */
const recorded = (turns: Sse[][], seen: { body: Record<string, unknown>; headers: Headers }[] = []) => () =>
  new Anthropic({
    apiKey: "test-key",
    maxRetries: 0,
    fetch: (async (_url: string, init: RequestInit) => {
      seen.push({ body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
      const turn = turns.shift();
      if (!turn) return new Response(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no more turns" } }), { status: 400 });
      const chunks = sse(turn).match(/[\s\S]{1,200}/g)!;
      const body = new ReadableStream({
        async pull(c) {
          const next = chunks.shift();
          if (next === undefined) return c.close();
          await new Promise((r) => setTimeout(r, 8));
          c.enqueue(new TextEncoder().encode(next));
        },
      });
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    }) as typeof fetch,
  });

const setup = async (turns: Sse[][]) => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["kafka"] }));
  const presence: PresenceEvent[] = [];
  const ws = await Workspace.open(root, [kafka], { publish: (e) => presence.push(e) });
  await ws.load("shop");
  const events: ClaudeEvent[] = [];
  const seen: { body: Record<string, unknown>; headers: Headers }[] = [];
  const assistant = new Assistant({
    workspace: ws,
    tools: [...coreTools, ...commentTools, ...ws.registry.tools],
    instructions: INSTRUCTIONS,
    author: "claude",
    emit: (e) => events.push(e),
    presence: { publish: (e) => presence.push(e) },
    client: recorded(turns, seen),
    env: {},
    partialEveryMs: 0,
  });
  return { ws, assistant, events, presence, seen };
};

const PAYMENTS = {
  model: "shop",
  items: [
    { id: "payments-svc", kind: "producer", name: "Payments service", group: "payments-domain" },
    { id: "payments.events", kind: "topic", name: "payments.events", group: "payments-domain", props: { cluster: "main", partitions: 6, "replication.factor": 3, "min.insync.replicas": 2 } },
  ],
};

describe("Claude in the room", () => {
  it("streams a change as it is written, commits it through the tools, then answers", async () => {
    const { ws, assistant, events, presence, seen } = await setup([
      [start("m1"), ...text(0, "Adding the payments service."), ...call(1, "tu1", "model_upsert", PAYMENTS), ...stop("tool_use")],
      [start("m2"), ...call(0, "tu2", "model_link", { model: "shop", items: [{ from: "payments-svc", kind: "produces", to: "payments.events" }] }), ...stop("tool_use")],
      [start("m3"), ...text(0, "Done: `payments-svc` now produces to `payments.events`."), ...stop("end_turn")],
    ]);
    const r = assistant.ask("Zak", { prompt: "add a payments service", model: "shop", selection: ["orders"] });
    expect("run" in r).toBe(true);
    await assistant.idle();

    // "Claude has read it" once, right after the start, though three responses streamed
    expect(events.filter((e) => e.kind === "seen")).toEqual([{ kind: "seen", run: (r as { run: string }).run }]);
    expect(events.findIndex((e) => e.kind === "seen")).toBe(1);

    // the page saw the upsert grow: first an item with only an id, later the whole thing
    const partials = events.filter((e): e is Extract<ClaudeEvent, { kind: "call" }> => e.kind === "call" && e.call === "tu1");
    expect(partials.length).toBeGreaterThan(3);
    const items = (e: (typeof partials)[number]) => ((e.input as { items?: { id?: string; name?: string }[] }).items ?? []);
    expect(partials.some((e) => !e.done && items(e).length === 1 && items(e)[0]!.id === "payments-svc" && !items(e)[0]!.name)).toBe(true);
    expect(partials.at(-1)).toMatchObject({ done: true, input: PAYMENTS });

    const results = events.filter((e) => e.kind === "result");
    expect(results).toHaveLength(2);
    expect(results.map((e) => e.kind === "result" && [e.ok, e.text])).toEqual([[true, expect.any(String)], [true, expect.any(String)]]);
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "done", usage: { input: 2700, output: 120, cacheRead: 2400 } });

    const m = await ws.model("shop");
    expect(m.elements.get("payments-svc")?.name).toBe("Payments service");
    expect(m.edges.has("payments-svc>kafka.produces>payments.events")).toBe(true);
    // written by Claude, like its edits over MCP
    expect((await ws.log("shop")).at(-1)?.author).toBe("claude");

    // its cursor went to what it was writing while it wrote it
    const states = presence.flatMap((p) => (p.type === "state" ? [p.state] : []));
    expect(states.some((s) => s.doing === "writing" && s.cursor && "at" in s.cursor && s.cursor.at === "payments.events")).toBe(true);
    expect(states.at(-1)?.doing).toBeUndefined();

    // what went to the API
    const body = seen[0]!.body;
    expect(body.model).toBe("claude-opus-5-5");
    expect(body.output_config).toEqual({ effort: "high" });
    expect(body.thinking).toEqual({ type: "adaptive", display: "summarized" });
    expect(body.fallbacks).toBe("default");
    expect(seen[0]!.headers.get("anthropic-beta")).toContain("server-side-fallback-2026-07-01");
    const tools = body.tools as { name: string; eager_input_streaming?: boolean; input_schema: Record<string, unknown> }[];
    expect(tools.every((t) => t.eager_input_streaming)).toBe(true);
    expect(tools.some((t) => "$schema" in t.input_schema)).toBe(false);
    const first = (body.messages as { content: string }[])[0]!.content;
    expect(first).toContain('Open model: "shop"');
    expect(first).toContain("Selected in the view: orders.");
    expect(first).toContain("Zak asks this");
    // history is append-only: the third request starts with everything the second one sent
    const msgs = (i: number) => JSON.stringify(seen[i]!.body.messages);
    expect(msgs(2).startsWith(msgs(1).slice(0, -1))).toBe(true);
  });

  it("does not run a call whose input does not fit its tool, and tells Claude why", async () => {
    const { ws, assistant, events } = await setup([
      [start("m1"), ...call(0, "tu1", "model_upsert", { model: "shop", items: "payments" }), ...stop("tool_use")],
      [start("m2"), ...text(0, "Sorry."), ...stop("end_turn")],
    ]);
    const before = (await ws.model("shop")).version;
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    const result = events.find((e) => e.kind === "result");
    expect(result).toMatchObject({ ok: false });
    expect(result && result.kind === "result" && result.text).toContain("invalid input, nothing was run");
    expect((await ws.model("shop")).version).toBe(before);
  });

  it("shows a schema rejection as a failed call, and the model stays as it was", async () => {
    const { ws, assistant, events } = await setup([
      [start("m1"), ...call(0, "tu1", "model_upsert", { model: "shop", items: [{ id: "t", kind: "topic", props: { partitions: "many" } }] }), ...stop("tool_use")],
      [start("m2"), ...stop("end_turn")],
    ]);
    const before = (await ws.model("shop")).version;
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(events.find((e) => e.kind === "result")).toMatchObject({ ok: false });
    expect((await ws.model("shop")).version).toBe(before);
  });

  it("runs one request at a time, and stops when asked", async () => {
    const { assistant, events } = await setup([[start("m1"), ...text(0, "x".repeat(600)), ...stop("end_turn")]]);
    assistant.ask("Zak", { prompt: "first", model: "shop" });
    expect(assistant.ask("Ada", { prompt: "second" })).toMatchObject({ status: 409 });
    expect(assistant.status(true).busy?.by).toBe("Zak");
    expect(assistant.reset()).toMatchObject({ ok: false });
    await new Promise((r) => setTimeout(r, 40));
    expect(assistant.stop()).toBe(true);
    await assistant.idle();
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "stopped" });
    expect(assistant.status(true).busy).toBeUndefined();
  });

  it("never runs the tools of a refused turn", async () => {
    const { ws, assistant, events } = await setup([[start("m1"), ...call(0, "tu1", "model_remove", { model: "shop", ids: ["orders"] }), ...stop("refusal")]]);
    const before = (await ws.model("shop")).version;
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "refused" });
    expect(events.some((e) => e.kind === "result")).toBe(false);
    expect((await ws.model("shop")).version).toBe(before);
  });

  it("says what failed without leaking the key, and keeps the log for pages that open later", async () => {
    const { assistant } = await setup([]);
    assistant.ask("Zak", { prompt: "hello", model: "shop" });
    await assistant.idle();
    const { log, status } = assistant.state(true);
    expect(log[0]).toMatchObject({ kind: "start", by: "Zak", prompt: "hello" });
    const end = log.at(-1)!;
    expect(end).toMatchObject({ kind: "end", outcome: "failed" });
    expect(JSON.stringify(log)).not.toContain("test-key");
    expect(status).toMatchObject({ model: "claude-opus-5-5", effort: "high", canAsk: true });
    expect(assistant.reset()).toEqual({ ok: true });
    expect(assistant.state(true).log).toEqual([]);
  });

  it("merges streamed text in the log, one entry per answer", async () => {
    const { assistant } = await setup([[start("m1"), ...text(0, "one two three four five six"), ...stop("end_turn")]]);
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    const texts = assistant.state(true).log.filter((e) => e.kind === "text");
    expect(texts).toEqual([expect.objectContaining({ delta: "one two three four five six" })]);
  });
});

describe("settings and credentials", () => {
  it("takes the latest Opus by default, cartograph.json next, the environment last", async () => {
    const root = tmpRoot();
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: [], claude: { effort: "medium" } }));
    const ws = await Workspace.open(root, []);
    expect(resolveSettings(ws, {})).toMatchObject({ model: "claude-opus-5-5", effort: "medium" });
    expect(resolveSettings(ws, { CARTOGRAPH_CLAUDE_MODEL: "claude-sonnet-5-5", CARTOGRAPH_CLAUDE_EFFORT: "low" })).toMatchObject({ model: "claude-sonnet-5-5", effort: "low" });
    expect(resolveSettings(ws, { CARTOGRAPH_CLAUDE_MODEL: "gpt-5; rm -rf" }).model).toBe("claude-opus-5-5");
  });

  it("rejects a config that names something other than a Claude model", async () => {
    const root = tmpRoot();
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: [], claude: { model: "https://evil" } }));
    await expect(Workspace.open(root, [])).rejects.toThrow(/Claude model id/);
  });

  it("knows where credentials come from without reading them", () => {
    expect(credentialSource({ ANTHROPIC_API_KEY: "x" })).toBe("env");
    expect(credentialSource({ ANTHROPIC_CONFIG_DIR: join(tmpRoot(), "nope") })).toBe("none");
    // `ant auth login` on Windows writes under %APPDATA%\Anthropic, not ~/.config.
    const appData = tmpRoot();
    mkdirSync(join(appData, "Anthropic", "credentials"), { recursive: true });
    expect(credentialSource({ APPDATA: appData }, "win32")).toBe("profile");
    expect(credentialSource({ APPDATA: appData }, "linux")).not.toBe("profile");
    expect(configDir({ XDG_CONFIG_HOME: "/x" }, "linux")).toBe(join("/x", "anthropic"));
  });

  it("hands Claude the MCP tools with their JSON schemas, defaults optional", () => {
    const tools = toApiTools(coreTools);
    const get = tools.find((t) => t.spec.name === "model_get")!;
    expect(get.param.input_schema.required).toEqual(["id"]);
    expect(get.schema.parse({ id: "x" })).toEqual({ id: "x", depth: 1 });
  });
});
