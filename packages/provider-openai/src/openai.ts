import type { CallResult, Conversation, ConversationSetup, Provider, ToolCall, Turn, TurnSink } from "@cartograph/claude";
import { type ClaudeEffort, type Workspace, isLoopbackUrl } from "@cartograph/core";
import type { ClaudeStatus } from "@cartograph/web";
import { parsePartialJson } from "./partial-json.ts";
import { type ModelProfile, profileFor } from "./profiles.ts";
import { abortError, sseData } from "./sse.ts";

export interface OpenAISettings {
  /** Base URL of the OpenAI-compatible API, ending before /chat/completions. */
  readonly baseUrl: string;
  readonly model: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  readonly profile: ModelProfile;
  /** Sent as a Bearer token when set. Only ever from the environment. */
  readonly apiKey?: string;
}

/** Ollama's address: the runtime most people have. LM Studio is http://127.0.0.1:1234/v1, llama-server http://127.0.0.1:8080/v1. */
export const DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/;
const EFFORTS = new Set<ClaudeEffort>(["low", "medium", "high", "xhigh", "max"]);

/**
 * cartograph.json, then the environment. The file comes from the repo, so it may only name a
 * server on this machine; a remote endpoint and its key come from the environment of the person
 * running Cartograph, never from a file someone else committed.
 */
export const resolveOpenAISettings = (ws: Workspace, env: NodeJS.ProcessEnv = process.env): OpenAISettings => {
  const c = ws.config.assistant ?? { provider: "openai" };
  const model = env.CARTOGRAPH_ASSISTANT_MODEL && MODEL_ID.test(env.CARTOGRAPH_ASSISTANT_MODEL) ? env.CARTOGRAPH_ASSISTANT_MODEL : c.model;
  if (!model) throw new Error('cartograph.json: "assistant": {"provider": "openai"} needs a "model", e.g. "qwen4:35b-a3b" (or set CARTOGRAPH_ASSISTANT_MODEL)');
  const envUrl = env.CARTOGRAPH_ASSISTANT_BASE_URL;
  if (envUrl && !/^https?:\/\/[^\s@?#]+$/.test(envUrl))
    throw new Error("CARTOGRAPH_ASSISTANT_BASE_URL must be an http(s) URL without credentials, query or fragment in it");
  const baseUrl = (envUrl ?? (c.baseUrl && isLoopbackUrl(c.baseUrl) ? c.baseUrl : DEFAULT_BASE_URL)).replace(/\/+$/, "");
  const envEffort = env.CARTOGRAPH_ASSISTANT_EFFORT as ClaudeEffort | undefined;
  const base = profileFor(model);
  const profile: ModelProfile = {
    ...base,
    ...(c.contextWindow ? { contextWindow: c.contextWindow } : {}),
    ...(c.maxTokens ? { maxTokens: c.maxTokens } : {}),
    ...(c.temperature !== undefined ? { temperature: c.temperature } : {}),
    ...(c.label ? { label: c.label } : {}),
  };
  return {
    baseUrl,
    model,
    effort: envEffort && EFFORTS.has(envEffort) ? envEffort : (c.effort ?? "high"),
    maxTurns: c.maxTurns ?? 30,
    profile,
    // the key goes only where the same person sent it: to a URL they set, never to one the repo chose
    ...(env.CARTOGRAPH_ASSISTANT_API_KEY && envUrl ? { apiKey: env.CARTOGRAPH_ASSISTANT_API_KEY } : {}),
  };
};

/** Where the server is, for words on screen: scheme, host and port, nothing that could carry a secret. */
const where = (baseUrl: string): string => {
  try {
    return new URL(baseUrl).origin;
  } catch {
    return "the model server";
  }
};

/** A status code and the server's own words, minus anything that looks like a key. */
export class OpenAIHttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "OpenAIHttpError";
  }
}
/** The server could not be reached at all: asking again will not help until someone starts it. */
export class UnreachableError extends Error {
  override name = "UnreachableError";
}
/** The conversation no longer fits the model: a new chat will. */
export class ContextFullError extends Error {
  override name = "ContextFullError";
}

export interface OpenAIOptions {
  readonly settings: OpenAISettings;
  /** Tests pass a fetch that plays a recorded stream. */
  readonly fetch?: typeof fetch;
}

/**
 * Any OpenAI-compatible chat completions server as the model behind the room: Ollama, LM Studio,
 * llama.cpp's llama-server, vLLM, or a hosted one. Streams tool arguments the OpenAI way, as
 * string fragments per call index, and parses them tolerantly so the page can draw while they
 * arrive.
 */
export class OpenAIProvider implements Provider {
  readonly id = "openai";
  readonly label: string;
  readonly model: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;

  constructor(private readonly opts: OpenAIOptions) {
    const s = opts.settings;
    this.label = s.profile.label;
    this.model = s.model;
    this.effort = s.effort;
    this.maxTurns = s.maxTurns;
  }

  credentials(): ClaudeStatus["credentials"] {
    if (this.opts.settings.apiKey) return "env";
    return isLoopbackUrl(this.opts.settings.baseUrl) ? "local" : "none";
  }

  conversation(setup: ConversationSetup): Conversation {
    return new OpenAIConversation(this.opts, setup, () => (this.served ??= servedContext(this.opts)));
  }

  /** The context the server actually runs with, when it says (llama.cpp does), asked once. */
  private served: Promise<number | undefined> | undefined;

  explain(e: unknown): string {
    const { model } = this.opts.settings;
    const baseUrl = where(this.opts.settings.baseUrl);
    if (e instanceof UnreachableError) {
      const hint = baseUrl.includes(":11434") ? " Start Ollama (`ollama serve`)." : baseUrl.includes(":1234") ? " Start LM Studio's server (`lms server start`)." : "";
      return `Could not reach ${baseUrl}.${hint}`;
    }
    if (e instanceof ContextFullError) return e.message;
    if (e instanceof OpenAIHttpError) {
      if (e.status === 404)
        return `${baseUrl} has no model "${model}". ${baseUrl.includes(":11434") ? `Pull it first: \`ollama pull ${model}\`.` : "Load it in the server first."} (${e.message})`;
      if (e.status === 401 || e.status === 403) return `${baseUrl} refused the request (${e.status}). Set CARTOGRAPH_ASSISTANT_API_KEY if it needs a key, then restart Cartograph.`;
      if (e.status === 429) return `${baseUrl} is rate limiting (429). Try again in a minute.`;
      if (/tools?\b.*not supported|does not support tools/i.test(e.message)) return `"${model}" cannot call tools on this server, and the room needs tools. Pick a model with tool calling.`;
      return `${baseUrl} answered ${e.status}: ${e.message}`;
    }
    return e instanceof Error ? e.message : String(e);
  }

  retryable(e: unknown): boolean {
    // a stream that broke off mid-turn: the turn never completed, so it can be asked again
    return !(e instanceof OpenAIHttpError) && !(e instanceof UnreachableError) && !(e instanceof ContextFullError) && !this.aborted(e);
  }

  aborted(e: unknown): boolean {
    return e instanceof Error && e.name === "AbortError";
  }
}

/**
 * llama-server lists each model's running context as meta.n_ctx on /models. A profile may say
 * 256K while the server was started with 128K: the smaller one is the truth. Best effort, two seconds.
 */
const servedContext = async (opts: OpenAIOptions): Promise<number | undefined> => {
  try {
    const res = await (opts.fetch ?? fetch)(`${opts.settings.baseUrl}/models`, {
      headers: opts.settings.apiKey ? { authorization: `Bearer ${opts.settings.apiKey}` } : {},
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { data?: { id?: string; meta?: { n_ctx?: number } }[] };
    const n = j.data?.find((m) => m.id === opts.settings.model)?.meta?.n_ctx;
    return typeof n === "number" && n >= 2048 ? n : undefined;
  } catch {
    return undefined;
  }
};

type Message =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; reasoning_content?: string; tool_calls?: WireCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

interface WireCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

interface Chunk {
  choices?: {
    delta?: {
      content?: string | null;
      /** llama.cpp, vLLM, LM Studio. */
      reasoning_content?: string | null;
      /** Ollama. */
      reasoning?: string | null;
      tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string | Record<string, unknown> } }[];
    };
    finish_reason?: string | null;
  }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } } | null;
  error?: { message?: string } | string;
}

/** Roughly four characters a token, for English and JSON alike: good enough to spot a prompt cut in half. */
const estimateTokens = (chars: number) => Math.ceil(chars / 4);

class OpenAIConversation implements Conversation {
  private readonly messages: Message[];
  private readonly tools: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
  private readonly toolChars: number;
  private pending: Message | undefined;
  /** The server refused reasoning_effort once: stop sending it. */
  private noEffort = false;

  constructor(
    private readonly opts: OpenAIOptions,
    setup: ConversationSetup,
    private readonly served: () => Promise<number | undefined>,
  ) {
    const note = opts.settings.profile.note;
    this.messages = [{ role: "system", content: note ? `${setup.system}\n${note}` : setup.system }];
    this.tools = setup.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    this.toolChars = JSON.stringify(this.tools).length;
  }

  user(text: string): void {
    this.messages.push({ role: "user", content: text });
  }

  async turn(sink: TurnSink, signal: AbortSignal): Promise<Turn> {
    const s = this.opts.settings;
    const p = s.profile;
    const served = await this.served();
    const window = served ? Math.min(served, p.contextWindow) : p.contextWindow;
    const promptTokens = estimateTokens(this.toolChars + JSON.stringify(this.messages).length);
    if (promptTokens + 1024 > window)
      throw new ContextFullError(
        `The conversation no longer fits ${s.model}'s ${Math.round(window / 1024)}K-token window (about ${Math.round(promptTokens / 1024)}K now). Start a new chat.`,
      );
    const body = () => ({
      model: s.model,
      messages: this.messages,
      tools: this.tools,
      tool_choice: "auto",
      stream: true,
      stream_options: { include_usage: true },
      max_tokens: Math.min(p.maxTokens, window - promptTokens),
      temperature: p.temperature,
      ...(p.topP !== undefined ? { top_p: p.topP } : {}),
      ...(p.topK !== undefined ? { top_k: p.topK } : {}),
      // thinking models read this, at the levels their template knows; the others ignore it
      ...(this.noEffort ? {} : { reasoning_effort: p.efforts[s.effort] }),
    });

    const post = async (): Promise<Response> => {
      try {
        return await (this.opts.fetch ?? fetch)(`${s.baseUrl}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "text/event-stream", ...(s.apiKey ? { authorization: `Bearer ${s.apiKey}` } : {}) },
          body: JSON.stringify(body()),
          signal,
        });
      } catch (e) {
        if (signal.aborted) throw abortError();
        throw new UnreachableError(e instanceof Error ? e.message : String(e));
      }
    };
    let res = await post();
    if (res.status === 400 && !this.noEffort) {
      const why = await errorText(res);
      if (!/reasoning[_ ]effort/i.test(why)) throw new OpenAIHttpError(400, redact(why));
      // a server or template that knows no reasoning levels, or not this one: ask without
      this.noEffort = true;
      res = await post();
    }
    if (!res.ok || !res.body) throw new OpenAIHttpError(res.status, redact(await errorText(res)));

    const calls = new Map<number, { id: string; name: string; args: string; closed: boolean }>();
    const think = new ThinkSplitter(sink);
    let text = "";
    let reasoningText = "";
    let finish: string | null | undefined;
    let usage: Chunk["usage"];
    let seen = false;
    let lastIndex: number | undefined;

    const closeCall = (index: number) => {
      const c = calls.get(index);
      if (!c || c.closed) return;
      c.closed = true;
      sink.callInput(index, () => parsePartialJson(c.args), true);
    };

    for await (const data of sseData(res.body, signal)) {
      let chunk: Chunk;
      try {
        chunk = JSON.parse(data) as Chunk;
      } catch {
        continue; // a keep-alive or a line we do not know
      }
      if (chunk.error) throw new OpenAIHttpError(500, redact(typeof chunk.error === "string" ? chunk.error : (chunk.error.message ?? "stream error")));
      if (!seen) {
        seen = true;
        sink.seen();
      }
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const d = choice.delta ?? {};
      const reasoning = d.reasoning_content ?? d.reasoning;
      if (reasoning) {
        reasoningText += reasoning;
        sink.thinking(reasoning);
      }
      if (d.content) text += think.push(d.content);
      for (const tc of d.tool_calls ?? []) {
        const index = tc.index ?? 0;
        let c = calls.get(index);
        if (!c) {
          // calls arrive one after another: a new one means the one before is whole
          if (lastIndex !== undefined && lastIndex !== index) closeCall(lastIndex);
          c = { id: tc.id || `call_${index}_${Math.random().toString(36).slice(2, 10)}`, name: tc.function?.name ?? "", args: "", closed: false };
          calls.set(index, c);
          lastIndex = index;
          if (c.name) sink.callStart(index, c.id, c.name);
        } else if (!c.name && tc.function?.name) {
          c.name = tc.function.name;
          sink.callStart(index, c.id, c.name);
        }
        const a = tc.function?.arguments;
        // some servers send the whole object rather than a string: take it as written
        if (a !== undefined && a !== null) c.args += typeof a === "string" ? a : JSON.stringify(a);
        const call = c;
        if (call.name && !call.closed) sink.callInput(index, () => parsePartialJson(call.args), false);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
    text += think.flush();
    for (const index of calls.keys()) closeCall(index);

    const input = usage?.prompt_tokens ?? 0;
    const cached = usage?.prompt_tokens_details?.cached_tokens ?? 0;
    const turnUsage = { input: Math.max(0, input - cached), output: usage?.completion_tokens ?? 0, cacheRead: cached, cacheWrite: 0 };
    // Ollama silently keeps only the end of a prompt that does not fit its context: say so, it explains odd answers
    const warning =
      input > 0 && input < promptTokens * 0.5
        ? `The server read only ${input} of about ${promptTokens} prompt tokens, so it likely cut the prompt short. Raise its context window${s.baseUrl.includes(":11434") ? " (for Ollama: set OLLAMA_CONTEXT_LENGTH=65536 and restart it)" : ""}.`
        : undefined;
    const extra = warning ? { warning } : {};

    const made: ToolCall[] = [...calls.values()]
      .filter((c) => c.name)
      .map((c) => ({ id: c.id, name: c.name, input: strictParse(c.args) }));
    if (finish === "content_filter") return { stop: "refusal", calls: [], usage: turnUsage, ...extra };
    if (finish === "length" && made.length) return { stop: "max_tokens", calls: [], usage: turnUsage, ...extra };

    const assistant: Message = {
      role: "assistant",
      content: text || null,
      ...(p.keepReasoning && reasoningText ? { reasoning_content: reasoningText } : {}),
      ...(made.length ? { tool_calls: [...calls.values()].filter((c) => c.name).map((c) => ({ id: c.id, type: "function" as const, function: { name: c.name, arguments: c.args || "{}" } })) } : {}),
    };
    // servers disagree on finish_reason with tool calls ("tool_calls", "stop"): the calls decide
    if (!made.length) {
      this.messages.push(assistant);
      return { stop: "end", calls: [], usage: turnUsage, ...extra };
    }
    this.pending = assistant;
    return { stop: "tools", calls: made, usage: turnUsage, ...extra };
  }

  results(results: readonly CallResult[]): void {
    if (!this.pending) return;
    this.messages.push(this.pending, ...results.map((r): Message => ({ role: "tool", tool_call_id: r.id, content: r.ok ? r.text : `Error: ${r.text}` })));
    this.pending = undefined;
  }
}

/** Complete arguments, strictly. What does not parse goes to the schema check as the raw text, which fails and says so to the model. */
const strictParse = (args: string): unknown => {
  if (!args.trim()) return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
};

/**
 * Some servers leave Qwen's thinking in the content, between <think> and </think>. Route it to
 * thinking, and hold back a tail that might be the start of a tag split across two chunks.
 */
class ThinkSplitter {
  private inThink = false;
  private carry = "";
  constructor(private readonly sink: TurnSink) {}

  /** Returns the visible text of this piece, already sent to the sink. */
  push(piece: string): string {
    let s = this.carry + piece;
    this.carry = "";
    let visible = "";
    for (;;) {
      const tag = this.inThink ? "</think>" : "<think>";
      const at = s.indexOf(tag);
      if (at >= 0) {
        visible += this.emit(s.slice(0, at));
        s = s.slice(at + tag.length);
        this.inThink = !this.inThink;
        continue;
      }
      const keep = partialTagTail(s, tag);
      visible += this.emit(s.slice(0, s.length - keep));
      this.carry = s.slice(s.length - keep);
      return visible;
    }
  }

  flush(): string {
    const rest = this.carry;
    this.carry = "";
    return this.emit(rest);
  }

  private emit(s: string): string {
    if (!s) return "";
    if (this.inThink) {
      this.sink.thinking(s);
      return "";
    }
    this.sink.text(s);
    return s;
  }
}

/** How many characters at the end of `s` could be the start of `tag`. */
const partialTagTail = (s: string, tag: string): number => {
  for (let n = Math.min(tag.length - 1, s.length); n > 0; n--) if (tag.startsWith(s.slice(-n))) return n;
  return 0;
};

const errorText = async (res: Response): Promise<string> => {
  const raw = await res.text().catch(() => "");
  try {
    const j = JSON.parse(raw) as { error?: { message?: string } | string; message?: string };
    const m = typeof j.error === "string" ? j.error : (j.error?.message ?? j.message);
    if (m) return m;
  } catch {
    // not JSON
  }
  return raw.slice(0, 300) || res.statusText || "no details";
};

/** A server echoing a bearer token or key in an error must not put it on everyone's screen. */
const redact = (s: string): string => s.replace(/(bearer\s+|sk-|key[=:]\s*)[A-Za-z0-9._-]{8,}/gi, "$1…");
