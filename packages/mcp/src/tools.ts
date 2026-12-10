import {
  type Model,
  type Op,
  type ToolCtx,
  type ToolOutput,
  type ToolSpec,
  type Value,
  OpError,
  applyOp,
  diff,
  findingsText,
  getElement,
  inScope,
  outline,
  query,
  removeCascade,
  suggestIds,
} from "@cartograph/core";
import { z } from "zod";

/**
 * The eight generic tools. They know elements, edges and groups, and nothing about any domain:
 * every domain check comes from the enabled add-ons' schemas and rules.
 */

const modelArg = z.string().optional().describe("Model name. Optional when the workspace has one model; a new name creates a model on first write.");
const baseVersionArg = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe("Version you read. If the model moved on since, the write is rejected so you can call model_diff first.");
const value = z.union([z.string(), z.number(), z.boolean()]);

const ok = (text: string): ToolOutput => ({ text });
const err = (text: string): ToolOutput => ({ text, isError: true });

const guard =
  (f: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<ToolOutput>) =>
  async (args: Record<string, unknown>, ctx: ToolCtx): Promise<ToolOutput> => {
    try {
      return await f(args, ctx);
    } catch (e) {
      if (e instanceof OpError || (e instanceof Error && e.name === "ParseError")) return err(e.message);
      throw e;
    }
  };

/** Commits ops and answers with what changed plus the findings on what changed. */
const write = async (ctx: ToolCtx, name: string | undefined, ops: Op[], baseVersion?: number): Promise<ToolOutput> => {
  const ws = ctx.workspace;
  const model = name ?? (await ws.resolveName(undefined));
  const before = (await ws.load(model)).model.version;
  const r = await ws.commit(model, ops, ctx.author, baseVersion);
  if (!r.ok) return err(`rejected, nothing written (v${r.version}):\n${r.errors.join("\n")}`);
  if (r.envelopes.length === 0) return ok(`no change (v${before})`);
  const log = await ws.log(model);
  const changes = diff(ws.registry, model, log, before).split("\n").slice(2);
  const touched = new Set(r.envelopes.flatMap((e) => ("from" in e.op ? [e.op.id, e.op.from, e.op.to] : [e.op.id])));
  const findings = ws.registry.validate(r.model).filter((f) => f.subjects.some((s) => touched.has(s)));
  const tail = findings.length ? ["findings on changed elements:", ...findingsText(findings).split("\n").slice(1)] : [];
  return ok([`ok v${r.model.version}`, ...changes, ...tail].join("\n"));
};

const tryApply = (m: Model, op: Op): Model => {
  try {
    return applyOp(m, op);
  } catch {
    return m;
  }
};

export const coreTools: readonly ToolSpec[] = [
  {
    name: "model_outline",
    description:
      "Map of a design model: ids, kinds and names only, grouped by group then kind. Start here before reading details. " +
      "scope narrows it to a group id, a kind (e.g. 'topic') or an add-on prefix (e.g. 'kafka').",
    input: { model: modelArg, scope: z.string().optional().describe("Group id, kind, or add-on prefix.") },
    readOnly: true,
    run: guard(async (a, { workspace: ws }) => ok(outline(ws.registry, await ws.model(a.model as string | undefined), a.scope as string | undefined))),
  },
  {
    name: "model_get",
    description:
      "Full detail for one element (or edge or group) and its neighbours up to depth hops. Root line shows effective props; " +
      "a '~' marks a value coming from the schema default. Neighbour lines start with '>' (outgoing edge) or '<' (incoming).",
    input: {
      id: z.string().describe("Element, edge or group id."),
      depth: z.number().int().min(0).max(3).default(1).describe("Hops of neighbours to include (0-3)."),
      model: modelArg,
    },
    readOnly: true,
    run: guard(async (a, { workspace: ws }) => {
      const m = await ws.model(a.model as string | undefined);
      const id = a.id as string;
      const out = getElement(ws.registry, m, id, (a.depth as number | undefined) ?? 1);
      if (out !== undefined) return ok(out);
      const near = suggestIds(m, id);
      return err(`not found: ${id}${near.length ? `. did you mean: ${near.join(", ")}` : ""}`);
    }),
  },
  {
    name: "model_query",
    description:
      "Structural query. Elements: filter by kind, group and where (prop=value, schema defaults count). " +
      "Edges: pass edge kind and/or from/to; with only 'to' you get the elements pointing at it, with only 'from' the ones it points at. " +
      "Example: {edge:'consumes', to:'orders'} lists who consumes orders.",
    input: {
      kind: z.string().optional().describe("Element kind, short ('topic') or full ('kafka.topic')."),
      group: z.string().optional(),
      where: z.record(z.string(), value).optional().describe("Prop filters; full or short keys."),
      edge: z.string().optional().describe("Edge kind."),
      from: z.string().optional(),
      to: z.string().optional(),
      model: modelArg,
    },
    readOnly: true,
    run: guard(async (a, { workspace: ws }) => {
      const q = {
        ...(a.kind !== undefined ? { kind: a.kind as string } : {}),
        ...(a.group !== undefined ? { group: a.group as string } : {}),
        ...(a.where !== undefined ? { where: a.where as Record<string, Value> } : {}),
        ...(a.edge !== undefined ? { edge: a.edge as string } : {}),
        ...(a.from !== undefined ? { from: a.from as string } : {}),
        ...(a.to !== undefined ? { to: a.to as string } : {}),
      };
      return ok(query(ws.registry, await ws.model(a.model as string | undefined), q));
    }),
  },
  {
    name: "model_diff",
    description:
      "What changed since a version, from the op log, grouped by transaction with author and time. " +
      "Lines: '+' added, '-' removed, '~' changed (old->new), '*' replaced.",
    input: { sinceVersion: z.number().int().min(0), model: modelArg },
    readOnly: true,
    run: guard(async (a, { workspace: ws }) => {
      const name = await ws.resolveName(a.model as string | undefined);
      return ok(diff(ws.registry, name, await ws.log(name), a.sinceVersion as number));
    }),
  },
  {
    name: "model_upsert",
    description:
      "Create or update elements (and groups) in one transaction. Only the fields you pass change; props merge into existing ones, " +
      "'unset' removes props. kind 'group' creates a group (its 'group' field is the parent). Values are checked against the " +
      "add-on schemas; on any error nothing is written. Answers with the changes and any findings on them.",
    input: {
      items: z
        .array(
          z.object({
            id: z.string(),
            kind: z.string().optional().describe("Required for a new element. Short or full kind, or 'group'."),
            name: z.string().optional(),
            group: z.string().optional(),
            props: z.record(z.string(), value).optional(),
            unset: z.array(z.string()).optional(),
          }),
        )
        .min(1),
      baseVersion: baseVersionArg,
      model: modelArg,
    },
    run: guard(async (a, ctx) => {
      const ws = ctx.workspace;
      const name = await resolveForWrite(ctx, a.model as string | undefined);
      let m = (await ws.load(name)).model;
      const ops: Op[] = [];
      const items = a.items as { id: string; kind?: string; name?: string; group?: string; props?: Record<string, Value>; unset?: string[] }[];
      const reg = ws.registry;
      for (const it of items) {
        const longKeys = (kind: string, p: Record<string, Value> = {}) =>
          Object.fromEntries(Object.entries(p).map(([k, v]) => [longKey(reg.elementType(kind)?.short, k), v]));
        const next: Op[] = [];
        if (it.kind === "group") {
          const g = m.groups.get(it.id);
          next.push({ op: "group", id: it.id, name: it.name ?? g?.name ?? it.id, ...(it.group ? { parent: it.group } : g?.parent ? { parent: g.parent } : {}) });
        } else {
          const cur = m.elements.get(it.id);
          const kind = it.kind ? reg.resolveKind(it.kind) : cur?.kind;
          if (!kind) return err(`rejected, nothing written: ${it.id} is new and needs a kind`);
          const props = longKeys(kind, it.props);
          const unset = (it.unset ?? []).map((k) => longKey(reg.elementType(kind)?.short, k));
          if (!cur || cur.kind !== kind || (it.group !== undefined && it.group !== cur.group)) {
            const merged: Record<string, Value> = { ...(cur?.props ?? {}), ...props };
            for (const k of unset) delete merged[k];
            const group = it.group ?? cur?.group;
            next.push({ op: "put", id: it.id, kind, name: it.name ?? cur?.name ?? it.id, props: merged, ...(group ? { group } : {}) });
          } else {
            if (it.name !== undefined && it.name !== cur.name) next.push({ op: "rename", id: it.id, name: it.name });
            for (const [k, v] of Object.entries(props)) if (cur.props[k] !== v) next.push({ op: "set", id: it.id, key: k, value: v });
            for (const k of unset) if (k in cur.props) next.push({ op: "set", id: it.id, key: k, value: null });
          }
        }
        for (const op of next) m = tryApply(m, op);
        ops.push(...next);
      }
      return write(ctx, name, ops, a.baseVersion as number | undefined);
    }),
  },
  {
    name: "model_link",
    description:
      "Create edges (or update their props) in one transaction. The edge id is derived as from>kind>to. " +
      "The add-on schema says which kinds each edge kind may connect; on any error nothing is written.",
    input: {
      items: z
        .array(z.object({ from: z.string(), kind: z.string().describe("Edge kind, short or full."), to: z.string(), props: z.record(z.string(), value).optional() }))
        .min(1),
      baseVersion: baseVersionArg,
      model: modelArg,
    },
    run: guard(async (a, ctx) => {
      const ws = ctx.workspace;
      const name = await resolveForWrite(ctx, a.model as string | undefined);
      const m = (await ws.load(name)).model;
      const ops: Op[] = [];
      for (const it of a.items as { from: string; kind: string; to: string; props?: Record<string, Value> }[]) {
        const kind = ws.registry.resolveKind(it.kind);
        const id = `${it.from}>${kind}>${it.to}`;
        const cur = m.edges.get(id);
        if (!cur) ops.push({ op: "link", id, kind, from: it.from, to: it.to, ...(it.props ? { props: it.props } : {}) });
        else for (const [k, v] of Object.entries(it.props ?? {})) if (cur.props[k] !== v) ops.push({ op: "set", id, key: k, value: v });
      }
      return write(ctx, name, ops, a.baseVersion as number | undefined);
    }),
  },
  {
    name: "model_remove",
    description: "Remove elements, edges or empty groups in one transaction. Removing an element also removes its edges (recorded as separate ops).",
    input: { ids: z.array(z.string()).min(1), baseVersion: baseVersionArg, model: modelArg },
    run: guard(async (a, ctx) => {
      const ws = ctx.workspace;
      const name = await ws.resolveName(a.model as string | undefined);
      let m = (await ws.load(name)).model;
      const ops: Op[] = [];
      for (const id of a.ids as string[]) {
        const next = removeCascade(m, id);
        for (const op of next) m = tryApply(m, op);
        ops.push(...next);
      }
      return write(ctx, name, ops, a.baseVersion as number | undefined);
    }),
  },
  {
    name: "model_validate",
    description:
      "Run the rules of the enabled add-ons and list findings, errors first: 'E|W|I rule subjects: message fix: ...'. " +
      "scope narrows to a group id, kind or element id.",
    input: { scope: z.string().optional(), model: modelArg },
    readOnly: true,
    run: guard(async (a, { workspace: ws }) => {
      const m = await ws.model(a.model as string | undefined);
      const scope = a.scope as string | undefined;
      let findings = ws.registry.validate(m);
      if (scope) {
        const keep = inScope(ws.registry, m, scope);
        const ids = new Set([...m.elements.values()].filter(keep).map((e) => e.id));
        findings = findings.filter((f) => f.subjects.some((s) => ids.has(s)));
      }
      return ok(findingsText(findings));
    }),
  },
];

const longKey = (short: Readonly<Record<string, string>> | undefined, key: string): string => {
  for (const [full, s] of Object.entries(short ?? {})) if (s === key) return full;
  return key;
};

/** A write may name a model that does not exist yet: it is created on first commit. */
const resolveForWrite = async (ctx: ToolCtx, model: string | undefined): Promise<string> =>
  model ?? (await ctx.workspace.resolveName(undefined));
