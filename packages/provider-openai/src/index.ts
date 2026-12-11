import type { Workspace } from "@cartograph/core";
import { OpenAIProvider, resolveOpenAISettings } from "./openai.ts";

export { ContextFullError, DEFAULT_BASE_URL, OpenAIHttpError, OpenAIProvider, UnreachableError, resolveOpenAISettings, type OpenAIOptions, type OpenAISettings } from "./openai.ts";
export { parsePartialJson } from "./partial-json.ts";
export { PROFILES, profileFor, type ModelProfile } from "./profiles.ts";

/** The plugin's entry point, as the composition root calls it. */
export const openaiProvider = (ws: Workspace, env: NodeJS.ProcessEnv = process.env): OpenAIProvider =>
  new OpenAIProvider({ settings: resolveOpenAISettings(ws, env) });
