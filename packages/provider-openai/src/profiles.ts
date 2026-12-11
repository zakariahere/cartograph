import type { ClaudeEffort } from "@cartograph/core";

/**
 * What differs from one local model to the next, kept out of the loop: how much it can read, how
 * much it may write, how it likes to be sampled, and what it needs to hear to call tools well.
 * Matched on the model id the server uses (Ollama tags, LM Studio keys, Hugging Face paths), first
 * match wins. Every number can be overridden in cartograph.json.
 */
export interface ModelProfile {
  /** Short id for logs and tests. */
  readonly family: string;
  readonly match: RegExp;
  /** The name the room shows. */
  readonly label: string;
  /** Most tokens the model takes in, prompt and answer together. The server may be set lower: see the truncation check. */
  readonly contextWindow: number;
  /** Most tokens one answer may write. Big model_upsert calls are long. */
  readonly maxTokens: number;
  readonly temperature: number;
  readonly topP?: number;
  /** Not in the OpenAI API, but Ollama, llama.cpp, LM Studio and vLLM all read it. */
  readonly topK?: number;
  /** Added to the system prompt. Smaller models call tools more reliably with the rules spelled out. */
  readonly note?: string;
  /** Cartograph's effort as this model's `reasoning_effort`. Chat templates accept different levels, and reject the rest. */
  readonly efforts: Readonly<Record<ClaudeEffort, string>>;
  /**
   * Send the model's own reasoning back with its tool calls. Templates that preserve reasoning
   * between calls (Qwen4) keep their train of thought across a long tool loop; others drop it anyway.
   */
  readonly keepReasoning?: boolean;
}

/** What OpenAI's API accepts. */
const OPENAI_EFFORTS = { low: "low", medium: "medium", high: "high", xhigh: "high", max: "high" } as const;

const TOOL_DISCIPLINE = [
  "",
  "Calling tools:",
  "- Arguments are one JSON object that fits the tool's schema exactly: right field names, no comments, no trailing commas.",
  "- Prefer one tool call per step and read its result before the next. A failed call tells you what was wrong: fix that and call again.",
  "- Never write a tool call as text in your answer. Call the tool.",
].join("\n");

/** Qwen's own advice for thinking mode: temperature 0.6, top-p 0.95, top-k 20. */
const QWEN_SAMPLING = { temperature: 0.6, topP: 0.95, topK: 20 } as const;

export const PROFILES: readonly ModelProfile[] = [
  {
    // Qwen4-35B-A3B: a mixture of experts, about 3B active per token, so it is fast on a unified-memory box
    family: "qwen4-35b-a3b",
    match: /qwen[-_ ]?4[^/]*?35b|qwen4[:/_-]*35b/i,
    label: "Qwen",
    contextWindow: 262_144,
    maxTokens: 32_768,
    ...QWEN_SAMPLING,
    note: TOOL_DISCIPLINE,
    // Qwen4's template knows low, high and xhigh, and refuses medium and max
    efforts: { low: "low", medium: "high", high: "high", xhigh: "xhigh", max: "xhigh" },
    keepReasoning: true,
  },
  {
    // Qwen3.8-27B: dense, slower per token than the A3B, often steadier with long tool arguments
    family: "qwen3.8-27b",
    match: /qwen[-_ ]?3\.8[^/]*?27b|qwen3\.8[:/_-]*27b/i,
    label: "Qwen",
    contextWindow: 262_144,
    maxTokens: 32_768,
    ...QWEN_SAMPLING,
    note: TOOL_DISCIPLINE,
    efforts: OPENAI_EFFORTS,
  },
  { family: "qwen", match: /qwen/i, label: "Qwen", contextWindow: 131_072, maxTokens: 16_384, ...QWEN_SAMPLING, note: TOOL_DISCIPLINE, efforts: OPENAI_EFFORTS },
  { family: "generic", match: /[\s\S]*/, label: "Assistant", contextWindow: 32_768, maxTokens: 8_192, temperature: 0.3, note: TOOL_DISCIPLINE, efforts: OPENAI_EFFORTS },
];

export const profileFor = (model: string): ModelProfile => PROFILES.find((p) => p.match.test(model)) ?? PROFILES[PROFILES.length - 1]!;
