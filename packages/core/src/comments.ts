import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { ParseError } from "./jsonl.ts";
import { isValidId } from "./model.ts";
import { OpError } from "./ops.ts";
import { safeAppend } from "./workspace.ts";

/**
 * Design discussion, pinned to elements. Kept in Git next to the model, never inside it:
 * a comment is rationale, not design, so the rules, the op log and the model diff never see one.
 *
 * The file is a list of events, one per line, and lines are only ever added. That makes Git's
 * `merge=union` driver correct for it: two branches that both comment merge without a conflict,
 * because the union of two event sets is the history of both. Readers sort by time and drop
 * duplicate ids, so the order lines landed in after a merge does not matter.
 */
export const COMMENTS_EXT = ".comments.jsonl";

export const MAX_COMMENT = 4000;

const EventId = z.string().regex(/^[\w.:-]{1,64}$/);

const AddEvent = z
  .object({
    ev: z.literal("add"),
    id: EventId,
    at: z.string(),
    by: z.string().min(1).max(60),
    /** Written by an agent through its tools; set by the server, never by a page, so a name cannot fake it. */
    agent: z.literal(true).optional(),
    /** The element, edge or group it is pinned to; absent for a comment on the whole model. */
    on: z.string().optional(),
    /** The name of what it is pinned to when written: what a detached comment still shows. */
    name: z.string().optional(),
    /** The thread it answers. */
    re: z.string().optional(),
    text: z.string().min(1).max(MAX_COMMENT),
  })
  .strict();

const ResolveEvent = z
  .object({
    ev: z.enum(["resolve", "reopen"]),
    id: EventId,
    at: z.string(),
    by: z.string().min(1).max(60),
    /** The thread. */
    re: z.string(),
  })
  .strict();

const CommentEvent = z.discriminatedUnion("ev", [AddEvent, ResolveEvent]);
export type CommentEvent = z.infer<typeof CommentEvent>;

export interface Reply {
  readonly id: string;
  readonly by: string;
  /** Written by an agent (Claude) through its tools. */
  readonly agent?: boolean;
  readonly at: string;
  readonly text: string;
}

export interface Thread extends Reply {
  readonly on?: string;
  readonly name?: string;
  readonly replies: readonly Reply[];
  readonly resolved: boolean;
  readonly resolvedBy?: string;
  /** Time of the last event in the thread. */
  readonly updated: string;
}

/** Canonical line: fixed key order, so the same event always serializes to the same bytes. */
export const serializeCommentEvent = (e: CommentEvent): string => {
  const keys = ["ev", "id", "at", "by", "agent", "on", "name", "re", "text"] as const;
  const o: Record<string, unknown> = {};
  for (const k of keys) if ((e as Record<string, unknown>)[k] !== undefined) o[k] = (e as Record<string, unknown>)[k];
  return JSON.stringify(o);
};

export const parseCommentEvents = (text: string): CommentEvent[] => {
  const out: CommentEvent[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((line, i) => {
    if (!line.trim()) return;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new ParseError(i + 1, "not JSON");
    }
    const r = CommentEvent.safeParse(raw);
    if (!r.success) throw new ParseError(i + 1, `${r.error.issues.map((x) => `${x.path.join(".")}: ${x.message}`).join("; ")}`);
    if (seen.has(r.data.id)) return; // a union merge can keep a line twice
    seen.add(r.data.id);
    out.push(r.data);
  });
  return out;
};

/** Folds events into threads, oldest thread first. Order of lines in the file does not matter. */
export const threadsOf = (events: readonly CommentEvent[]): Thread[] => {
  const sorted = [...events].sort((a, b) => (a.at === b.at ? (a.id < b.id ? -1 : 1) : a.at < b.at ? -1 : 1));
  const threads = new Map<string, { root: z.infer<typeof AddEvent>; replies: Reply[]; resolved: boolean; resolvedBy?: string; updated: string }>();
  const late: CommentEvent[] = [];
  const apply = (e: CommentEvent): boolean => {
    if (e.ev === "add" && e.re === undefined) {
      threads.set(e.id, { root: e, replies: [], resolved: false, updated: e.at });
      return true;
    }
    const t = threads.get(e.re!);
    if (!t) return false;
    if (e.ev === "add") t.replies.push({ id: e.id, by: e.by, ...(e.agent ? { agent: true } : {}), at: e.at, text: e.text });
    else {
      t.resolved = e.ev === "resolve";
      if (t.resolved) t.resolvedBy = e.by;
      else delete t.resolvedBy;
    }
    if (e.at > t.updated) t.updated = e.at;
    return true;
  };
  for (const e of sorted) if (!apply(e)) late.push(e);
  // clocks of two machines disagree: an answer can predate its question by a few seconds
  for (const e of late) apply(e);
  return [...threads.values()].map((t) => ({
    id: t.root.id,
    by: t.root.by,
    ...(t.root.agent ? { agent: true } : {}),
    at: t.root.at,
    text: t.root.text,
    ...(t.root.on !== undefined ? { on: t.root.on } : {}),
    ...(t.root.name !== undefined ? { name: t.root.name } : {}),
    replies: t.replies,
    resolved: t.resolved,
    ...(t.resolvedBy ? { resolvedBy: t.resolvedBy } : {}),
    updated: t.updated,
  }));
};

export interface CommentChange {
  readonly model: string;
}

/**
 * The comment files of one workspace. Writes are serialized; reads go to the file every time,
 * so a comment written by another process (Claude's, a git pull) is seen without a cache to expire.
 */
export class Comments {
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<(c: CommentChange) => void>();

  constructor(
    private readonly root: string,
    private readonly dir: string,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = () => `c-${Date.now().toString(36)}-${randomBytes(3).toString("hex")}`,
  ) {}

  path(model: string): string {
    if (!isValidId(model)) throw new OpError(`invalid model name "${model}"`);
    return join(this.dir, model + COMMENTS_EXT);
  }

  async events(model: string): Promise<CommentEvent[]> {
    const p = this.path(model);
    return existsSync(p) ? parseCommentEvents(await readFile(p, "utf8")) : [];
  }

  async threads(model: string): Promise<Thread[]> {
    return threadsOf(await this.events(model));
  }

  /** Starts a thread, pinned to `on` when given. `agent` marks Claude's own words; only its tools pass it. */
  add(model: string, by: string, text: string, pin?: { on: string; name?: string }, agent = false): Promise<Thread> {
    return this.write(model, async () => {
      const e: CommentEvent = {
        ev: "add",
        id: this.newId(),
        at: this.now().toISOString(),
        by,
        ...(agent ? { agent: true as const } : {}),
        text: clean(text),
        ...(pin ? { on: pin.on, ...(pin.name ? { name: pin.name } : {}) } : {}),
      };
      return { event: e, result: (threads: Thread[]) => threads.find((t) => t.id === e.id)! };
    });
  }

  reply(model: string, by: string, thread: string, text: string, agent = false): Promise<Thread> {
    return this.write(model, async (threads) => {
      if (!threads.some((t) => t.id === thread)) throw new OpError(`no comment thread "${thread}" on ${model}`);
      const e: CommentEvent = { ev: "add", id: this.newId(), at: this.now().toISOString(), by, ...(agent ? { agent: true as const } : {}), re: thread, text: clean(text) };
      return { event: e, result: (ts: Thread[]) => ts.find((t) => t.id === thread)! };
    });
  }

  resolve(model: string, by: string, thread: string, resolved = true): Promise<Thread> {
    return this.write(model, async (threads) => {
      if (!threads.some((t) => t.id === thread)) throw new OpError(`no comment thread "${thread}" on ${model}`);
      const e: CommentEvent = { ev: resolved ? "resolve" : "reopen", id: this.newId(), at: this.now().toISOString(), by, re: thread };
      return { event: e, result: (ts: Thread[]) => ts.find((t) => t.id === thread)! };
    });
  }

  onChange(listener: (c: CommentChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Tells listeners the file changed outside this object (a watcher saw it). */
  touched(model: string): void {
    for (const l of this.listeners) l({ model });
  }

  private write<T>(model: string, f: (threads: Thread[]) => Promise<{ event: CommentEvent; result: (ts: Thread[]) => T }>): Promise<T> {
    const run = this.queue.then(async () => {
      const events = await this.events(model);
      const { event, result } = await f(threadsOf(events));
      await safeAppend(this.root, this.path(model), serializeCommentEvent(event) + "\n");
      this.touched(model);
      return result(threadsOf([...events, event]));
    });
    this.queue = run.catch(() => undefined);
    return run;
  }
}

const clean = (text: string): string => {
  const t = text.trim();
  if (!t) throw new OpError("a comment needs some text");
  if (t.length > MAX_COMMENT) throw new OpError(`a comment is at most ${MAX_COMMENT} characters`);
  return t;
};
