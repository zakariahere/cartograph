import { AnthropicProvider, type PersonalAssistant, type Provider, chooseAssistant, readPersonal, resolveSettings } from "@cartograph/claude";
import type { Workspace } from "@cartograph/core";
import { openaiProvider } from "@cartograph/provider-openai";

type Make = (ws: Workspace, env: NodeJS.ProcessEnv, personal?: PersonalAssistant) => Provider | Promise<Provider>;

/**
 * Every model provider built into this server, by id. Which one answers: CARTOGRAPH_ASSISTANT_PROVIDER,
 * then your own ~/.cartograph/assistant.json, then cartograph.json's "assistant" block, then Claude.
 * Like AVAILABLE_ADDONS, this is the only place that knows which providers exist.
 */
export const AVAILABLE_PROVIDERS: Readonly<Record<string, Make>> = {
  anthropic: (ws, env, personal) => new AnthropicProvider({ settings: resolveSettings(ws, env, personal), env }),
  openai: openaiProvider,
};

export const providerFor = async (ws: Workspace, env: NodeJS.ProcessEnv = process.env, personal = readPersonal(env)): Promise<Provider> => {
  const { provider: id } = chooseAssistant(ws, env, personal);
  const make = AVAILABLE_PROVIDERS[id];
  if (!make) throw new Error(`unknown assistant provider "${id}": use ${Object.keys(AVAILABLE_PROVIDERS).join(" or ")}`);
  return await make(ws, env, personal);
};

/** Whose name goes on the ops the agent writes: Claude keeps the author it has over MCP, another model writes as itself. */
export const authorFor = (provider: Provider, author: string): string =>
  provider.id === "anthropic" ? author : provider.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "assistant";
