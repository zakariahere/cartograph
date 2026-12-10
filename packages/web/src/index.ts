import { type FSWatcher, watch } from "node:fs";
import { ParseError, SNAPSHOT_EXT, type ToolSpec, type Workspace, OpError } from "@cartograph/core";
import { z } from "zod";
import { Hub } from "./hub.ts";
import { type WebServer, startWebServer } from "./http.ts";
import { activity } from "./viewmodel.ts";

export { Hub } from "./hub.ts";
export { startWebServer, type WebServer } from "./http.ts";
export { activity, toModelView } from "./viewmodel.ts";
export type * from "./protocol.ts";

export interface LiveUiOptions {
  readonly workspace: Workspace;
  readonly hub: Hub;
  readonly assets: string;
  readonly port: number;
  readonly host?: string;
  /** Watch the snapshot folder, so git pulls and hand edits reach the browser. Default true. */
  readonly watchFiles?: boolean;
}

export interface LiveUi extends WebServer {
  /** Link to the app, opened on a model and optionally on some ids. */
  link(model?: string, focus?: readonly string[]): string;
}

/**
 * The web app, served by the process that holds the model. Every change that reaches the
 * op log (a tool call, a reconciled git pull) is pushed to the open browsers as it happens.
 */
export const startLiveUi = async (opts: LiveUiOptions): Promise<LiveUi> => {
  const { workspace: ws, hub } = opts;
  const web = await startWebServer({ ...opts, fallback: true });

  const unsubscribe = ws.onChange((change) => {
    void ws
      .log(change.model)
      .then((log) => {
        const since = change.version - change.envelopes.length;
        hub.send({ type: "change", model: change.model, version: change.version, entries: activity(ws.registry, change.model, log, 50, since) });
      })
      .catch((e) => process.stderr.write(`[cartograph] web: ${e instanceof Error ? e.message : String(e)}\n`));
  });

  let watcher: FSWatcher | undefined;
  const timers = new Map<string, NodeJS.Timeout>();
  if (opts.watchFiles !== false) {
    try {
      watcher = watch(ws.modelsDir, (_event, file) => {
        if (!file || !file.endsWith(SNAPSHOT_EXT)) return;
        const name = file.slice(0, -SNAPSHOT_EXT.length);
        clearTimeout(timers.get(name));
        timers.set(
          name,
          setTimeout(() => {
            timers.delete(name);
            ws.refresh(name).catch((e) => {
              const known = e instanceof ParseError || e instanceof OpError;
              const message = e instanceof Error ? e.message : String(e);
              if (known) hub.send({ type: "problem", model: name, message: `${name}${SNAPSHOT_EXT} on disk: ${message}` });
              else process.stderr.write(`[cartograph] refresh ${name}: ${message}\n`);
            });
          }, 150),
        );
      });
      watcher.on("error", () => watcher?.close());
    } catch {
      // no models folder yet: nothing to watch until the first write, and that goes through us
    }
  }

  return {
    ...web,
    link: (model, focus) => {
      const u = new URL(web.url);
      if (model) u.searchParams.set("model", model);
      if (focus?.length) u.searchParams.set("focus", focus.join(","));
      return u.toString();
    },
    close: async () => {
      unsubscribe();
      watcher?.close();
      for (const t of timers.values()) clearTimeout(t);
      await web.close();
    },
  };
};

/**
 * Two generic tools for the live view. They change nothing in the model.
 * `ui` is read lazily: the server registers tools before the web server is listening.
 */
export const liveTools = (ui: () => LiveUi | undefined, hub: Hub): ToolSpec[] => [
  {
    name: "model_highlight",
    description:
      "Point at elements in the user's open Cartograph view while you explain: the boxes pulse and the view zooms to them. " +
      "Live only, never saved. Pass an empty list to clear.",
    input: {
      model: z.string().optional().describe("Model name. Optional when the workspace has one model."),
      ids: z.array(z.string()).max(50).describe("Element, edge or group ids."),
    },
    readOnly: true,
    run: async (args, ctx) => {
      const ws = ctx.workspace;
      const model = await ws.resolveName(args.model as string | undefined);
      const m = (await ws.load(model)).model;
      const ids = args.ids as string[];
      const unknown = ids.filter((id) => !m.elements.has(id) && !m.edges.has(id) && !m.groups.has(id));
      if (unknown.length) return { text: `unknown ids: ${unknown.join(", ")}`, isError: true };
      ws.highlight(model, ids, ctx.author);
      const viewers = hub.size;
      const where = ui() ? ` ${ui()!.link(model)}` : "";
      return { text: ids.length === 0 ? "cleared" : `highlighted ${ids.length} in ${viewers} open view${viewers === 1 ? "" : "s"}${viewers ? "" : `; none open, the user can open${where || " the view"}`}` };
    },
  },
  {
    name: "view_url",
    description: "Link to the live Cartograph view of a model, which updates as the model changes. Give it to the user when they want to see the design.",
    input: {
      model: z.string().optional().describe("Model name. Optional when the workspace has one model."),
      focus: z.array(z.string()).max(50).optional().describe("Ids to select and zoom to when the page opens."),
    },
    readOnly: true,
    run: async (args, ctx) => {
      const live = ui();
      if (!live) return { text: "the web view is off in this server (started with --no-ui)", isError: true };
      const model = await ctx.workspace.resolveName(args.model as string | undefined).catch(() => undefined);
      return { text: live.link(model, args.focus as string[] | undefined) };
    },
  },
];
