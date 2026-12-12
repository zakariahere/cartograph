import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import type { ClaudeEffort, Workspace } from "@cartograph/core";
import type { ClaudeStatus } from "@cartograph/web";
import type { PersonalAssistant } from "./personal.ts";
import type { CallResult, Conversation, ConversationSetup, Provider, Turn, TurnSink } from "./provider.ts";

type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;

export interface Settings {
  readonly model: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  readonly maxTokens: number;
}

/** The latest Opus, thinking hard: modelling is the kind of work that repays it. */
export const DEFAULTS: Settings = { model: "claude-opus-5-5", effort: "high", maxTurns: 30, maxTokens: 64_000 };

export const EFFORTS = new Set<ClaudeEffort>(["low", "medium", "high", "xhigh", "max"]);
const MODEL_ID = /^claude-[a-z0-9.-]{1,60}$/;

/** Defaults, then cartograph.json, then your own file, then the environment: the person at the machine has the last word. */
export const resolveSettings = (ws: Workspace, env: NodeJS.ProcessEnv = process.env, personal?: PersonalAssistant): Settings => {
  const c = ws.config.claude ?? {};
  const a = ws.config.assistant?.provider === "anthropic" ? ws.config.assistant : undefined;
  const mine = personal && (!personal.provider || personal.provider === "anthropic") ? personal : undefined;
  const envModel = env.CARTOGRAPH_CLAUDE_MODEL;
  const envEffort = env.CARTOGRAPH_CLAUDE_EFFORT as ClaudeEffort | undefined;
  return {
    ...DEFAULTS,
    ...(c.model ? { model: c.model } : {}),
    ...(c.effort ? { effort: c.effort } : {}),
    ...(c.maxTurns ? { maxTurns: c.maxTurns } : {}),
    ...(a?.model && MODEL_ID.test(a.model) ? { model: a.model } : {}),
    ...(a?.effort ? { effort: a.effort } : {}),
    ...(a?.maxTurns ? { maxTurns: a.maxTurns } : {}),
    ...(mine?.model && MODEL_ID.test(mine.model) ? { model: mine.model } : {}),
    ...(mine?.effort ? { effort: mine.effort } : {}),
    ...(mine?.maxTurns ? { maxTurns: mine.maxTurns } : {}),
    ...(envModel && MODEL_ID.test(envModel) ? { model: envModel } : {}),
    ...(envEffort && EFFORTS.has(envEffort) ? { effort: envEffort } : {}),
  };
};

/**
 * Where the SDK will find credentials, without making a request. The zero-argument client reads
 * ANTHROPIC_API_KEY or ANTHROPIC_AUTH_TOKEN first, then the profile `ant auth login` leaves behind.
 * The key itself never leaves this process: not to the page, not to the log, not to the repo.
 */
export const credentialSource = (env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): ClaudeStatus["credentials"] => {
  if (env.ANTHROPIC_API_KEY || env.ANTHROPIC_AUTH_TOKEN) return "env";
  const dir = configDir(env, platform);
  if (env.ANTHROPIC_PROFILE || (dir && existsSync(join(dir, "credentials")))) return "profile";
  return "none";
};

/** Where `ant auth login` keeps profiles: the same lookup the SDK does, so the hint matches what it will find. */
export const configDir = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | undefined => {
  if (env.ANTHROPIC_CONFIG_DIR) return env.ANTHROPIC_CONFIG_DIR;
  if (platform === "win32") {
    if (env.APPDATA) return join(env.APPDATA, "Anthropic");
    return env.USERPROFILE ? join(env.USERPROFILE, "AppData", "Roaming", "Anthropic") : undefined;
  }
  if (env.XDG_CONFIG_HOME) return join(env.XDG_CONFIG_HOME, "anthropic");
  return join(env.HOME ?? homedir(), ".config", "anthropic");
};

export interface AnthropicOptions {
  readonly settings: Settings;
  readonly env?: NodeJS.ProcessEnv;
  /** The API client. Tests pass one with a recorded stream. */
  readonly client?: () => Anthropic;
}

/**
 * Claude on the Messages API: adaptive thinking, effort, eager input streaming, prompt caching
 * and server-side fallbacks. The default provider.
 */
export class AnthropicProvider implements Provider {
  readonly id = "anthropic";
  readonly label = "Claude";
  readonly model: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opts: AnthropicOptions) {
    this.model = opts.settings.model;
    this.effort = opts.settings.effort;
    this.maxTurns = opts.settings.maxTurns;
    this.env = opts.env ?? process.env;
  }

  credentials(): ClaudeStatus["credentials"] {
    return credentialSource(this.env);
  }

  conversation(setup: ConversationSetup): Conversation {
    return new AnthropicConversation(this.opts, setup);
  }

  explain(e: unknown): string {
    return explain(e, this.model);
  }

  retryable(e: unknown): boolean {
    // a tool input Claude wrote that does not parse, or a dropped connection
    return !(e instanceof Anthropic.APIError) && !(e instanceof Anthropic.CredentialsError);
  }

  aborted(e: unknown): boolean {
    return e instanceof Anthropic.APIUserAbortError;
  }
}

class AnthropicConversation implements Conversation {
  /** Sent back exactly as received, thinking blocks included: preserved thinking needs it, and the cache likes it. */
  private readonly messages: MessageParam[] = [];
  private readonly tools: Anthropic.Beta.BetaTool[];
  private readonly system: Anthropic.Beta.BetaTextBlockParam[];
  /** The assistant message whose calls are being run: it joins the history with their results. */
  private pending: ContentBlock[] | undefined;

  constructor(
    private readonly opts: AnthropicOptions,
    setup: ConversationSetup,
  ) {
    this.tools = setup.tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters as Anthropic.Beta.BetaTool.InputSchema,
      eager_input_streaming: true,
    }));
    // tools come first in the cached prefix, so this one breakpoint covers them as well
    this.system = [{ type: "text", text: setup.system, cache_control: { type: "ephemeral" } }];
  }

  user(text: string): void {
    this.messages.push({ role: "user", content: text });
  }

  async turn(sink: TurnSink, signal: AbortSignal): Promise<Turn> {
    const s = this.opts.settings;
    const client = this.opts.client?.() ?? new Anthropic();
    const stream = client.beta.messages.stream(
      {
        model: s.model,
        max_tokens: s.maxTokens,
        system: this.system,
        tools: this.tools,
        messages: this.messages,
        thinking: { type: "adaptive", display: "summarized" },
        output_config: { effort: s.effort },
        // the conversation so far is cached too, so each step pays only for what is new
        cache_control: { type: "ephemeral" },
        // a declined request is re-run on the model Anthropic recommends for its category
        betas: ["server-side-fallback-2026-07-01"],
        fallbacks: "default",
      },
      { signal },
    );

    for await (const ev of stream) {
      if (signal.aborted) break;
      switch (ev.type) {
        case "message_start":
          sink.seen();
          break;
        case "content_block_start":
          if (ev.content_block.type === "tool_use") sink.callStart(ev.index, ev.content_block.id, ev.content_block.name);
          else if (ev.content_block.type === "text") sink.text("");
          break;
        case "content_block_delta":
          if (ev.delta.type === "text_delta") sink.text(ev.delta.text);
          else if (ev.delta.type === "thinking_delta") sink.thinking(ev.delta.thinking);
          else if (ev.delta.type === "input_json_delta") {
            const index = ev.index;
            sink.callInput(index, () => (stream.currentMessage?.content[index] as ToolUse | undefined)?.input ?? {}, false);
          }
          break;
        case "content_block_stop": {
          const index = ev.index;
          const block = stream.currentMessage?.content[index];
          if (block?.type === "tool_use") sink.callInput(index, () => (stream.currentMessage?.content[index] as ToolUse | undefined)?.input ?? {}, true);
          break;
        }
      }
    }
    const message = await stream.finalMessage();

    const usage = {
      input: message.usage.input_tokens,
      output: message.usage.output_tokens,
      cacheRead: message.usage.cache_read_input_tokens ?? 0,
      cacheWrite: message.usage.cache_creation_input_tokens ?? 0,
    };
    const calls = message.content.filter((b): b is ToolUse => b.type === "tool_use").map((b) => ({ id: b.id, name: b.name, input: b.input }));
    const content = message.content as ContentBlock[];
    // a refusal can cut a call off half-written: never run that turn's tools
    if (message.stop_reason === "refusal") return { stop: "refusal", calls: [], usage };
    if (message.stop_reason === "max_tokens" && calls.length) return { stop: "max_tokens", calls: [], usage };
    if (message.stop_reason === "pause_turn") {
      this.messages.push({ role: "assistant", content });
      return { stop: "pause", calls: [], usage };
    }
    if (calls.length === 0) {
      this.messages.push({ role: "assistant", content });
      return { stop: "end", calls: [], usage };
    }
    this.pending = content;
    return { stop: "tools", calls, usage };
  }

  results(results: readonly CallResult[]): void {
    if (!this.pending) return;
    this.messages.push(
      { role: "assistant", content: this.pending },
      { role: "user", content: results.map((r) => ({ type: "tool_result" as const, tool_use_id: r.id, content: r.text, ...(r.ok ? {} : { is_error: true }) })) },
    );
    this.pending = undefined;
  }
}

/** A failure in words for the panel. Never echoes a key or a header. */
export const explain = (e: unknown, model: string): string => {
  if (e instanceof Anthropic.CredentialsError)
    return "No Claude API credentials found. Set ANTHROPIC_API_KEY (or run `ant auth login`), then restart Cartograph.";
  if (e instanceof Anthropic.AuthenticationError) return "The Claude API refused the credentials (401). Check ANTHROPIC_API_KEY, then restart Cartograph.";
  if (e instanceof Anthropic.PermissionDeniedError) return `These credentials may not use ${model} (403).`;
  if (e instanceof Anthropic.NotFoundError) return `The Claude API does not know ${model} for these credentials (404). Set another model in cartograph.json.`;
  if (e instanceof Anthropic.RateLimitError) return "Rate limited by the Claude API (429). Try again in a minute.";
  if (e instanceof Anthropic.InternalServerError) return `The Claude API had a problem (${e.status}). Try again.`;
  if (e instanceof Anthropic.BadRequestError) return `The Claude API rejected the request: ${e.message}`;
  if (e instanceof Anthropic.APIConnectionError) return "Could not reach the Claude API. Check the network.";
  if (e instanceof Anthropic.APIError) return `Claude API error ${e.status ?? ""}: ${e.message}`.trim();
  return e instanceof Error ? e.message : String(e);
};
