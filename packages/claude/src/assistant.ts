import { randomBytes } from "node:crypto";
import type Anthropic from "@anthropic-ai/sdk";
import { type LiveChannel, type PeerState, type ToolSpec, type Workspace, agentPeer } from "@cartograph/core";
import type { AssistantPort, ClaudeAsk, ClaudeEvent, ClaudeOutcome, ClaudeState, ClaudeStatus, ClaudeUsage } from "@cartograph/web";
import { AnthropicProvider, type Settings, resolveSettings } from "./anthropic.ts";
import { contextFor, systemPrompt } from "./prompt.ts";
import type { CallResult, Conversation, Provider, ToolCall, Turn, TurnSink } from "./provider.ts";
import { type ApiTool, describeIssues, idsIn, toApiTools } from "./tools.ts";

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
  /** The model behind the room. Default: Claude, with the settings from cartograph.json and the environment. */
  readonly provider?: Provider;
  /** For the default provider: settings, API client (tests pass one with a recorded stream), environment. */
  readonly settings?: Settings;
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
/** Turns that never completed (a dropped stream, a call that does not parse) are asked again this often at most. */
const MAX_RETRIES = 2;

interface Run {
  readonly id: string;
  readonly by: string;
  readonly abort: AbortController;
  /** The first response of the run has begun. */
  seen?: boolean;
}

/**
 * The agent in the room: the agent loop of the web view, on whichever provider is plugged in
 * (Claude by default, or an OpenAI-compatible endpoint).
 *
 * An MCP server only ever sees whole tool calls. Running the loop here instead means the
 * arguments stream through this process as they are written, so the pages can draw what is
 * being written before it is committed. Writes still go through the very same tools, schema
 * checks and op log as Claude Code's: this changes when people see a change, not how it is made.
 *
 * One run at a time per room, one conversation per room (cleared by reset), and the history is
 * append-only, as preserved thinking and prompt caches require.
 */
export class Assistant implements AssistantPort {
  private readonly tools: ApiTool[];
  private readonly byName: Map<string, ApiTool>;
  private readonly provider: Provider;
  private readonly peer: string;
  private conv: Conversation;
  private log: ClaudeEvent[] = [];
  private current: Run | undefined;
  private presenceState: PeerState;

  constructor(private readonly opts: AssistantOptions) {
    this.tools = toApiTools(opts.tools);
    this.byName = new Map(this.tools.map((t) => [t.spec.name, t]));
    const env = opts.env ?? process.env;
    this.provider =
      opts.provider ??
      new AnthropicProvider({ settings: opts.settings ?? resolveSettings(opts.workspace, env), env, ...(opts.client ? { client: opts.client } : {}) });
    this.peer = agentPeer(opts.author);
    const name = this.provider.id !== "anthropic" ? this.provider.label : opts.author === "claude" ? "Claude" : opts.author;
    this.presenceState = { name, color: AGENT_COLOR, agent: true };
    this.conv = this.newConversation();
  }

  state(canAsk: boolean): ClaudeState {
    return { status: this.status(canAsk), log: this.log };
  }

  status(canAsk: boolean): ClaudeStatus {
    return {
      model: this.provider.model,
      effort: this.provider.effort,
      provider: this.provider.id,
      name: this.provider.label,
      credentials: this.provider.credentials(),
      ...(this.current ? { busy: { run: this.current.id, by: this.current.by } } : {}),
      canAsk,
    };
  }

  ask(by: string, req: ClaudeAsk): { run: string } | { status: number; error: string } {
    const name = this.provider.label;
    if (this.current) return { status: 409, error: `${name} is working on ${this.current.by}'s request. Wait for it, or stop it.` };
    const prompt = req.prompt.trim();
    if (!prompt) return { status: 400, error: "ask something" };
    const run: Run = { id: `r-${randomBytes(4).toString("hex")}`, by, abort: new AbortController() };
    this.current = run;
    this.send({ kind: "start", run: run.id, by, prompt, ...(req.model ? { model: req.model } : {}), at: new Date().toISOString() });
    this.present({ ...(req.model ? { model: req.model } : {}), doing: "thinking" });
    void this.loop(run, prompt, req)
      .catch((e) => this.finish(run, "failed", this.provider.explain(e)))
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
    if (this.current) return { ok: false, error: `${this.provider.label} is working: stop it first` };
    this.conv = this.newConversation();
    this.log = [];
    this.opts.emit({ kind: "reset" });
    return { ok: true };
  }

  /** Resolves when the run in progress (if any) has finished. For tests and shutdown. */
  async idle(): Promise<void> {
    while (this.current) await new Promise((r) => setTimeout(r, 10));
  }

  // ------------------------------------------------------------------------------------------

  private newConversation(): Conversation {
    return this.provider.conversation({
      tools: this.tools.map((t) => t.decl),
      system: systemPrompt(this.opts.instructions, this.provider.label),
    });
  }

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
    this.conv.user(context + prompt);

    const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const warnings = new Set<string>();
    const maxTurns = this.provider.maxTurns;
    let retries = 0;

    for (let step = 0; ; step++) {
      if (run.abort.signal.aborted) return this.finish(run, "stopped", undefined, usage);
      if (step >= maxTurns) return this.finish(run, "limit", `stopped after ${maxTurns} steps; ask again to go on`, usage);

      let turn: Turn;
      try {
        turn = await this.conv.turn(this.sink(run), run.abort.signal);
        retries = 0;
      } catch (e) {
        if (run.abort.signal.aborted || this.provider.aborted(e)) return this.finish(run, "stopped", undefined, usage);
        // the turn never completed, so there is no call to answer: ask again, a few times at most
        if (this.provider.retryable(e) && retries++ < MAX_RETRIES) continue;
        return this.finish(run, "failed", this.provider.explain(e), usage);
      }

      usage.input += turn.usage.input;
      usage.output += turn.usage.output;
      usage.cacheRead += turn.usage.cacheRead;
      usage.cacheWrite += turn.usage.cacheWrite;
      if (turn.warning) warnings.add(turn.warning);
      const note = warnings.size ? [...warnings].join(" ") : undefined;

      switch (turn.stop) {
        case "refusal":
          return this.finish(run, "refused", `${this.provider.label} declined this request.`, usage);
        case "max_tokens":
          return this.finish(run, "limit", "the answer ran out of room while writing a change; nothing of it was written", usage);
        case "pause":
          continue;
        case "end":
          return this.finish(run, "done", note, usage);
      }

      // the calls of one turn run in order: they write to the same model, one transaction each
      const results: CallResult[] = [];
      for (const call of turn.calls) results.push(await this.runCall(run, call));
      this.conv.results(results);
      this.present({ doing: "thinking" });
    }
  }

  /** Relays one streaming turn to the pages: text, thinking, and tool calls as they are written. */
  private sink(run: Run): TurnSink {
    const calls = new Map<number, { id: string; name: string; sent: number }>();
    const every = this.opts.partialEveryMs ?? PARTIAL_EVERY_MS;
    let answering = false;
    return {
      seen: () => {
        if (run.seen) return;
        run.seen = true;
        this.send({ kind: "seen", run: run.id });
      },
      text: (delta) => {
        if (!answering) {
          answering = true;
          this.present({ doing: "answering" });
        }
        if (delta) this.send({ kind: "text", run: run.id, delta });
      },
      thinking: (delta) => {
        if (delta) this.send({ kind: "thinking", run: run.id, delta });
      },
      callStart: (index, id, name) => {
        answering = false;
        calls.set(index, { id, name, sent: 0 });
        this.send({ kind: "call", run: run.id, call: id, tool: name, input: {}, done: false });
        this.present({ doing: doingOf(this.byName.get(name)?.spec, name) });
      },
      callInput: (index, read, done) => {
        const c = calls.get(index);
        if (!c) return;
        const now = Date.now();
        if (!done && now - c.sent < every) return;
        c.sent = now;
        let input: unknown = {};
        try {
          input = read();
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
      },
    };
  }

  private async runCall(run: Run, call: ToolCall): Promise<CallResult> {
    const answer = (ok: boolean, text: string): CallResult => {
      this.send({ kind: "result", run: run.id, call: call.id, ok, text: text.length > MAX_RESULT_SHOWN ? `${text.slice(0, MAX_RESULT_SHOWN)}…` : text });
      return { id: call.id, ok, text };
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
      process.stderr.write(`[cartograph] assistant: ${call.name} failed: ${e instanceof Error ? e.stack : String(e)}\n`);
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
