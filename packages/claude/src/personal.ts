import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AssistantConfig, ClaudeEffort, Workspace } from "@cartograph/core";
import { z } from "zod";

/**
 * Your own assistant settings, for every workspace on this machine: which provider, which server
 * (any URL, any port), which model, and the key. They live in your home folder, never in a repo:
 * cartograph.json is committed and written by others, so it may only name a server on this
 * machine and can never hold a key. This file can, because only you write it.
 *
 *   ~/.cartograph/assistant.json   (or the file CARTOGRAPH_ASSISTANT_CONFIG names)
 *   { "provider": "openai", "baseUrl": "https://llm.example.com/v1", "apiKey": "sk-…", "model": "qwen4-35b-a3b" }
 *
 * Precedence, lowest first: defaults, cartograph.json, this file, CARTOGRAPH_ASSISTANT_* variables.
 */
export interface PersonalAssistant {
  readonly provider?: string;
  readonly model?: string;
  readonly baseUrl?: string;
  readonly apiKey?: string;
  readonly effort?: ClaudeEffort;
  readonly maxTurns?: number;
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  readonly label?: string;
}

const Personal = z
  .object({
    provider: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "a provider id, e.g. anthropic or openai").optional(),
    model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/, "a model id").optional(),
    baseUrl: z
      .string()
      .regex(/^https?:\/\/[^\s@?#]+$/, "an http(s) URL without credentials, query or fragment, e.g. http://127.0.0.1:8085/v1")
      .optional(),
    apiKey: z.string().min(1).max(4096).optional(),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    maxTurns: z.number().int().min(1).max(100).optional(),
    contextWindow: z.number().int().min(2048).max(10_000_000).optional(),
    maxTokens: z.number().int().min(256).max(1_000_000).optional(),
    temperature: z.number().min(0).max(2).optional(),
    label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,30}$/, "a short display name").optional(),
  })
  .strict();

export const personalConfigPath = (env: NodeJS.ProcessEnv = process.env): string =>
  env.CARTOGRAPH_ASSISTANT_CONFIG || join(env.USERPROFILE || env.HOME || homedir(), ".cartograph", "assistant.json");

/** The file, checked; undefined when there is none. Errors name the field, never echo a value: one of them is a key. */
export const readPersonal = (env: NodeJS.ProcessEnv = process.env): PersonalAssistant | undefined => {
  const path = personalConfigPath(env);
  if (!existsSync(path)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path}: not valid JSON`);
  }
  const parsed = Personal.safeParse(raw);
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "file"}: ${i.message}`).join("; ")}`);
  return parsed.data as PersonalAssistant;
};

/** What answers in the room, and from where each setting came. */
export interface AssistantChoice {
  readonly provider: string;
  /** cartograph.json's block, when it is for this provider. Its baseUrl is loopback-only by schema. */
  readonly repo: Partial<AssistantConfig>;
  /** Your file, when it is for this provider (or names none). */
  readonly personal: PersonalAssistant;
}

/** The provider: the environment, then your file, then the repo, then Claude. Each block counts only for the provider it is about. */
export const chooseAssistant = (ws: Workspace, env: NodeJS.ProcessEnv, personal: PersonalAssistant | undefined, only?: string): AssistantChoice => {
  const repo = ws.config.assistant;
  // `only`: a provider's own resolver asks for its settings whichever provider was chosen
  const provider = only ?? (env.CARTOGRAPH_ASSISTANT_PROVIDER || personal?.provider || repo?.provider || "anthropic");
  return {
    provider,
    repo: repo && repo.provider === provider ? repo : {},
    personal: personal && (!personal.provider || personal.provider === provider) ? personal : {},
  };
};
