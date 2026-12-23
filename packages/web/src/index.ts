import { randomBytes } from "node:crypto";
import { type FSWatcher, watch } from "node:fs";
import { COMMENTS_EXT, ParseError, SNAPSHOT_EXT, type ToolSpec, type Workspace, OpError } from "@cartograph/core";
import { z } from "zod";
import { Hub } from "./hub.ts";
import { type AssistantPort, type WebServer, startWebServer } from "./http.ts";
import { closeRoom, openRoom } from "./room.ts";
import { activity } from "./viewmodel.ts";

export { Hub } from "./hub.ts";
export { RelayChannel, agentPresence, findRoom, roomPath, type RoomInfo } from "./room.ts";
export { startWebServer, type AssistantPort, type WebServer } from "./http.ts";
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
  /** Let people on the local network in, through a join link. Default false: loopback only. */
  readonly lan?: boolean;
  /** Advertise this view in the workspace, so a second Cartograph process joins it. Default true. */
  readonly advertise?: boolean;
  /** Names people cannot take: the agent's author name, beyond "claude", "import", "external". */
  readonly reservedNames?: readonly string[];
  /** Claude in the room: the agent loop of packages/claude, wired at the composition root. */
  readonly assistant?: AssistantPort;
}

export interface LiveUi extends WebServer {
  /** Link to the app, opened on a model and optionally on some ids. */
  link(model?: string, focus?: readonly string[]): string;
  viewers(): number;
}

/**
 * The web app, served by the process that holds the model. Every change that reaches the
 * op log (a tool call, a reconciled git pull) is pushed to the open browsers as it happens.
 */
export const startLiveUi = async (opts: LiveUiOptions): Promise<LiveUi> => {
  const { workspace: ws, hub } = opts;
  const roomToken = randomBytes(24).toString("base64url");
  const { lan, ...rest } = opts;
  const web = await startWebServer({
    ...rest,
    fallback: true,
    roomToken,
    ...(lan ? { host: opts.host ?? "0.0.0.0", lan: { token: randomBytes(12).toString("base64url") } } : {}),
  });
  const advertised = opts.advertise !== false ? await openRoom(ws, { url: web.url, token: roomToken }).catch(() => false) : false;
  const stopComments = ws.comments.onChange((c) => hub.send({ type: "comments", model: c.model }));

  const unsubscribe = ws.onChange((change) => {
    // the first write makes the models folder, so from here on there is something to watch
    watchModels();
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
  const watchModels = () => {
    if (watcher || opts.watchFiles === false) return;
    try {
      watcher = watch(ws.modelsDir, (_event, file) => {
        if (file?.endsWith(COMMENTS_EXT)) {
          const name = file.slice(0, -COMMENTS_EXT.length);
          clearTimeout(timers.get(file));
          timers.set(
            file,
            setTimeout(() => {
              timers.delete(file);
              ws.comments.touched(name);
            }, 120),
          );
          return;
        }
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
  };
  watchModels();

  return {
    ...web,
    viewers: () => hub.size,
    link: (model, focus) => {
      const u = new URL(web.url);
      if (model) u.searchParams.set("model", model);
      if (focus?.length) u.searchParams.set("focus", focus.join(","));
      return u.toString();
    },
    close: async () => {
      unsubscribe();
      stopComments();
      if (advertised) await closeRoom(ws, roomToken).catch(() => undefined);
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
export interface ViewLink {
  link(model?: string, focus?: readonly string[]): string;
  /** Open views, when this process can count them. */
  viewers(): number | undefined;
}

export const liveTools = (ui: () => ViewLink | undefined): ToolSpec[] => [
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
      const viewers = ui()?.viewers();
      const where = ui() ? ` ${ui()!.link(model)}` : "";
      if (ids.length === 0) return { text: "cleared" };
      if (viewers === undefined) return { text: `highlighted ${ids.length} in the shared view${where}` };
      return { text: `highlighted ${ids.length} in ${viewers} open view${viewers === 1 ? "" : "s"}${viewers ? "" : `; none open, the user can open${where || " the view"}`}` };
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
