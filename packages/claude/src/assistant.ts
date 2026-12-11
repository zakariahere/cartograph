import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import { type ClaudeEffort, type LiveChannel, type PeerState, type ToolSpec, type Workspace, agentPeer } from "@cartograph/core";
import type { AssistantPort, ClaudeAsk, ClaudeEvent, ClaudeOutcome, ClaudeState, ClaudeStatus, ClaudeUsage } from "@cartograph/web";
import { contextFor, systemPrompt } from "./prompt.ts";
import { type ApiTool, describeIssues, idsIn, toApiTools } from "./tools.ts";

type Beta = typeof Anthropic.Beta;
type MessageParam = Anthropic.Beta.BetaMessageParam;
type ContentBlock = Anthropic.Beta.BetaContentBlock;
type ToolUse = Anthropic.Beta.BetaToolUseBlock;
type ToolResult = Anthropic.Beta.BetaToolResultBlockParam;

export interface Settings {
  readonly model: string;
  readonly effort: ClaudeEffort;
  readonly maxTurns: number;
  readonly maxTokens: number;
}

/** The latest Opus, thinking hard: modelling is the kind of work that repays it. */
export const DEFAULTS: Settings = { model: "claude-opus-5-5", effort: "high", maxTurns: 30, maxTokens: 64_000 };

const EFFORTS = new Set<ClaudeEffort>(["low", "medium", "high", "xhigh", "max"]);
const MODEL_ID = /^claude-[a-z0-9.-]{1,60}$/;

/** Defaults, then cartograph.json, then the environment: the person at the machine has the last word. */
export const resolveSettings = (ws: Workspace, env: NodeJS.ProcessEnv = process.env): Settings => {
  const c = ws.config.claude ?? {};
  const envModel = env.CARTOGRAPH_CLAUDE_MODEL;
  const envEffort = env.CARTOGRAPH_CLAUDE_EFFORT as ClaudeEffort | undefined;
  return {
    ...DEFAULTS,
    ...(c.model ? { model: c.model } : {}),
    ...(c.effort ? { effort: c.effort } : {}),
    ...(c.maxTurns ? { maxTurns: c.maxTurns } : {}),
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

export interface AssistantOptions {
  readonly workspace: Workspace;
  /** The tools Claude may call: the same list the MCP server offers, minus what makes no sense in a page. */
  readonly tools: readonly ToolSpec[];
  /** Instructions shared with the MCP server. */
  readonly instructions: string;
  /** Author of Claude's ops and comments, as for the MCP server. */
  readonly author: string;
  /** Sends an event to every open page. */
  readonly emit: (event: ClaudeEvent) => void;
  /** Where Claude's presence goes: its cursor, its selection, what it is doing. */
  readonly presence: LiveChannel;
  /** After each successful call, like the MCP server's onCall: moves Claude's cursor to what it touched. */
  readonly onCall?: (tool: ToolSpec, args: Record<string, unknown>) => void;
  readonly settings?: Settings;
  /** The API client. Tests pass one with a recorded stream. */
  readonly client?: () => Anthropic;
  readonly env?: NodeJS.ProcessEnv;
  /** How often a streaming call's partial input goes to the pages. Default 70 ms. */
  readonly partialEveryMs?: number;
}

const AGENT_COLOR = "#315cfd";
/** How often a streaming call's partial input goes to the pages: smooth enough to watch, cheap enough to send. */
const PARTIAL_EVERY_MS = 70;

const MAX_LOG = 1200;
const MAX_RESULT_SHOWN = 4000;

interface Run {
  readonly id: string;
  readonly by: string;
  readonly abort: AbortController;
  /** The first response of the run has begun. */
  seen?: boolean;
}

/**
 * Claude in the room: the agent loop of the web view, on the Claude API.
 *
 * An MCP server only ever sees whole tool calls. Running the loop here instead means the
 * arguments stream through this process as Claude writes them, so the pages can draw what is
 * being written before it is committed. Writes still go through the very same tools, schema
 * checks and op log as Claude Code's: this changes when people see a change, not how it is made.
 *
 * One run at a time per room, one conversation per room (cleared by reset), and the history is
 * append-only, as preserved thinking requires.
 */
export class Assistant implements AssistantPort {
  private readonly tools: ApiTool[];
  private readonly byName: Map<string, ApiTool>;
  private readonly settings: Settings;
  private readonly env: NodeJS.ProcessEnv;
  private readonly peer: string;
  private messages: MessageParam[] = [];
  private log: ClaudeEvent[] = [];
  private current: Run | undefined;
  private presenceState: PeerState;

  constructor(private readonly opts: AssistantOptions) {
    this.tools = toApiTools(opts.tools);
    this.byName = new Map(this.tools.map((t) => [t.spec.name, t]));
    this.env = opts.env ?? process.env;
    this.settings = opts.settings ?? resolveSettings(opts.workspace, this.env);
    this.peer = agentPeer(opts.author);
    this.presenceState = { name: opts.author === "claude" ? "Claude" : opts.author, color: AGENT_COLOR, agent: true };
  }

  state(canAsk: boolean): ClaudeState {
    return { status: this.status(canAsk), log: this.log };
  }

  status(canAsk: boolean): ClaudeStatus {
    return {
      model: this.settings.model,
      effort: this.settings.effort,
      credentials: credentialSource(this.env),
      ...(this.current ? { busy: { run: this.current.id, by: this.current.by } } : {}),
      canAsk,
    };
  }

  ask(by: string, req: ClaudeAsk): { run: string } | { status: number; error: string } {
    if (this.current) return { status: 409, error: `Claude is working on ${this.current.by}'s request. Wait for it, or stop it.` };
    const prompt = req.prompt.trim();
    if (!prompt) return { status: 400, error: "ask something" };
    const run: Run = { id: `r-${randomBytes(4).toString("hex")}`, by, abort: new AbortController() };
    this.current = run;
    this.send({ kind: "start", run: run.id, by, prompt, ...(req.model ? { model: req.model } : {}), at: new Date().toISOString() });
    this.present({ ...(req.model ? { model: req.model } : {}), doing: "thinking" });
    void this.loop(run, prompt, req)
      .catch((e) => this.finish(run, "failed", explain(e, this.settings.model)))
      .finally(() => {
        if (this.current === run) this.current = undefined;
      });
    return { run: run.id };
  }

  stop(): boolean {
    if (!this.current) return false;
    this.current.abort.abort();
    return true;
  }

  reset(): { ok: true } | { ok: false; error: string } {
    if (this.current) return { ok: false, error: "Claude is working: stop it first" };
    this.messages = [];
    this.log = [];
    this.opts.emit({ kind: "reset" });
    return { ok: true };
  }

  /** Resolves when the run in progress (if any) has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.current) await new Promise((r) => setTimeout(r, 10));
  }

  // ------------------------------------------------------------------------------------------

  private async loop(run: Run, prompt: string, req: ClaudeAsk): Promise<void> {
    const ws = this.opts.workspace;
    const models = await ws.modelNames();
    const open = req.model && models.includes(req.model) ? await ws.load(req.model) : undefined;
    const context = contextFor({
      by: run.by,
      ...(open && req.model ? { model: { name: req.model, version: open.model.version } } : {}),
      selection: req.selection ?? [],
      models,
    });
    this.messages.push({ role: "user", content: context + prompt });

    const client = this.opts.client?.() ?? new Anthropic();
    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const system: Anthropic.Beta.BetaTextBlockParam[] = [
      // tools come first in the cached prefix, so this one breakpoint covers them as well
      { type: "text", text: systemPrompt(this.opts.instructions), cache_control: { type: "ephemeral" } },
    ];
    let jsonRetries = 0;

    for (let turn = 0; ; turn++) {
      if (run.abort.signal.aborted) return this.finish(run, "stopped", undefined, usage);
      if (turn >= this.settings.maxTurns) return this.finish(run, "limit", `stopped after ${this.settings.maxTurns} steps; ask again to go on`, usage);

      const stream = client.beta.messages.stream(
        {
          model: this.settings.model,
          max_tokens: this.settings.maxTokens,
          system,
          tools: this.tools.map((t) => t.param),
          messages: this.messages,
          thinking: { type: "adaptive", display: "summarized" },
          output_config: { effort: this.settings.effort },
          // the conversation so far is cached too, so each step pays only for what is new
          cache_control: { type: "ephemeral" },
          // a declined request is re-run on the model Anthropic recommends for its category
          betas: ["server-side-fallback-2026-07-01"],
          fallbacks: "default",
        },
        { signal: run.abort.signal },
      );

      let message: Anthropic.Beta.BetaMessage;
      try {
        await this.follow(run, stream);
        message = await stream.finalMessage();
        jsonRetries = 0;
      } catch (e) {
        if (run.abort.signal.aborted || e instanceof Anthropic.APIUserAbortError) return this.finish(run, "stopped", undefined, usage);
        // a tool input Claude wrote that does not parse, or a dropped connection: the turn never
        // completed, so there is no call to answer; ask again, a few times at most
        if (!(e instanceof Anthropic.APIError) && !(e instanceof Anthropic.CredentialsError) && jsonRetries++ < 2) continue;
        return this.finish(run, "failed", explain(e, this.settings.model), usage);
      }

      usage.input += message.usage.input_tokens;
      usage.output += message.usage.output_tokens;
      usage.cacheRead += message.usage.cache_read_input_tokens ?? 0;
      usage.cacheWrite += message.usage.cache_creation_input_tokens ?? 0;

      const calls = message.content.filter((b): b is ToolUse => b.type === "tool_use");
      // a refusal can cut a call off half-written: never run that turn's tools
      if (message.stop_reason === "refusal") return this.finish(run, "refused", "Claude declined this request.", usage);
      if (message.stop_reason === "max_tokens" && calls.length)
        return this.finish(run, "limit", "the answer ran out of room while writing a change; nothing of it was written", usage);
      if (message.stop_reason === "pause_turn") {
        this.messages.push({ role: "assistant", content: message.content as ContentBlock[] });
        continue;
      }
      if (calls.length === 0) {
        this.messages.push({ role: "assistant", content: message.content as ContentBlock[] });
        return this.finish(run, "done", undefined, usage);
      }

      // the calls of one turn run in order: they write to the same model, one transaction each
      const results: ToolResult[] = [];
      for (const call of calls) results.push(await this.runCall(run, call));
      this.messages.push({ role: "assistant", content: message.content as ContentBlock[] }, { role: "user", content: results });
      this.present({ doing: "thinking" });
    }
  }

  /** Relays one streaming turn to the pages: text, thinking summaries, and tool calls as they are written. */
  private async follow(run: Run, stream: ReturnType<Beta["prototype"]["messages"]["stream"]>): Promise<void> {
    const calls = new Map<number, { id: string; name: string; sent: number }>();
    const partial = (index: number, done: boolean) => {
      const c = calls.get(index);
      if (!c) return;
      const now = Date.now();
      if (!done && now - c.sent < (this.opts.partialEveryMs ?? PARTIAL_EVERY_MS)) return;
      c.sent = now;
      let input: unknown = {};
      try {
        input = (stream.currentMessage?.content[index] as ToolUse | undefined)?.input ?? {};
      } catch {
        return; // not parseable yet: the next fragment will be
      }
      this.send({ kind: "call", run: run.id, call: c.id, tool: c.name, input, done });
      const tool = this.byName.get(c.name)?.spec;
      if (tool && !tool.readOnly) {
        const ids = idsIn(input);
        const at = ids[ids.length - 1];
        this.present({ doing: "writing", ...(ids.length ? { selection: ids.slice(-50) } : {}), ...(at ? { cursor: { at } } : {}) });
      }
    };

    for await (const ev of stream) {
      if (run.abort.signal.aborted) break;
      switch (ev.type) {
        case "message_start":
          if (!run.seen) {
            run.seen = true;
            this.send({ kind: "seen", run: run.id });
          }
          break;
        case "content_block_start":
          if (ev.content_block.type === "tool_use") {
            calls.set(ev.index, { id: ev.content_block.id, name: ev.content_block.name, sent: 0 });
            this.send({ kind: "call", run: run.id, call: ev.content_block.id, tool: ev.content_block.name, input: {}, done: false });
            this.present({ doing: doingOf(this.byName.get(ev.content_block.name)?.spec, ev.content_block.name) });
          } else if (ev.content_block.type === "text") this.present({ doing: "answering" });
          break;
        case "content_block_delta":
          if (ev.delta.type === "text_delta") this.send({ kind: "text", run: run.id, delta: ev.delta.text });
          else if (ev.delta.type === "thinking_delta") this.send({ kind: "thinking", run: run.id, delta: ev.delta.thinking });
          else if (ev.delta.type === "input_json_delta") partial(ev.index, false);
          break;
        case "content_block_stop":
          partial(ev.index, true);
          break;
      }
    }
  }

  private async runCall(run: Run, call: ToolUse): Promise<ToolResult> {
    const answer = (ok: boolean, text: string): ToolResult => {
      this.send({ kind: "result", run: run.id, call: call.id, ok, text: text.length > MAX_RESULT_SHOWN ? `${text.slice(0, MAX_RESULT_SHOWN)}…` : text });
      return { type: "tool_result", tool_use_id: call.id, content: text, ...(ok ? {} : { is_error: true }) };
    };
    const tool = this.byName.get(call.name);
    if (!tool) return answer(false, `unknown tool: ${call.name}`);
    // streamed input is not checked by the API: check it against the tool's schema before running
    const parsed = tool.schema.safeParse(call.input);
    if (!parsed.success) return answer(false, `invalid input, nothing was run: ${describeIssues(parsed.error)}. Input received: ${JSON.stringify(call.input)}`);
    this.present({ doing: doingOf(tool.spec, call.name) });
    try {
      const out = await tool.spec.run(parsed.data, { workspace: this.opts.workspace, author: this.opts.author });
      if (!out.isError) this.opts.onCall?.(tool.spec, parsed.data);
      return answer(!out.isError, out.text);
    } catch (e) {
      process.stderr.write(`[cartograph] claude: ${call.name} failed: ${e instanceof Error ? e.stack : String(e)}\n`);
      return answer(false, `internal error in ${call.name}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  private finish(run: Run, outcome: ClaudeOutcome, message?: string, usage?: ClaudeUsage): void {
    if (this.log.some((e) => e.kind === "end" && e.run === run.id)) return;
    this.send({ kind: "end", run: run.id, outcome, ...(message ? { message } : {}), ...(usage ? { usage } : {}) });
    this.present({ doing: null });
    if (this.current === run) this.current = undefined;
  }

  /** To the pages, and into the log a page that opens later replays. Deltas merge, a call keeps its latest input. */
  private send(e: ClaudeEvent): void {
    this.opts.emit(e);
    const last = this.log[this.log.length - 1];
    if ((e.kind === "text" || e.kind === "thinking") && last?.kind === e.kind && last.run === e.run) {
      this.log[this.log.length - 1] = { ...last, delta: last.delta + e.delta };
      return;
    }
    if (e.kind === "call") {
      const i = this.log.findIndex((x) => x.kind === "call" && x.call === e.call);
      if (i >= 0) {
        this.log[i] = e;
        return;
      }
    }
    this.log.push(e);
    // drop whole runs from the front when the log grows long
    while (this.log.length > MAX_LOG) {
      const next = this.log.findIndex((x, i) => i > 0 && x.kind === "start");
      this.log.splice(0, next > 0 ? next : this.log.length - MAX_LOG);
    }
  }

  private present(patch: Partial<Record<keyof PeerState, unknown>>): void {
    const next: Record<string, unknown> = { ...this.presenceState };
    for (const [k, v] of Object.entries(patch)) {
      if (v === null) delete next[k];
      else next[k] = v;
    }
    this.presenceState = next as unknown as PeerState;
    this.opts.presence.publish({ type: "state", peer: this.peer, state: this.presenceState });
  }
}

const doingOf = (tool: ToolSpec | undefined, name: string): string => {
  if (name === "model_highlight") return "pointing";
  if (name.startsWith("comment_")) return "commenting";
  if (name === "model_validate" || /_(check|trace|plan|score)/.test(name)) return "checking";
  return tool?.readOnly ? "reading" : "writing";
};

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
