import { AnthropicProvider, type Provider, resolveSettings } from "@cartograph/claude";
import type { Workspace } from "@cartograph/core";
import { openaiProvider } from "@cartograph/provider-openai";

/**
 * Every model provider built into this server, by id. cartograph.json picks one with
 * `"assistant": {"provider": …}`; CARTOGRAPH_ASSISTANT_PROVIDER overrides it for one run. Nothing
 * set means Claude, configured as before by the `claude` block. Like AVAILABLE_ADDONS, this is the
 * only place that knows which providers exist.
 */
export const AVAILABLE_PROVIDERS: Readonly<Record<string, (ws: Workspace, env: NodeJS.ProcessEnv) => Provider | Promise<Provider>>> = {
  anthropic: (ws, env) => new AnthropicProvider({ settings: resolveSettings(ws, env), env }),
  openai: openaiProvider,
};

export const providerFor = async (ws: Workspace, env: NodeJS.ProcessEnv = process.env): Promise<Provider> => {
  const id = env.CARTOGRAPH_ASSISTANT_PROVIDER || ws.config.assistant?.provider || "anthropic";
  const make = AVAILABLE_PROVIDERS[id];
  if (!make) throw new Error(`unknown assistant provider "${id}": use ${Object.keys(AVAILABLE_PROVIDERS).join(" or ")}`);
  return await make(ws, env);
};

/** Whose name goes on the ops the agent writes: Claude keeps the author it has over MCP, another model writes as itself. */
export const authorFor = (provider: Provider, author: string): string =>
  provider.id === "anthropic" ? author : provider.label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "assistant";
