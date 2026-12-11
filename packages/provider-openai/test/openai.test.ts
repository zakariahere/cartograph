import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kafka } from "@cartograph/addon-kafka";
import { Assistant, chooseAssistant, readPersonal } from "@cartograph/claude";
import { type PresenceEvent, Workspace } from "@cartograph/core";
import { INSTRUCTIONS, commentTools, coreTools } from "@cartograph/mcp";
import type { ClaudeEvent } from "@cartograph/web";
import { describe, expect, it } from "vitest";
import { tmpRoot } from "../../core/test/fixtures.ts";
import { OpenAIProvider, type OpenAISettings, parsePartialJson, profileFor, resolveOpenAISettings } from "../src/index.ts";

const FIXTURE = join(import.meta.dirname, "../../../docs/architecture/shop.cg.jsonl");

// ---------------------------------------------------------------- a recorded OpenAI-compatible server

type Chunk = Record<string, unknown>;
const delta = (d: Record<string, unknown>, finish: string | null = null): Chunk => ({ choices: [{ index: 0, delta: d, finish_reason: finish }] });
const say = (s: string): Chunk[] => s.match(/.{1,5}/g)!.map((t) => delta({ content: t }));
const reason = (s: string, field = "reasoning_content"): Chunk[] => s.match(/.{1,8}/g)!.map((t) => delta({ [field]: t }));
/** A tool call whose arguments arrive in fragments (llama.cpp, LM Studio, vLLM). */
const call = (index: number, id: string, name: string, input: unknown, size = 7): Chunk[] => {
  const parts = JSON.stringify(input).match(new RegExp(`[\\s\\S]{1,${size}}`, "g"))!;
  return [
    delta({ tool_calls: [{ index, id, type: "function", function: { name, arguments: "" } }] }),
    ...parts.map((p) => delta({ tool_calls: [{ index, function: { arguments: p } }] })),
  ];
};
/** A tool call that arrives whole in one chunk (Ollama). */
const wholeCall = (index: number, id: string, name: string, input: unknown): Chunk[] => [
  delta({ tool_calls: [{ index, id, type: "function", function: { name, arguments: JSON.stringify(input) } }] }),
];
const end = (finish: string, prompt = 30_000, out = 50): Chunk[] => [delta({}, finish), { choices: [], usage: { prompt_tokens: prompt, completion_tokens: out } }];

const recorded = (turns: Chunk[][], seen: { url: string; body: Record<string, unknown>; headers: Headers }[] = [], nCtx?: number) =>
  (async (url: string, init: RequestInit) => {
    if (url.endsWith("/models"))
      return nCtx ? Response.json({ object: "list", data: [{ id: "qwen4:35b-a3b", meta: { n_ctx: nCtx } }] }) : new Response("not here", { status: 404 });
    seen.push({ url, body: JSON.parse(String(init.body)), headers: new Headers(init.headers) });
    const turn = turns.shift();
    if (!turn) return new Response(JSON.stringify({ error: { message: "no more turns" } }), { status: 400 });
    const chunks = (turn.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n").match(/[\s\S]{1,90}/g)!;
    const body = new ReadableStream({
      async pull(c) {
        const next = chunks.shift();
        if (next === undefined) return c.close();
        await new Promise((r) => setTimeout(r, 4));
        c.enqueue(new TextEncoder().encode(next));
      },
    });
    return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
  }) as typeof fetch;

const SETTINGS: OpenAISettings = {
  baseUrl: "http://127.0.0.1:11434/v1",
  model: "qwen4:35b-a3b",
  effort: "high",
  maxTurns: 10,
  profile: profileFor("qwen4:35b-a3b"),
};

const setup = async (turns: Chunk[][], settings: Partial<OpenAISettings> = {}, nCtx?: number) => {
  const root = tmpRoot();
  mkdirSync(join(root, "docs/architecture"), { recursive: true });
  copyFileSync(FIXTURE, join(root, "docs/architecture/shop.cg.jsonl"));
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["kafka"] }));
  const presence: PresenceEvent[] = [];
  const ws = await Workspace.open(root, [kafka], { publish: (e) => presence.push(e) });
  await ws.load("shop");
  const events: ClaudeEvent[] = [];
  const seen: { url: string; body: Record<string, unknown>; headers: Headers }[] = [];
  const provider = new OpenAIProvider({ settings: { ...SETTINGS, ...settings }, fetch: recorded(turns, seen, nCtx) });
  const assistant = new Assistant({
    workspace: ws,
    tools: [...coreTools, ...commentTools, ...ws.registry.tools],
    instructions: INSTRUCTIONS,
    author: "qwen",
    provider,
    emit: (e) => events.push(e),
    presence: { publish: (e) => presence.push(e) },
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
const LINK = { model: "shop", items: [{ from: "payments-svc", kind: "produces", to: "payments.events" }] };

const callsOf = (events: ClaudeEvent[], id: string) => events.filter((e): e is Extract<ClaudeEvent, { kind: "call" }> => e.kind === "call" && e.call === id);

describe("an OpenAI-compatible model in the room", () => {
  it("draws a call while its arguments stream in fragments, commits it, and answers", async () => {
    const { ws, assistant, events, presence, seen } = await setup([
      [...reason("Payments need a producer and a topic."), ...say("Adding the payments service."), ...call(0, "c1", "model_upsert", PAYMENTS), ...end("tool_calls")],
      [...call(0, "c2", "model_link", LINK), ...end("tool_calls", 34_000)],
      [...say("Done: `payments-svc` produces to `payments.events`."), ...end("stop", 36_000)],
    ]);
    assistant.ask("Zak", { prompt: "add a payments service", model: "shop" });
    await assistant.idle();

    // the upsert grew on the page: an item with only its id first, the whole input last
    const partials = callsOf(events, "c1");
    expect(partials.length).toBeGreaterThan(5);
    const items = (e: (typeof partials)[number]) => (e.input as { items?: { id?: string; name?: string }[] }).items ?? [];
    expect(partials.some((e) => !e.done && items(e)[0]?.id === "payments-svc" && !items(e)[0]?.name)).toBe(true);
    expect(partials.at(-1)).toMatchObject({ done: true, input: PAYMENTS });

    expect(events.filter((e) => e.kind === "thinking").map((e) => e.kind === "thinking" && e.delta).join("")).toBe("Payments need a producer and a topic.");
    expect(events.filter((e) => e.kind === "result").map((e) => e.kind === "result" && e.ok)).toEqual([true, true]);
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "done", usage: { input: 100_000, output: 150 } });
    expect(events.at(-1)).not.toHaveProperty("message");

    const m = await ws.model("shop");
    expect(m.edges.has("payments-svc>kafka.produces>payments.events")).toBe(true);
    expect((await ws.log("shop")).at(-1)?.author).toBe("qwen");

    // the room sees it as Qwen, not as Claude
    const states = presence.flatMap((p) => (p.type === "state" ? [p.state] : []));
    expect(states[0]?.name).toBe("Qwen");
    expect(assistant.status(true)).toMatchObject({ provider: "openai", name: "Qwen", model: "qwen4:35b-a3b", credentials: "local" });

    // the wire: OpenAI tools, streaming with usage, Qwen's sampling, no key on a local server
    const body = seen[0]!.body;
    expect(seen[0]!.url).toBe("http://127.0.0.1:11434/v1/chat/completions");
    expect(seen[0]!.headers.get("authorization")).toBeNull();
    expect(body).toMatchObject({ model: "qwen4:35b-a3b", stream: true, stream_options: { include_usage: true }, temperature: 0.6, top_p: 0.95, top_k: 20, reasoning_effort: "high" });
    const tools = body.tools as { type: string; function: { name: string; parameters: Record<string, unknown> } }[];
    expect(tools.every((t) => t.type === "function" && t.function.parameters.type === "object")).toBe(true);
    const messages = (i: number) => seen[i]!.body.messages as Record<string, unknown>[];
    expect(messages(0)[0]).toMatchObject({ role: "system" });
    expect(String(messages(0)[0]!.content)).toContain("You are Qwen, working inside Cartograph");
    expect(String(messages(0)[0]!.content)).toContain("Never write a tool call as text");
    // the second request carries the call and its result the OpenAI way, and history only grows
    expect(messages(1).slice(-2)).toMatchObject([
      { role: "assistant", content: "Adding the payments service.", tool_calls: [{ id: "c1", type: "function", function: { name: "model_upsert", arguments: JSON.stringify(PAYMENTS) } }] },
      { role: "tool", tool_call_id: "c1" },
    ]);
    expect(JSON.stringify(messages(2)).startsWith(JSON.stringify(messages(1)).slice(0, -1))).toBe(true);
  });

  it("takes a call that arrives whole in one chunk, as Ollama sends it", async () => {
    const { ws, assistant, events } = await setup([[...wholeCall(0, "c1", "model_upsert", PAYMENTS), ...wholeCall(1, "c2", "model_link", LINK), ...end("stop")], [...say("ok"), ...end("stop")]]);
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(callsOf(events, "c1").at(-1)).toMatchObject({ done: true, input: PAYMENTS });
    expect(callsOf(events, "c2").at(-1)).toMatchObject({ done: true, input: LINK });
    // the first call was marked whole as soon as the second began, so it solidifies in order
    const i1 = events.findIndex((e) => e.kind === "call" && e.call === "c1" && e.done);
    const i2 = events.findIndex((e) => e.kind === "call" && e.call === "c2");
    expect(i1).toBeLessThan(i2);
    expect((await ws.model("shop")).edges.has("payments-svc>kafka.produces>payments.events")).toBe(true);
  });

  it("routes <think> left in the content to thinking, even split across chunks", async () => {
    const pieces = ["<th", "ink>weigh", " the options</thi", "nk>The answer", "."];
    const { assistant, events } = await setup([[...pieces.map((p) => delta({ content: p })), ...end("stop")]]);
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    const joined = (k: string) => events.filter((e) => e.kind === k).map((e) => ("delta" in e ? e.delta : "")).join("");
    expect(joined("thinking")).toBe("weigh the options");
    expect(joined("text")).toBe("The answer.");
  });

  it("never runs a call whose complete arguments do not parse, and tells the model", async () => {
    const broken = [delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "model_upsert", arguments: '{"model":"shop","items":[{"id":"x",' } }] })];
    const { ws, assistant, events, seen } = await setup([[...broken, ...end("tool_calls")], [...say("Sorry."), ...end("stop")]]);
    const before = (await ws.model("shop")).version;
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(events.find((e) => e.kind === "result")).toMatchObject({ ok: false, text: expect.stringContaining("invalid input, nothing was run") });
    expect((await ws.model("shop")).version).toBe(before);
    const tool = (seen[1]!.body.messages as { role: string; content: string }[]).find((m) => m.role === "tool")!;
    expect(tool.content.startsWith("Error: invalid input")).toBe(true);
  });

  it("says so when the server read far less of the prompt than was sent", async () => {
    const { assistant, events } = await setup([[...say("hi"), ...end("stop", 800)]]);
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "done", message: expect.stringContaining("OLLAMA_CONTEXT_LENGTH") });
  });

  it("explains a missing model and an absent server in words, without retrying them", async () => {
    const root = tmpRoot();
    const ws = await Workspace.open(root, []);
    const notFound = new OpenAIProvider({
      settings: SETTINGS,
      fetch: (async () => new Response(JSON.stringify({ error: { message: 'model "qwen4:35b-a3b" not found, try pulling it first' } }), { status: 404 })) as unknown as typeof fetch,
    });
    const events: ClaudeEvent[] = [];
    const a = new Assistant({ workspace: ws, tools: coreTools, instructions: "", author: "qwen", provider: notFound, emit: (e) => events.push(e), presence: { publish: () => undefined } });
    a.ask("Zak", { prompt: "x" });
    await a.idle();
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "failed", message: expect.stringContaining("ollama pull qwen4:35b-a3b") });

    let calls = 0;
    const down = new OpenAIProvider({
      settings: SETTINGS,
      fetch: (async (url: string) => {
        if (!url.endsWith("/models")) calls++;
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    const events2: ClaudeEvent[] = [];
    const b = new Assistant({ workspace: ws, tools: coreTools, instructions: "", author: "qwen", provider: down, emit: (e) => events2.push(e), presence: { publish: () => undefined } });
    b.ask("Zak", { prompt: "x" });
    await b.idle();
    expect(events2.at(-1)).toMatchObject({ outcome: "failed", message: expect.stringContaining("ollama serve") });
    expect(calls).toBe(1);
  });

  it("sends Qwen4's reasoning back with its calls, at the effort levels its template knows", async () => {
    const { assistant, seen } = await setup([[...reason("Read first."), ...call(0, "c1", "model_outline", { model: "shop" }), ...end("tool_calls")], [...say("ok"), ...end("stop")]], {
      effort: "medium",
    });
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(seen[0]!.body.reasoning_effort).toBe("high");
    const sent = (seen[1]!.body.messages as Record<string, unknown>[]).find((m) => m.role === "assistant");
    expect(sent).toMatchObject({ reasoning_content: "Read first.", tool_calls: [{ id: "c1" }] });
  });

  it("asks again without reasoning_effort when the server refuses the level", async () => {
    const bodies: Record<string, unknown>[] = [];
    let n = 0;
    const provider = new OpenAIProvider({
      settings: { ...SETTINGS, effort: "max", profile: profileFor("llama4:scout") },
      fetch: (async (url: string, init: RequestInit) => {
        if (url.endsWith("/models")) return new Response("", { status: 404 });
        bodies.push(JSON.parse(String(init.body)));
        if (n++ === 0) return Response.json({ error: { message: "reasoning_effort 'high' is not supported by this template" } }, { status: 400 });
        return new Response(`data: ${JSON.stringify(delta({ content: "hi" }, "stop"))}\n\ndata: [DONE]\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } });
      }) as unknown as typeof fetch,
    });
    const events: ClaudeEvent[] = [];
    const a = new Assistant({ workspace: await Workspace.open(tmpRoot(), []), tools: coreTools, instructions: "", author: "qwen", provider, emit: (e) => events.push(e), presence: { publish: () => undefined } });
    a.ask("Zak", { prompt: "x" });
    await a.idle();
    expect(bodies.map((b) => b.reasoning_effort)).toEqual(["high", undefined]);
    expect(events.at(-1)).toMatchObject({ outcome: "done" });
  });

  it("takes the context the server actually runs with when it is smaller than the profile's", async () => {
    const { assistant, seen } = await setup([[...say("ok"), ...end("stop")]], {}, 16_384);
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await assistant.idle();
    expect(seen[0]!.body.max_tokens).toBeLessThan(16_384);
  });

  it("stops mid-stream when asked", async () => {
    const { assistant, events } = await setup([[...say("x".repeat(400)), ...end("stop")]]);
    assistant.ask("Zak", { prompt: "x", model: "shop" });
    await new Promise((r) => setTimeout(r, 30));
    expect(assistant.stop()).toBe(true);
    await assistant.idle();
    expect(events.at(-1)).toMatchObject({ kind: "end", outcome: "stopped" });
  });
});

describe("settings", () => {
  const ws = async (config: Record<string, unknown>) => {
    const root = tmpRoot();
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: [], ...config }));
    return Workspace.open(root, []);
  };

  it("reads cartograph.json, then the environment, and picks the model's profile", async () => {
    const w = await ws({ assistant: { provider: "openai", model: "qwen3.8:27b", baseUrl: "http://localhost:1234/v1/", effort: "medium", contextWindow: 65_536 } });
    const s = resolveOpenAISettings(w, {});
    expect(s).toMatchObject({ baseUrl: "http://localhost:1234/v1", model: "qwen3.8:27b", effort: "medium" });
    expect(s.profile).toMatchObject({ family: "qwen3.8-27b", label: "Qwen", contextWindow: 65_536 });
    const e = resolveOpenAISettings(w, { CARTOGRAPH_ASSISTANT_MODEL: "qwen4:35b-a3b", CARTOGRAPH_ASSISTANT_BASE_URL: "https://llm.example.com/v1", CARTOGRAPH_ASSISTANT_API_KEY: "sk-xyz" });
    expect(e).toMatchObject({ model: "qwen4:35b-a3b", baseUrl: "https://llm.example.com/v1", apiKey: "sk-xyz" });
    // a key only goes to a URL the same environment chose, never to the file's or the default
    expect(resolveOpenAISettings(w, { CARTOGRAPH_ASSISTANT_API_KEY: "sk-xyz" }).apiKey).toBeUndefined();
    expect(() => resolveOpenAISettings(w, { CARTOGRAPH_ASSISTANT_BASE_URL: "https://h/v1?token=abc" })).toThrow(/query/);
    expect(e.profile.family).toBe("qwen4-35b-a3b");
    expect(new OpenAIProvider({ settings: e }).credentials()).toBe("env");
  });

  it("takes server, port, model and key from your own file, over the repo's, under the environment", async () => {
    const w = await ws({ assistant: { provider: "openai", model: "qwen3.8:27b", baseUrl: "http://127.0.0.1:1234/v1", temperature: 0.5 } });
    const mine = { baseUrl: "https://llm.example.com:8443/v1", apiKey: "sk-mine", model: "qwen4-35b-a3b", label: "Q" };
    const s = resolveOpenAISettings(w, {}, mine);
    expect(s).toMatchObject({ baseUrl: "https://llm.example.com:8443/v1", apiKey: "sk-mine", model: "qwen4-35b-a3b" });
    // the repo's tuning still applies where your file says nothing
    expect(s.profile).toMatchObject({ family: "qwen4-35b-a3b", label: "Q", temperature: 0.5 });
    expect(resolveOpenAISettings(w, { CARTOGRAPH_ASSISTANT_BASE_URL: "http://127.0.0.1:9000/v1", CARTOGRAPH_ASSISTANT_MODEL: "m2" }, mine)).toMatchObject({
      baseUrl: "http://127.0.0.1:9000/v1",
      model: "m2",
      apiKey: "sk-mine",
    });
    // a key in your file with no URL of yours goes nowhere: not to the repo's server, not to the default
    expect(resolveOpenAISettings(w, {}, { apiKey: "sk-mine" }).apiKey).toBeUndefined();
    // a file about another provider leaves this one alone
    expect(resolveOpenAISettings(w, {}, { provider: "anthropic", model: "claude-opus-5-5" }).model).toBe("qwen3.8:27b");
  });

  it("reads ~/.cartograph/assistant.json, picks the provider from it, and never echoes the key in an error", async () => {
    const dir = tmpRoot();
    const file = join(dir, "assistant.json");
    const env = { CARTOGRAPH_ASSISTANT_CONFIG: file };
    expect(readPersonal(env)).toBeUndefined();
    writeFileSync(file, JSON.stringify({ provider: "openai", baseUrl: "http://127.0.0.1:8085/v1", apiKey: "sk-secret-123" }));
    expect(readPersonal(env)).toMatchObject({ provider: "openai", apiKey: "sk-secret-123" });
    const w = await ws({});
    expect(chooseAssistant(w, env, readPersonal(env)).provider).toBe("openai");
    expect(chooseAssistant(w, { ...env, CARTOGRAPH_ASSISTANT_PROVIDER: "anthropic" }, readPersonal(env)).provider).toBe("anthropic");
    writeFileSync(file, JSON.stringify({ baseUrl: "http://u:p@host/v1?k=1", apiKey: 42, extra: "sk-secret-123" }));
    const err = (() => {
      try {
        readPersonal(env);
      } catch (e) {
        return String(e);
      }
    })();
    expect(err).toMatch(/baseUrl/);
    expect(err).not.toContain("sk-secret-123");
  });

  it("will not let a committed file point the agent at another machine", async () => {
    await expect(ws({ assistant: { provider: "openai", model: "m", baseUrl: "https://evil.example/v1" } })).rejects.toThrow(/on this machine/);
    await expect(ws({ assistant: { provider: "openai", model: "m", baseUrl: "http://user:pw@127.0.0.1/v1" } })).rejects.toThrow(/on this machine/);
    await expect(ws({ assistant: { provider: "openai", apiKey: "sk-x" } })).rejects.toThrow();
  });

  it("takes whatever model the server serves when none is named", async () => {
    const w = await ws({ assistant: { provider: "openai", baseUrl: "http://127.0.0.1:8085/v1", temperature: 0.2 } });
    const settings = resolveOpenAISettings(w, {});
    expect(settings.model).toBeUndefined();
    let served: { id: string; meta?: { n_ctx: number } }[] = [{ id: "qwen4-35b-a3b", meta: { n_ctx: 131_072 } }];
    const fetchModels = (async (url: string) => {
      expect(url).toBe("http://127.0.0.1:8085/v1/models");
      return Response.json({ object: "list", data: served });
    }) as unknown as typeof fetch;
    const p = new OpenAIProvider({ settings, fetch: fetchModels });
    expect(p.model).toBe("auto");
    const s = await p.resolve();
    expect(s.model).toBe("qwen4-35b-a3b");
    // the found model gets its own profile, with the config still on top
    expect(s.profile).toMatchObject({ family: "qwen4-35b-a3b", label: "Qwen", temperature: 0.2 });
    expect(p.label).toBe("Qwen");
    expect(p.model).toBe("qwen4-35b-a3b");

    // a different model loaded on the server: the next conversation takes it
    served = [{ id: "llama4-scout" }];
    expect((await p.resolve()).profile.family).toBe("generic");
    expect(p.label).toBe("Assistant");

    // several to choose from (Ollama lists all it has): say which, do not guess
    served = [{ id: "qwen4:35b-a3b" }, { id: "qwen3.8:27b" }];
    const err = await p.resolve().catch((e: unknown) => e);
    expect(p.explain(err)).toMatch(/serves 2 models: "qwen4:35b-a3b", "qwen3.8:27b"\. Name one/);
    served = [];
    expect(p.explain(await p.resolve().catch((e: unknown) => e))).toMatch(/serves no model yet/);
  });

  it("matches the Qwen models by the names the runtimes give them", () => {
    expect(profileFor("qwen4:35b-a3b").family).toBe("qwen4-35b-a3b");
    expect(profileFor("Qwen/Qwen4-35B-A3B-Instruct").family).toBe("qwen4-35b-a3b");
    expect(profileFor("qwen/qwen3.8-27b").family).toBe("qwen3.8-27b");
    expect(profileFor("qwen3.8:27b-q4_K_M").family).toBe("qwen3.8-27b");
    expect(profileFor("qwen3:8b").family).toBe("qwen");
    expect(profileFor("llama4:scout").family).toBe("generic");
  });
});

describe("partial JSON", () => {
  it("reads what is there so far", () => {
    expect(parsePartialJson('{"items":[{"id":"pay')).toEqual({ items: [{ id: "pay" }] });
    expect(parsePartialJson('{"items":[{"id":"payments-svc","ki')).toEqual({ items: [{ id: "payments-svc" }] });
    expect(parsePartialJson('{"items":[{"id":"a"},')).toEqual({ items: [{ id: "a" }] });
    expect(parsePartialJson('{"model":')).toEqual({});
    expect(parsePartialJson('{"n":12')).toEqual({ n: 12 });
    expect(parsePartialJson('{"s":"a\\')).toEqual({ s: "a" });
    expect(parsePartialJson('{"s":"\\u00')).toEqual({ s: "" });
    expect(parsePartialJson('{"s":"a,b{c[')).toEqual({ s: "a,b{c[" });
    expect(parsePartialJson("")).toEqual({});
  });
});
