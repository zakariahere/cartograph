import type { PersonalAssistant } from "@cartograph/claude";
import type { Workspace } from "@cartograph/core";
import { OpenAIProvider, resolveOpenAISettings } from "./openai.ts";

export {
  ContextFullError,
  DEFAULT_BASE_URL,
  NoModelError,
  OpenAIHttpError,
  OpenAIProvider,
  UnreachableError,
  profileWith,
  resolveOpenAISettings,
  type OpenAIOptions,
  type OpenAISettings,
  type ProfileOverrides,
} from "./openai.ts";
export { parsePartialJson } from "./partial-json.ts";
export { PROFILES, profileFor, type ModelProfile } from "./profiles.ts";

/**
 * The plugin's entry point, as the composition root calls it. With no model named, it asks the
 * server now, so the room starts out with the right name and profile; a server that is not up yet
 * is asked again on the first request.
 */
export const openaiProvider = async (ws: Workspace, env: NodeJS.ProcessEnv = process.env, personal?: PersonalAssistant): Promise<OpenAIProvider> => {
  const provider = new OpenAIProvider({ settings: resolveOpenAISettings(ws, env, personal) });
  if (provider.auto) await provider.resolve().catch(() => undefined);
  return provider;
};
