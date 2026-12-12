import { type CSSProperties, type FormEvent, type KeyboardEvent, type ReactNode, forwardRef, useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ClaudeEvent, ClaudeState, ModelView } from "../src/protocol.ts";
import { SparkIcon } from "./collab.tsx";
import { room } from "./presence.ts";
import { type CallView, type ClaudeUi, type TurnView, applyClaude } from "./sketch.ts";

const AGENT_COLOR = "#315cfd";

// ---------------------------------------------------------------- the store

/**
 * Claude's side of the room, folded from the `claude` events. Inputs stream in about 14 times a
 * second while Claude writes, so like the cursors it lives outside React state; the map and the
 * dock subscribe.
 */
class ClaudeStore {
  private ui: ClaudeUi = { turns: [] };
  private readonly subs = new Set<() => void>();
  readonly subscribe = (f: () => void) => {
    this.subs.add(f);
    return () => this.subs.delete(f);
  };
  readonly get = () => this.ui;

  apply(e: ClaudeEvent) {
    this.ui = applyClaude(this.ui, e);
    this.changed();
  }

  /** The conversation so far, for a page that just opened or came back. */
  load(s: ClaudeState) {
    let ui: ClaudeUi = { status: s.status, turns: [] };
    for (const e of s.log) ui = applyClaude(ui, e, 0);
    this.ui = ui;
    this.changed();
  }

  /** Ticks while a refused change fades out. */
  touch() {
    this.ui = { ...this.ui };
    this.changed();
  }

  private changed() {
    for (const f of this.subs) f();
  }
}

export const claudeStore = new ClaudeStore();
export const useClaude = () => useSyncExternalStore(claudeStore.subscribe, claudeStore.get);

export const loadClaude = async (): Promise<void> => {
  const r = await fetch("/api/claude", { cache: "no-store" });
  if (r.ok) claudeStore.load((await r.json()) as ClaudeState);
};

const lastTurn = (ui: ClaudeUi): TurnView | undefined => ui.turns[ui.turns.length - 1];

/** Claude is mid-run, or finished a moment ago: its commits are already on the map, no replay needed. */
export const claudeJustWrote = (now = Date.now()): boolean => {
  const t = lastTurn(claudeStore.get());
  return !!t && (!t.outcome || (t.endedAt !== undefined && now - t.endedAt < 6000));
};

// ---------------------------------------------------------------- words for what it does

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const items = (c: CallView): Record<string, unknown>[] => {
  const v = (c.input as { items?: unknown } | undefined)?.items;
  return Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object") : [];
};
const ids = (c: CallView): string[] => {
  const v = (c.input as { ids?: unknown } | undefined)?.ids;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
};
const arg = (c: CallView, k: string): string | undefined => {
  const v = (c.input as Record<string, unknown> | undefined)?.[k];
  return typeof v === "string" ? v : undefined;
};

/** One line on a call, in the tense of where it is: being written, running, done. */
export const describeCall = (c: CallView): string => {
  const going = !c.result;
  switch (c.tool) {
    case "model_outline":
      return going ? "Reading the outline" : "Read the outline";
    case "model_get":
      return `${going ? "Reading" : "Read"} ${arg(c, "id") ?? "an element"}`;
    case "model_query":
      return going ? "Querying the model" : "Queried the model";
    case "model_diff":
      return going ? "Reading what changed" : "Read what changed";
    case "model_validate":
      return going ? "Checking the rules" : "Checked the rules";
    case "model_upsert": {
      const n = items(c).length;
      return `${going ? "Writing" : "Wrote"} ${count(n, "element")}`;
    }
    case "model_link": {
      const n = items(c).length;
      return `${going ? "Linking" : "Linked"} ${count(n, "route")}`;
    }
    case "model_remove":
      return `${going ? "Removing" : "Removed"} ${ids(c).join(", ") || "elements"}`;
    case "model_highlight":
      return `Pointing at ${ids(c).join(", ") || "nothing"}`;
    case "comment_list":
      return going ? "Reading the comments" : "Read the comments";
    case "comment_add":
      return going ? "Writing a comment" : "Commented";
    case "comment_resolve":
      return going ? "Resolving a thread" : "Resolved a thread";
    default:
      return c.tool.replace(/_/g, " ");
  }
};

/** Backticked ids become links to the element; the rest stays text. */
const Prose = ({ text, model, onGo }: { text: string; model?: ModelView; onGo: (id: string) => void }) => {
  const known = (id: string) => !!model && (model.elements.some((e) => e.id === id) || model.groups.some((g) => g.id === id) || model.edges.some((e) => e.id === id));
  const parts = text.split(/(`[^`\n]{1,200}`|\*\*[^*\n]{1,200}\*\*)/g);
  return (
    <>
      {parts.map((p, i) => {
        if (p.startsWith("`") && p.endsWith("`") && p.length > 2) {
          const id = p.slice(1, -1);
          return known(id) ? (
            <button key={i} className="cg-cl__ref" onClick={() => onGo(id)} title={`Show ${id}`}>
              {id}
            </button>
          ) : (
            <code key={i}>{id}</code>
          );
        }
        if (p.startsWith("**") && p.endsWith("**") && p.length > 4) return <b key={i}>{p.slice(2, -2)}</b>;
        return <span key={i}>{p}</span>;
      })}
    </>
  );
};

const Spinner = () => <span className="cg-cl__spin" aria-hidden="true" />;

const Call = ({ c }: { c: CallView }) => {
  const state = !c.result ? (c.done ? "running" : "writing") : c.result.ok ? "ok" : "failed";
  return (
    <li className={`cg-cl__call is-${state}`}>
      <details>
        <summary>
          {state === "writing" || state === "running" ? <Spinner /> : <span className="cg-cl__mark">{state === "ok" ? "✓" : "✕"}</span>}
          <span>{describeCall(c)}</span>
        </summary>
        <pre>{c.result ? c.result.text : JSON.stringify(c.input, null, 1)}</pre>
      </details>
      {state === "failed" && <p className="cg-cl__why">{c.result!.text.split("\n").slice(0, 3).join(" ")}</p>}
    </li>
  );
};

const outcomeText = (outcome: string, who: string): string =>
  ({ stopped: "Stopped.", failed: "Something went wrong.", refused: `${who} declined this one.`, limit: "Stopped at a limit." })[outcome] ?? "";

/** Who answers in the room: "Claude" unless another provider is plugged in. */
export const agentName = (ui: ClaudeUi): string => ui.status?.name ?? "Claude";

const Turn = ({ t, model, onGo, mine }: { t: TurnView; model?: ModelView; onGo: (id: string) => void; mine: boolean }) => {
  const running = !t.outcome;
  const lastEntry = t.entries[t.entries.length - 1];
  const who = agentName(useClaude());
  return (
    <li className="cg-cl__turn">
      <p className={`cg-cl__ask${mine ? " is-mine" : ""}`}>
        <span className="cg-cl__by">{t.by}</span>
        {t.prompt}
        {t.seen && (
          <span className="cg-cl__seen" role="img" aria-label={`${who} has read this`} title={`${who} has read this`}>
            👀
          </span>
        )}
      </p>
      {t.entries.map((e, i) => {
        if (e.type === "call") {
          const c = t.calls[e.call];
          return c ? (
            <ul key={i} className="cg-cl__calls">
              <Call c={c} />
            </ul>
          ) : null;
        }
        if (e.type === "thinking") {
          const live = running && e === lastEntry;
          const tail = e.text.trim().split("\n").filter(Boolean).slice(-1)[0] ?? "";
          return (
            <details key={i} className="cg-cl__think" open={false}>
              <summary>{live ? <>Thinking: {tail.slice(-140)}</> : "Thought it through"}</summary>
              <p>{e.text.trim()}</p>
            </details>
          );
        }
        return (
          <p key={i} className="cg-cl__text">
            <Prose text={e.text} {...(model ? { model } : {})} onGo={onGo} />
            {running && e === lastEntry && <span className="cg-cl__caret" />}
          </p>
        );
      })}
      {running && t.entries.length === 0 && (
        <p className="cg-cl__status">
          <Spinner /> Thinking
        </p>
      )}
      {t.outcome === "done" && t.message && <p className="cg-cl__end is-note">{t.message}</p>}
      {t.outcome && t.outcome !== "done" && (
        <p className={`cg-cl__end is-${t.outcome}`}>
          {outcomeText(t.outcome, who)} {t.message}
        </p>
      )}
      {t.usage && (
        <p className="cg-cl__usage" title="Tokens this request used: in (of which read from the cache) and out">
          {fmtTokens(t.usage.input + t.usage.cacheRead + t.usage.cacheWrite)} in
          {t.usage.cacheRead > 0 ? ` (${Math.round((100 * t.usage.cacheRead) / (t.usage.input + t.usage.cacheRead + t.usage.cacheWrite))}% cached)` : ""} ·{" "}
          {fmtTokens(t.usage.output)} out
        </p>
      )}
    </li>
  );
};

const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10_000 ? 0 : 1)}k` : String(n));

// ---------------------------------------------------------------- the dock

export interface DockProps {
  readonly model?: ModelView;
  readonly modelName?: string;
  readonly selection: readonly string[];
  readonly me: string;
  readonly onGo: (id: string) => void;
  /** This tab asked: follow Claude so its work stays in view. */
  readonly onAsked: () => void;
  /** How tall the dock stands over the map, so fits keep clear of it. */
  readonly onHeight?: (px: number) => void;
}

/**
 * Ask Claude to change the design, and watch it work: its words, its thinking, each tool call as it
 * is written and run. Everyone in the room sees the same conversation; one request at a time.
 */
export const ClaudeDock = forwardRef<HTMLTextAreaElement, DockProps>(({ model, modelName, selection, me, onGo, onAsked, onHeight }, inputRef) => {
  const ui = useClaude();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const list = useRef<HTMLOListElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const heightCb = useRef(onHeight);
  heightCb.current = onHeight;
  useEffect(() => {
    const el = root.current;
    if (!el) return;
    const ro = new ResizeObserver(() => heightCb.current?.(el.offsetHeight + 16));
    ro.observe(el);
    return () => ro.disconnect();
  }, [!!ui.status]); // eslint-disable-line react-hooks/exhaustive-deps
  const status = ui.status;
  const busy = status?.busy;
  const turn = lastTurn(ui);
  const running = !!turn && !turn.outcome;

  // a request from anyone opens the conversation, and it scrolls along as Claude writes
  useEffect(() => {
    if (running) setOpen(true);
  }, [running, turn?.run]);
  useEffect(() => {
    const el = list.current;
    if (el && el.scrollHeight - el.scrollTop - el.clientHeight < 160) el.scrollTop = el.scrollHeight;
  });

  // a refused change fades from the map: tick until it has
  useEffect(() => {
    const failedAt = Math.max(0, ...Object.values(turn?.calls ?? {}).map((c) => (c.result && !c.result.ok ? c.result.at : 0)));
    if (!failedAt) return;
    const t = window.setTimeout(() => claudeStore.touch(), Math.max(0, failedAt + 2300 - Date.now()));
    return () => window.clearTimeout(t);
  }, [turn]);

  if (!status) return null;

  const ask = async (e?: FormEvent) => {
    e?.preventDefault();
    const prompt = draft.trim();
    if (!prompt || busy || sending) return;
    setSending(true);
    setError(undefined);
    const r = await room.post<{ run: string }>("/api/claude", { prompt, ...(modelName ? { model: modelName } : {}), ...(selection.length ? { selection } : {}) });
    setSending(false);
    if (!r.ok) return setError(r.body.error ?? `failed (${r.status})`);
    setDraft("");
    setOpen(true);
    onAsked();
  };
  const stop = () => void room.post("/api/claude/stop", {});
  const reset = async () => {
    const r = await room.post("/api/claude/reset", {});
    if (!r.ok) setError(r.body.error ?? "could not clear");
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      void ask();
    } else if (e.key === "Escape") {
      e.stopPropagation();
      (e.target as HTMLTextAreaElement).blur();
    }
  };

  const who = agentName(ui);
  const claude = (status.provider ?? "anthropic") === "anthropic";
  const doing = running ? describeNow(turn, who) : undefined;
  const placeholder = !status.canAsk
    ? `Only the machine running Cartograph can ask ${who}. You can watch.`
    : busy
      ? `${who} is working on ${busy.by === me ? "your" : `${busy.by}'s`} request`
      : ui.turns.length
        ? "Ask a follow-up"
        : `Ask ${who} to change ${modelName ? `“${modelName}”` : "the design"}`;

  let body: ReactNode = null;
  if (open && ui.turns.length) {
    body = (
      <div className="cg-cl__panel">
        <header className="cg-cl__head">
          <span className="cg-cl__title">
            <SparkIcon /> {who}
            <span
              className="cg-cl__model"
              title={`Model ${status.model}, effort ${status.effort}. Change them in cartograph.json (${claude ? `"claude": {"model", "effort"}` : `"assistant": {"model", "effort"}`}).`}
            >
              {status.model.replace(/^claude-/, "")} · {status.effort}
            </span>
          </span>
          {status.canAsk && !busy && (
            <button className="text-link text-link--muted" onClick={() => void reset()} title="Forget this conversation: the next request starts fresh">
              New chat
            </button>
          )}
          <button className="cg-icon-btn cg-cl__close" onClick={() => setOpen(false)} aria-label="Hide the conversation" title="Hide">
            <ChevronIcon />
          </button>
        </header>
        <ol className="cg-cl__turns" ref={list}>
          {ui.turns.map((t) => (
            <Turn key={t.run} t={t} {...(model ? { model } : {})} onGo={onGo} mine={t.by === me} />
          ))}
        </ol>
      </div>
    );
  }

  return (
    <div ref={root} className={`cg-cl${running ? " is-running" : ""}`} style={{ "--peer": AGENT_COLOR } as CSSProperties}>
      {body}
      {status.credentials === "none" && status.canAsk && claude && (
        <p className="cg-cl__note">
          Claude needs API credentials on this machine: set <code>ANTHROPIC_API_KEY</code> or run <code>ant auth login</code>, then restart Cartograph.
        </p>
      )}
      {error && (
        <p className="cg-cl__note is-error" role="alert">
          {error}
        </p>
      )}
      <form className="cg-cl__bar" onSubmit={ask}>
        <button
          type="button"
          className={`cg-cl__spark${running ? " is-live" : ""}`}
          onClick={() => setOpen((o) => !o)}
          aria-label={open ? "Hide the conversation" : "Show the conversation"}
          title={ui.turns.length ? (open ? "Hide the conversation" : "Show the conversation") : who}
          disabled={!ui.turns.length}
        >
          <SparkIcon />
        </button>
        {running && !open ? (
          <span className="cg-cl__doing" aria-live="polite">
            {doing}
          </span>
        ) : (
          <textarea
            ref={inputRef}
            className="cg-cl__input"
            rows={1}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKey}
            placeholder={placeholder}
            aria-label={`Ask ${who}`}
            disabled={!status.canAsk || !!busy}
            maxLength={8000}
          />
        )}
        {running ? (
          status.canAsk && (
            <button type="button" className="btn btn--ghost btn--sm cg-cl__stop" onClick={stop}>
              <StopIcon /> Stop
            </button>
          )
        ) : (
          <>
            <kbd className="cg-cl__kbd" title={`Press C to ask ${who}`}>
              C
            </kbd>
            <button className="btn btn--primary btn--sm" disabled={!draft.trim() || !status.canAsk || sending || !!busy}>
              Ask
            </button>
          </>
        )}
      </form>
    </div>
  );
});

/** What the agent is doing this instant, for the collapsed bar. */
const describeNow = (t: TurnView | undefined, who: string): string => {
  if (!t) return "";
  const last = t.entries[t.entries.length - 1];
  if (!last) return `${who} is thinking`;
  if (last.type === "call") {
    const c = t.calls[last.call];
    return c ? `${who}: ${describeCall(c).toLowerCase()}` : `${who} is working`;
  }
  return last.type === "thinking" ? `${who} is thinking` : `${who} is answering`;
};

const StopIcon = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="currentColor">
    <rect x="3" y="3" width="10" height="10" rx="2" />
  </svg>
);
const ChevronIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
    <path d="m5 8 5 5 5-5" />
  </svg>
);
