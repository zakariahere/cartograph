import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, readFile, readdir, realpath, rename, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, win32 } from "node:path";
import { z } from "zod";
import type { AddOn } from "./addon.ts";
import { Comments } from "./comments.ts";
import { ParseError, parseLog, parseModel, serializeEnvelope, serializeModel } from "./jsonl.ts";
import { type LiveChannel, noopLiveChannel } from "./live.ts";
import { type Model, emptyModel, isValidId } from "./model.ts";
import { diffModels, replay } from "./oplog.ts";
import { type Envelope, type Op, OpError, applyOp } from "./ops.ts";
import { Registry } from "./registry.ts";

export interface WorkspaceConfig {
  /** Folder of *.cg.jsonl snapshots, relative to the workspace root. Committed to Git. */
  readonly models: string;
  /** Folder of op logs, relative to the root. Local, gitignored. */
  readonly opLog: string;
  /** Enabled add-on ids, in order. Only these expose kinds, rules and tools. */
  readonly addons: readonly string[];
  /** Per add-on options, e.g. which other add-ons' kinds a bridge reaches. Checked by the add-on. */
  readonly addonOptions?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  /** Per add-on package, where it is not the one the host finds by its naming convention. */
  readonly addonPackages?: Readonly<Record<string, string>>;
  /** Claude in the web view: which model and how hard it thinks. Unset fields take the defaults. */
  readonly claude?: ClaudeConfig;
  /** The model behind the web view's agent, as a plugin. Unset: Claude, as `claude` says. */
  readonly assistant?: AssistantConfig;
}

export type ClaudeEffort = "low" | "medium" | "high" | "xhigh" | "max";

export interface ClaudeConfig {
  /** A Claude model id, e.g. "claude-opus-5-5". */
  readonly model?: string;
  readonly effort?: ClaudeEffort;
  /** Most model calls one request may make before it stops. */
  readonly maxTurns?: number;
}

/**
 * Which provider answers in the room. This file comes from the repo, so it may only point at this
 * machine: a remote endpoint, and any key, come from the environment of the person running it.
 */
export interface AssistantConfig {
  /** "anthropic" (Claude, the default) or "openai" (any OpenAI-compatible server: Ollama, LM Studio, llama.cpp, vLLM). */
  readonly provider: string;
  /** The model id as that server names it, e.g. "qwen4:35b-a3b". */
  readonly model?: string;
  /** The server's OpenAI-compatible base URL, e.g. "http://127.0.0.1:11434/v1". Loopback only here. */
  readonly baseUrl?: string;
  readonly effort?: ClaudeEffort;
  readonly maxTurns?: number;
  /** Override the model profile: context window and output budget in tokens, sampling temperature. */
  readonly contextWindow?: number;
  readonly maxTokens?: number;
  readonly temperature?: number;
  /** The name the room shows, e.g. "Qwen". Defaults to the profile's. */
  readonly label?: string;
}

export const DEFAULT_CONFIG: WorkspaceConfig = { models: "docs/architecture", opLog: ".cartograph", addons: [] };
export const CONFIG_FILE = "cartograph.json";
export const SNAPSHOT_EXT = ".cg.jsonl";
/** Windows reads these as devices whatever extension follows. */
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/** http(s) on this machine only: what a file from the repo may point the agent at. */
export const isLoopbackUrl = (u: string): boolean => {
  try {
    const url = new URL(u);
    if (url.protocol !== "http:" && url.protocol !== "https:") return false;
    if (url.username || url.password) return false;
    const h = url.hostname.toLowerCase();
    return h === "localhost" || h === "[::1]" || /^127(\.\d{1,3}){3}$/.test(h);
  } catch {
    return false;
  }
};

const AddOnId = z.string().regex(/^[a-z][a-z0-9-]{0,40}$/, "an add-on id: lowercase letters, digits and dashes");

const ConfigSchema = z
  .object({
    models: z.string().min(1).default(DEFAULT_CONFIG.models),
    opLog: z.string().min(1).default(DEFAULT_CONFIG.opLog),
    // A list of ids, or one entry per id with its options; "package" overrides the host's naming convention.
    addons: z
      .union([z.array(AddOnId), z.record(AddOnId, z.object({ package: z.string().optional() }).catchall(z.unknown()))])
      .default([]),
    claude: z
      .object({
        model: z.string().regex(/^claude-[a-z0-9.-]{1,60}$/, "a Claude model id, e.g. claude-opus-5-5").optional(),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
        maxTurns: z.number().int().min(1).max(100).optional(),
      })
      .strict()
      .optional(),
    assistant: z
      .object({
        provider: z.string().regex(/^[a-z][a-z0-9-]{1,30}$/, "a provider id, e.g. anthropic or openai"),
        model: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,120}$/, "a model id, e.g. qwen4:35b-a3b").optional(),
        baseUrl: z
          .string()
          .refine(isLoopbackUrl, "a URL on this machine (http://127.0.0.1:…, http://localhost:…); set CARTOGRAPH_ASSISTANT_BASE_URL for anything else")
          .optional(),
        effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
        maxTurns: z.number().int().min(1).max(100).optional(),
        contextWindow: z.number().int().min(2048).max(10_000_000).optional(),
        maxTokens: z.number().int().min(256).max(1_000_000).optional(),
        temperature: z.number().min(0).max(2).optional(),
        label: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]{0,30}$/, "a short display name").optional(),
      })
      .strict()
      .optional(),
  })
  .strict();


/**
 * A config comes from the repo, so its folders must stay inside the workspace root on every
 * machine that clones it, whatever this process runs on: "C:/x" and "C:x" leave the root on
 * Windows, "..\x" climbs out there, and "/x" is absolute everywhere.
 */
const insideRoot = (root: string, dir: string, field: string): string => {
  const portable = dir.replace(/\\/g, "/");
  const rel = relative(root, resolve(root, portable));
  const absolute = posix.isAbsolute(portable) || win32.isAbsolute(dir) || /^[a-z]:/i.test(dir);
  if (absolute || rel.startsWith("..") || isAbsolute(rel))
    throw new Error(`${CONFIG_FILE}: "${field}" must be a folder inside the workspace, got "${dir}"`);
  return dir;
};

/** The list form enables add-ons with no options; the object form carries options and packages. */
const addOnsOf = (a: readonly string[] | Readonly<Record<string, { package?: string | undefined } & Record<string, unknown>>>) => {
  if (Array.isArray(a)) return { addons: a as readonly string[] };
  const entries = Object.entries(a);
  const packages = Object.fromEntries(entries.flatMap(([id, o]) => (o.package ? [[id, o.package]] : [])));
  return {
    addons: entries.map(([id]) => id),
    addonOptions: Object.fromEntries(entries.map(([id, { package: _, ...options }]) => [id, options])),
    ...(Object.keys(packages).length ? { addonPackages: packages } : {}),
  };
};

export const readConfig = async (root: string): Promise<WorkspaceConfig> => {
  const p = join(root, CONFIG_FILE);
  if (!existsSync(p)) return DEFAULT_CONFIG;
  const parsed = ConfigSchema.safeParse(JSON.parse(await readFile(p, "utf8")));
  if (!parsed.success) throw new Error(`${CONFIG_FILE}: ${parsed.error.issues.map((i) => `${i.path.join(".") || "config"}: ${i.message}`).join("; ")}`);
  const c = parsed.data;
  return {
    models: insideRoot(root, c.models, "models"),
    opLog: insideRoot(root, c.opLog, "opLog"),
    ...addOnsOf(c.addons),
    ...(c.claude ? { claude: c.claude as ClaudeConfig } : {}),
    ...(c.assistant ? { assistant: c.assistant as AssistantConfig } : {}),
  };
};

/**
 * Throws unless `target` stays under `root` once symlinks are resolved. Walks every path
 * component with lstat: a symlink anywhere (dangling ones included) must resolve inside the root.
 */
export const assertInsideRoot = async (root: string, target: string): Promise<void> => {
  const realRoot = await realpath(root);
  const abs = resolve(target);
  const outside = (p: string) => {
    const rel = relative(realRoot, p);
    return rel.startsWith("..") || isAbsolute(rel);
  };
  const lexical = relative(resolve(root), abs);
  if (lexical.startsWith("..") || isAbsolute(lexical)) throw new Error(`refusing to write outside the workspace: ${target}`);
  let cur = resolve(root);
  for (const part of lexical.split(/[\\/]/).filter(Boolean)) {
    cur = join(cur, part);
    let st;
    try {
      st = await lstat(cur);
    } catch {
      return; // the rest does not exist yet: mkdir will create plain folders under a checked parent
    }
    if (st.isSymbolicLink()) {
      let real: string;
      try {
        real = await realpath(cur);
      } catch {
        throw new Error(`refusing to write through a dangling symlink: ${cur}`);
      }
      if (outside(real)) throw new Error(`refusing to write outside the workspace: ${cur} -> ${real}`);
    }
  }
};

/** Writes a whole file: checked path, then an exclusive temp file renamed over the target. */
export const safeWriteFile = async (root: string, target: string, content: string): Promise<void> => {
  await assertInsideRoot(root, target);
  await mkdir(dirname(target), { recursive: true });
  await assertInsideRoot(root, target);
  const tmp = `${target}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(tmp, content, { encoding: "utf8", flag: "wx" });
  await rename(tmp, target);
};

/** Appends to a file that must not be a symlink. */
export const safeAppend = async (root: string, target: string, content: string): Promise<void> => {
  await assertInsideRoot(root, target);
  await mkdir(dirname(target), { recursive: true });
  await assertInsideRoot(root, target);
  if (existsSync(target) && (await lstat(target)).isSymbolicLink()) throw new Error(`refusing to append through a symlink: ${target}`);
  await appendFile(target, content, "utf8");
};

export type CommitResult =
  | { ok: true; model: Model; envelopes: Envelope[] }
  | { ok: false; errors: string[]; version: number };

interface Loaded {
  model: Model;
  log: Envelope[];
}

/** A model moved to a new version: through a commit here, or on disk (git pull, hand edit, another process). */
export interface ModelChange {
  readonly model: string;
  readonly version: number;
  readonly envelopes: readonly Envelope[];
}

export type ChangeListener = (change: ModelChange) => void;

/**
 * A folder holding models, their op logs and the workspace config.
 * One writer per process: commits are serialized through a promise chain.
 */
export class Workspace {
  private readonly loaded = new Map<string, Loaded>();
  private readonly loading = new Map<string, Promise<Loaded>>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Set<ChangeListener>();
  private commentStore: Comments | undefined;

  constructor(
    readonly root: string,
    readonly config: WorkspaceConfig,
    readonly registry: Registry,
    readonly live: LiveChannel = noopLiveChannel,
    private readonly now: () => Date = () => new Date(),
    private readonly newId: () => string = randomUUID,
  ) {}

  static async open(root: string, available: readonly AddOn[], live?: LiveChannel): Promise<Workspace> {
    const abs = resolve(root);
    const config = await readConfig(abs);
    const byId = new Map(available.map((a) => [a.id, a]));
    const enabled = config.addons.map((id) => {
      const a = byId.get(id);
      if (!a) throw new Error(`${CONFIG_FILE}: unknown add-on "${id}". Available: ${[...byId.keys()].join(", ")}`);
      return a;
    });
    // A symlinked folder in a cloned repo must not lead writes outside the workspace.
    for (const dir of [config.models, config.opLog]) await assertInsideRoot(abs, join(abs, dir));
    return new Workspace(abs, config, new Registry(enabled), live);
  }

  /** Absolute folder of the committed snapshots. */
  get modelsDir(): string {
    return join(this.root, this.config.models);
  }

  /** Comment threads pinned to the models' elements, kept next to the snapshots. */
  get comments(): Comments {
    return (this.commentStore ??= new Comments(this.root, this.modelsDir, this.now));
  }

  /** Names of the models loaded in this process. */
  get loadedNames(): string[] {
    return [...this.loaded.keys()].sort();
  }

  private snapshotPath(name: string): string {
    return join(this.root, this.config.models, name + SNAPSHOT_EXT);
  }

  private logPath(name: string): string {
    return join(this.root, this.config.opLog, name + ".ops.jsonl");
  }

  private async namesOnDisk(): Promise<string[]> {
    const dir = join(this.root, this.config.models);
    if (!existsSync(dir)) return [];
    return (await readdir(dir)).filter((f) => f.endsWith(SNAPSHOT_EXT)).map((f) => f.slice(0, -SNAPSHOT_EXT.length));
  }

  async modelNames(): Promise<string[]> {
    return [...new Set([...(await this.namesOnDisk()), ...this.loaded.keys()])].sort();
  }

  /** Picks the model a tool means: the one named, or the only one there is. */
  async resolveName(name?: string): Promise<string> {
    if (name) return name;
    const names = await this.modelNames();
    if (names.length === 1) return names[0]!;
    if (names.length === 0) throw new OpError(`no model yet: pass "model" to create one`);
    throw new OpError(`several models (${names.join(", ")}): pass "model"`);
  }

  /**
   * Loads a model. The snapshot is the truth; the log is reconciled to it.
   * If the snapshot changed outside Cartograph (git pull, hand edit), the difference
   * is appended to the log as ops by "external", so replay(log) == snapshot always holds.
   */
  load(name: string): Promise<Loaded> {
    const cached = this.loaded.get(name);
    if (cached) return Promise.resolve(cached);
    // Concurrent first requests share one load: two would both quarantine a broken log and race on it.
    let pending = this.loading.get(name);
    if (!pending) {
      pending = this.loadNow(name).finally(() => this.loading.delete(name));
      this.loading.set(name, pending);
    }
    return pending;
  }

  private async loadNow(name: string): Promise<Loaded> {
    if (!isValidId(name)) throw new OpError(`invalid model name "${name}"`);
    const snapPath = this.snapshotPath(name);
    const snapshot = existsSync(snapPath) ? parseModel(await readFile(snapPath, "utf8")) : emptyModel(name);
    if (snapshot.name !== name) throw new OpError(`${snapPath}: header says model "${snapshot.name}"`);

    let log: Envelope[] = [];
    const lp = this.logPath(name);
    if (existsSync(lp)) {
      try {
        log = parseLog(await readFile(lp, "utf8"));
        replay(name, log);
      } catch (e) {
        if (!(e instanceof ParseError) && !(e instanceof OpError)) throw e;
        // another process may have moved it first
        await rename(lp, `${lp}.broken-${Date.now()}`).catch((err: NodeJS.ErrnoException) => {
          if (err.code !== "ENOENT") throw err;
        });
        log = [];
      }
    }
    const fromLog = replay(name, log);
    const drift = diffModels(fromLog, snapshot);
    let entry: Loaded = { model: fromLog, log };
    this.loaded.set(name, entry);
    if (drift.length > 0) {
      const author = log.length === 0 ? "import" : "external";
      const r = await this.commitNow(name, drift, author, undefined, false, false);
      if (!r.ok) throw new OpError(`cannot reconcile ${name}: ${r.errors.join("; ")}`);
      entry = this.loaded.get(name)!;
    }
    return entry;
  }

  async model(name?: string): Promise<Model> {
    return (await this.load(await this.resolveName(name))).model;
  }

  async log(name?: string): Promise<Envelope[]> {
    return (await this.load(await this.resolveName(name))).log;
  }

  /**
   * Applies ops as one transaction: validated against the schemas and the structure,
   * all or nothing, then the snapshot is rewritten and the envelopes appended to the log.
   */
  commit(name: string, ops: readonly Op[], author: string, baseVersion?: number): Promise<CommitResult> {
    const run = this.queue.then(() => this.commitNow(name, ops, author, baseVersion, true));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async commitNow(
    name: string,
    ops: readonly Op[],
    author: string,
    baseVersion: number | undefined,
    validate: boolean,
    persistSnapshot = true,
  ): Promise<CommitResult> {
    const cur = await this.load(name);
    const version = cur.model.version;
    if (baseVersion !== undefined && baseVersion !== version)
      return { ok: false, version, errors: [`model is at v${version}, not v${baseVersion}: call model_diff(sinceVersion=${baseVersion}) and retry`] };

    let m = cur.model;
    const errors: string[] = [];
    for (const op of ops) {
      if (validate) {
        const errs = this.registry.validateOp(m, op);
        if (errs.length > 0) {
          errors.push(...errs);
          continue;
        }
      }
      try {
        m = applyOp(m, op);
      } catch (e) {
        if (e instanceof OpError) errors.push(e.message);
        else throw e;
      }
    }
    if (errors.length > 0) return { ok: false, version, errors };
    if (ops.length === 0) return { ok: true, model: cur.model, envelopes: [] };

    const txId = this.newId();
    const at = this.now().toISOString();
    const envelopes: Envelope[] = ops.map((op, i) => ({
      seq: version + i + 1,
      opId: this.newId(),
      txId,
      baseVersion: version,
      author,
      at,
      op,
    }));
    const model: Model = { ...m, version: version + ops.length };

    // check both targets before touching either, so a refused write leaves log and snapshot in step
    await assertInsideRoot(this.root, this.logPath(name));
    if (persistSnapshot) await assertInsideRoot(this.root, this.snapshotPath(name));
    await safeAppend(this.root, this.logPath(name), envelopes.map((e) => serializeEnvelope(e) + "\n").join(""));
    // Reconciling on load records the drift in the log but leaves the file as the user wrote it.
    if (persistSnapshot) await this.writeSnapshot(model);
    this.loaded.set(name, { model, log: [...cur.log, ...envelopes] });
    this.emit({ model: name, version: model.version, envelopes });
    return { ok: true, model, envelopes };
  }

  /**
   * Starts an empty model. No op describes it, since nothing is in it yet; its file is written at once,
   * so it is still there after a restart and goes into Git like any other. A name that is taken is
   * refused in any case: "Shop" and "shop" are one file on Windows and macOS.
   */
  create(name: string): Promise<Model> {
    const run = this.queue.then(() => this.createNow(name));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async createNow(name: string): Promise<Model> {
    if (!isValidId(name)) throw new OpError(`invalid model name "${name}"`);
    if (DEVICE_NAME.test(name)) throw new OpError(`"${name}" is a device on Windows, so Git cannot keep a file of that name there`);
    const same = (n: string) => n.toLowerCase() === name.toLowerCase();
    // a read of a name that does not exist leaves an empty model in memory: that takes nothing
    for (const [n, { model }] of this.loaded) if (same(n) && model.version === 0 && !existsSync(this.snapshotPath(n))) this.loaded.delete(n);
    const taken = (await this.modelNames()).find(same);
    if (taken) throw new OpError(`there is already a model "${taken}"`);
    await this.writeSnapshot(emptyModel(name));
    // a log left behind by a model whose file was deleted is reconciled here, as on any load
    const { model } = await this.load(name);
    this.emit({ model: name, version: model.version, envelopes: [] });
    return model;
  }

  private async writeSnapshot(m: Model): Promise<void> {
    await safeWriteFile(this.root, this.snapshotPath(m.name), serializeModel(m));
  }

  /** Called after every change that reaches the log. Returns the unsubscribe function. */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(change: ModelChange): void {
    for (const l of this.listeners) {
      try {
        l(change);
      } catch (e) {
        process.stderr.write(`[cartograph] change listener failed: ${e instanceof Error ? e.message : String(e)}\n`);
      }
    }
  }

  /**
   * Re-reads a loaded model from disk, after its snapshot changed outside this process.
   * If another Cartograph process wrote it, its log already explains the snapshot: adopt both.
   * Otherwise (git pull, hand edit) the difference is recorded as ops by "external".
   * Throws ParseError when the file on disk does not parse; the loaded model is kept.
   */
  refresh(name: string): Promise<ModelChange | undefined> {
    const run = this.queue.then(() => this.refreshNow(name));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async refreshNow(name: string): Promise<ModelChange | undefined> {
    const cur = this.loaded.get(name);
    if (!cur) return undefined;
    const snapPath = this.snapshotPath(name);
    if (!existsSync(snapPath)) return undefined;
    const snapshot = parseModel(await readFile(snapPath, "utf8"));
    if (snapshot.name !== name || diffModels(cur.model, snapshot).length === 0) return undefined;

    const lp = this.logPath(name);
    if (existsSync(lp)) {
      try {
        const log = parseLog(await readFile(lp, "utf8"));
        const fromLog = replay(name, log);
        if (diffModels(fromLog, snapshot).length === 0) {
          // The log on disk explains the snapshot: adopt it, even when our copy had drifted from it.
          // Appending our own "external" ops here would fork the shared history.
          let common = 0;
          while (common < cur.log.length && log[common]?.opId === cur.log[common]!.opId) common++;
          this.loaded.set(name, { model: fromLog, log });
          const change = { model: name, version: fromLog.version, envelopes: log.slice(common) };
          this.emit(change);
          return change;
        }
      } catch (e) {
        if (!(e instanceof ParseError) && !(e instanceof OpError)) throw e;
      }
    }
    const r = await this.commitNow(name, diffModels(cur.model, snapshot), "external", undefined, false, false);
    if (!r.ok) throw new OpError(`cannot reconcile ${name}: ${r.errors.join("; ")}`);
    return { model: name, version: r.model.version, envelopes: r.envelopes };
  }

  /** Hook for Claude pointing at elements while it explains. Live-only, never saved. */
  highlight(model: string, ids: readonly string[], by: string): void {
    this.live.publish({ type: "highlight", by, model, ids });
  }
}
