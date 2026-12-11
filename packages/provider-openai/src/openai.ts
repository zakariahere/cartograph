import { type CallResult, type Conversation, type ConversationSetup, type PersonalAssistant, type Provider, type ToolCall, type Turn, type TurnSink, chooseAssistant } from "@cartograph/claude";
import { type ClaudeEffort, type Workspace, isLoopbackUrl } from "@cartograph/core";
import type { ClaudeStatus } from "@cartograph/web";
import { parsePartialJson } from "./partial-json.ts";
import { type ModelProfile, profileFor } from "./profiles.ts";
import { abortError, sseData } from "./sse.ts";

export interface OpenAISettings {
  /** Base URL of the OpenAI-compatible API, ending before /chat/completions. */
  readonly baseUrl: string;
  /** Unset: whatever the server serves, asked from its /models. */
  readonly model?: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  readonly profile: ModelProfile;
  /** Sent as a Bearer token when set. Only ever from the environment. */
  readonly apiKey?: string;
  /** What cartograph.json says over the profile, kept so a model found later gets them too. */
  readonly overrides?: ProfileOverrides;
}

export interface ProfileOverrides {
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly label?: string;
}

/** The model's profile, with what the config says on top. */
export const profileWith = (model: string | undefined, o: ProfileOverrides = {}): ModelProfile => ({
  ...profileFor(model ?? ""),
  ...(o.contextWindow ? { contextWindow: o.contextWindow } : {}),
  ...(o.maxTokens ? { maxTokens: o.maxTokens } : {}),
  ...(o.temperature !== undefined ? { temperature: o.temperature } : {}),
  ...(o.label ? { label: o.label } : {}),
});

/** Ollama's address: the runtime most people have. LM Studio is http://127.0.0.1:1234/v1, llama-server http://127.0.0.1:8080/v1. */
export const DEFAULT_BASE_URL = "http://127.0.0.1:11434/v1";
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/;
const SAFE_URL = /^https?:\/\/[^\s@?#]+$/;
const EFFORTS = new Set<ClaudeEffort>(["low", "medium", "high", "xhigh", "max"]);

/**
 * Defaults, cartograph.json, your own file (~/.cartograph/assistant.json), then the environment.
 * cartograph.json is committed, so it may only name a server on this machine and never a key.
 * A server elsewhere, any port, and its key come from your file or your environment.
 */
export const resolveOpenAISettings = (ws: Workspace, env: NodeJS.ProcessEnv = process.env, personal?: PersonalAssistant): OpenAISettings => {
  const { repo: c, personal: mine } = chooseAssistant(ws, env, personal, "openai");
  const envModel = env.CARTOGRAPH_ASSISTANT_MODEL && MODEL_ID.test(env.CARTOGRAPH_ASSISTANT_MODEL) ? env.CARTOGRAPH_ASSISTANT_MODEL : undefined;
  const model = envModel ?? mine.model ?? c.model;
  const envUrl = env.CARTOGRAPH_ASSISTANT_BASE_URL;
  if (envUrl && !SAFE_URL.test(envUrl)) throw new Error("CARTOGRAPH_ASSISTANT_BASE_URL must be an http(s) URL without credentials, query or fragment in it");
  // a URL you chose, from your file or your environment, may go anywhere and may carry your key
  const yourUrl = envUrl || mine.baseUrl;
  const baseUrl = (yourUrl ?? (c.baseUrl && isLoopbackUrl(c.baseUrl) ? c.baseUrl : DEFAULT_BASE_URL)).replace(/\/+$/, "");
  const apiKey = env.CARTOGRAPH_ASSISTANT_API_KEY || mine.apiKey;
  const envEffort = env.CARTOGRAPH_ASSISTANT_EFFORT as ClaudeEffort | undefined;
  const pick = <K extends keyof ProfileOverrides>(k: K): ProfileOverrides[K] => mine[k] ?? c[k];
  const overrides: ProfileOverrides = {
    ...(pick("contextWindow") ? { contextWindow: pick("contextWindow") } : {}),
    ...(pick("maxTokens") ? { maxTokens: pick("maxTokens") } : {}),
    ...(pick("temperature") !== undefined ? { temperature: pick("temperature") } : {}),
    ...(pick("label") ? { label: pick("label") } : {}),
  };
  return {
    baseUrl,
    ...(model ? { model } : {}),
    overrides,
    profile: profileWith(model, overrides),
    effort: envEffort && EFFORTS.has(envEffort) ? envEffort : (mine.effort ?? c.effort ?? "high"),
    maxTurns: mine.maxTurns ?? c.maxTurns ?? 30,
    // the key goes only where you sent it: to a URL you set, never to one the repo chose
    ...(apiKey && yourUrl ? { apiKey } : {}),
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
/** No model named, and the server does not make the choice obvious. */
export class NoModelError extends Error {
  override name = "NoModelError";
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
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  /** No model named: each new conversation takes what the server serves, so loading another model there is enough. */
  readonly auto: boolean;
  private s: OpenAISettings;
  /** The context each model actually runs with, when the server says (llama.cpp does), asked once per model. */
  private readonly served = new Map<string, Promise<number | undefined>>();

  constructor(private readonly opts: OpenAIOptions) {
    this.s = opts.settings;
    this.auto = !opts.settings.model;
    this.effort = opts.settings.effort;
    this.maxTurns = opts.settings.maxTurns;
  }

  get label(): string {
    return this.s.profile.label;
  }

  get model(): string {
    return this.s.model ?? "auto";
  }

  /** The settings to talk with: in auto mode, after asking the server which model it serves. */
  async resolve(): Promise<OpenAISettings & { model: string }> {
    if (!this.auto) return this.s as OpenAISettings & { model: string };
    const model = await discoverModel(this.opts);
    if (model !== this.s.model) this.s = { ...this.s, model, profile: profileWith(model, this.s.overrides) };
    return this.s as OpenAISettings & { model: string };
  }

  credentials(): ClaudeStatus["credentials"] {
    if (this.s.apiKey) return "env";
    return isLoopbackUrl(this.s.baseUrl) ? "local" : "none";
  }

  conversation(setup: ConversationSetup): Conversation {
    return new OpenAIConversation(this, setup);
  }

  /** @internal */
  fetcher(): typeof fetch {
    return this.opts.fetch ?? fetch;
  }

  /** @internal */
  servedContext(s: OpenAISettings & { model: string }): Promise<number | undefined> {
    let p = this.served.get(s.model);
    if (!p) this.served.set(s.model, (p = servedContext(this.opts, s.model)));
    return p;
  }

  explain(e: unknown): string {
    const { model } = this;
    const baseUrl = where(this.s.baseUrl);
    if (e instanceof NoModelError) return e.message;
    if (e instanceof UnreachableError) {
      const hint = baseUrl.includes(":11434") ? " Start Ollama (`ollama serve`)." : baseUrl.includes(":1234") ? " Start LM Studio's server (`lms server start`)." : "";
      return `Could not reach ${baseUrl}.${hint}`;
    }
    if (e instanceof ContextFullError) return e.message;
    if (e instanceof OpenAIHttpError) {
      if (e.status === 404)
        return `${baseUrl} has no model "${model}". ${baseUrl.includes(":11434") ? `Pull it first: \`ollama pull ${model}\`.` : "Load it in the server first."} (${e.message})`;
      if (e.status === 401 || e.status === 403) return `${baseUrl} refused the request (${e.status}). Put its key in ~/.cartograph/assistant.json ("apiKey", with "baseUrl") or CARTOGRAPH_ASSISTANT_API_KEY, then restart Cartograph.`;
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
const servedContext = async (opts: OpenAIOptions, model: string): Promise<number | undefined> => {
  try {
    const n = (await listModels(opts)).find((m) => m.id === model)?.meta?.n_ctx;
    return typeof n === "number" && n >= 2048 ? n : undefined;
  } catch {
    return undefined;
  }
};

/** GET /models: what the server serves. Throws when it cannot be asked. */
const listModels = async (opts: OpenAIOptions): Promise<{ id: string; meta?: { n_ctx?: number } }[]> => {
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(`${opts.settings.baseUrl}/models`, {
      headers: opts.settings.apiKey ? { authorization: `Bearer ${opts.settings.apiKey}` } : {},
      signal: AbortSignal.timeout(3000),
    });
  } catch (e) {
    throw new UnreachableError(e instanceof Error ? e.message : String(e));
  }
  if (!res.ok) throw new OpenAIHttpError(res.status, redact(await errorText(res)));
  const j = (await res.json()) as { data?: { id?: unknown; meta?: { n_ctx?: number } }[] };
  return (j.data ?? []).filter((m): m is { id: string; meta?: { n_ctx?: number } } => typeof m.id === "string" && MODEL_ID.test(m.id));
};

/**
 * The one model the server serves. llama-server and LM Studio with one model loaded answer with
 * exactly one; Ollama lists everything pulled, so there a choice has to be named.
 */
const discoverModel = async (opts: OpenAIOptions): Promise<string> => {
  const models = await listModels(opts);
  if (models.length === 1) return models[0]!.id;
  const where_ = where(opts.settings.baseUrl);
  if (models.length === 0) throw new NoModelError(`${where_} serves no model yet. Load one there, or name one in cartograph.json ("assistant": {"model": …}).`);
  const shown = models.slice(0, 8).map((m) => `"${m.id}"`).join(", ");
  throw new NoModelError(
    `${where_} serves ${models.length} models: ${shown}${models.length > 8 ? ", …" : ""}. Name one in cartograph.json ("assistant": {"model": …}) or CARTOGRAPH_ASSISTANT_MODEL.`,
  );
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
  private readonly messages: Message[] = [];
  private readonly tools: { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }[];
  private readonly toolChars: number;
  private pending: Message | undefined;
  /** The server refused reasoning_effort once: stop sending it. */
  private noEffort = false;
  /** Fixed at the first turn: one conversation, one model, even when the server loads another. */
  private settings: (OpenAISettings & { model: string }) | undefined;
  private readonly system: string;

  constructor(
    private readonly provider: OpenAIProvider,
    setup: ConversationSetup,
  ) {
    this.system = setup.system;
    this.tools = setup.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
    this.toolChars = JSON.stringify(this.tools).length;
  }

  user(text: string): void {
    this.messages.push({ role: "user", content: text });
  }

  async turn(sink: TurnSink, signal: AbortSignal): Promise<Turn> {
    if (!this.settings) {
      this.settings = await this.provider.resolve();
      // the profile's note joins the system prompt once the model, and so the profile, is known
      const note = this.settings.profile.note;
      this.messages.unshift({ role: "system", content: note ? `${this.system}\n${note}` : this.system });
    }
    const s = this.settings;
    const p = s.profile;
    const served = await this.provider.servedContext(s);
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
        return await this.provider.fetcher()(`${s.baseUrl}/chat/completions`, {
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
