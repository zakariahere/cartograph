import type { ClaudeEffort } from "@cartograph/core";
import type { ClaudeStatus, ClaudeUsage } from "@cartograph/web";

/**
 * The model behind the room, as a plugin. The Assistant owns everything that is the same whatever
 * answers: the turn loop, the tools and their schema checks, presence, Stop, the event log. A
 * provider owns only what differs between APIs: the wire format, how a turn streams back, how
 * the conversation is kept, and how a failure reads.
 *
 * Claude (Anthropic Messages API) is the default; an OpenAI-compatible endpoint (Ollama, LM
 * Studio, llama.cpp, vLLM) is the other. Both are picked at the composition root, like add-ons.
 */
export interface Provider {
  /** "anthropic", "openai". */
  readonly id: string;
  /** Who the room sees: "Claude", "Qwen". The name on the cursor and in the dock. */
  readonly label: string;
  /** The model id sent to the API. */
  readonly model: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  /** Where the credentials come from, or whether the local server answers. Must not make a paid request. */
  credentials(): ClaudeStatus["credentials"];
  /** A fresh conversation, with the tools it may call and the system prompt it keeps. */
  conversation(setup: ConversationSetup): Conversation;
  /** A failure in words for the dock. Never echoes a key or a header. */
  explain(e: unknown): string;
  /** A turn that failed this way never completed and may simply be asked again (a dropped stream, unparseable JSON). */
  retryable(e: unknown): boolean;
  /** True when this error means the person pressed Stop. */
  aborted(e: unknown): boolean;
}

export interface ToolDecl {
  readonly name: string;
  readonly description: string;
  /** JSON Schema of the input, with `type: "object"`. */
  readonly parameters: Record<string, unknown>;
}

export interface ConversationSetup {
  readonly tools: readonly ToolDecl[];
  /** Stable for the life of the conversation: keep it first so prompt caches stay warm. */
  readonly system: string;
}

/**
 * One conversation, append-only. Ask for a turn, run its calls, hand back the results, repeat.
 * A turn that throws leaves the history as it was before it.
 */
export interface Conversation {
  user(text: string): void;
  turn(sink: TurnSink, signal: AbortSignal): Promise<Turn>;
  /** Answers to the calls of the last turn, in the order they were made. */
  results(results: readonly CallResult[]): void;
}

/** What streams back while a turn is written. */
export interface TurnSink {
  /** The first bytes of the response: the model has the prompt. */
  seen(): void;
  text(delta: string): void;
  thinking(delta: string): void;
  /** A tool call began: its name is known. */
  callStart(index: number, id: string, name: string): void;
  /**
   * More of a call's input arrived. `input` parses what is there so far, tolerantly; it is a
   * function so the Assistant parses only as often as it relays (about 14 times a second).
   */
  callInput(index: number, input: () => unknown, done: boolean): void;
}

export type TurnStop = "end" | "tools" | "refusal" | "max_tokens" | "pause";

export interface Turn {
  readonly stop: TurnStop;
  readonly calls: readonly ToolCall[];
  readonly usage: ClaudeUsage;
  /** Something the person should know about this turn, e.g. the server cut the prompt short. */
  readonly warning?: string;
}

export interface ToolCall {
  readonly id: string;
  readonly name: string;
  /** Parsed whole; may still not fit the tool's schema (the Assistant checks). */
  readonly input: unknown;
}

export interface CallResult {
  readonly id: string;
  readonly ok: boolean;
  readonly text: string;
}
