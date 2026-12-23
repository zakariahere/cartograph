import { ReactFlowProvider } from "@xyflow/react";
import type React from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityEntry, ElementView, ModelView, PageOp, PeerState, Presence, ThreadView, WorkspaceInfo } from "../src/protocol.ts";
import { api, useLive } from "./api.ts";
import { Canvas, type CanvasEditing, type Mark, type Selection } from "./canvas.tsx";
import { ClaudeDock, agentName, claudeJustWrote, claudeStore, loadClaude, useClaude } from "./claude.tsx";
import { Facepile, LaserIcon, NameDialog, isDetached } from "./collab.tsx";
import { type Candidate, History, addElement, addGroup, anyOf, candidates, groupBusy, inverse, linkOps, missingPartners, moveOps, removeOps, slug } from "./editing.ts";
import { type Direction, type Layout, layoutFor, withoutLayers } from "./layout.ts";
import { ConnectMenu, DRAG_TYPE, NamePrompt, Palette, type Picked, decodePick } from "./palette.tsx";
import { SignalPaths, ZBMonogram } from "./brand/identity.tsx";
import { type CommentApi, type EditApi, Inspector, Overview, Sidebar, type Tab } from "./panels.tsx";
import { SideIcon, useSide } from "./sides.tsx";
import { type Identity, laserStore, loadIdentity, peerStore, room, saveIdentity, usePeerMeta } from "./presence.ts";
import { type Sketch, liveCalls, noSketch, sketchOf } from "./sketch.ts";

const AGENT_COLOR = "#315cfd";
/** Authors in the log that are no one in the room: the first import, and edits made outside Cartograph. */
const SYSTEM_AUTHORS = new Set(["import", "external"]);

type Theme = "light" | "dark";

/** A floating card on the stage: a name for something just dropped, or which edge kind to draw. */
type Pop =
  | { type: "name"; x: number; y: number; title: string; placeholder: string; done: (name: string) => Promise<string | undefined> }
  | { type: "connect"; x: number; y: number; list: readonly Candidate[]; flipped: boolean };

const params = new URLSearchParams(location.search);
const initialTheme = (): Theme =>
  (localStorage.getItem("cartograph.theme") as Theme | null) ?? (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

/** Ids that light up for a while, then fade: changes flash, presence pulses. */
const useTimedSet = () => {
  const [ids, setIds] = useState<ReadonlySet<string>>(new Set());
  const timer = useRef<number | undefined>(undefined);
  const show = useCallback((list: readonly string[], ms: number) => {
    window.clearTimeout(timer.current);
    setIds(new Set(list));
    if (list.length) timer.current = window.setTimeout(() => setIds(new Set()), ms);
  }, []);
  return [ids, show] as const;
};

export const App = () => {
  const [ws, setWs] = useState<WorkspaceInfo>();
  const [name, setName] = useState<string | undefined>(params.get("model") ?? undefined);
  const [model, setModel] = useState<ModelView>();
  const [activity, setActivity] = useState<readonly ActivityEntry[]>([]);
  const [lay, setLay] = useState<Layout>();
  const [scope, setScope] = useState<string | undefined>(params.get("scope") ?? undefined);
  const focusIds = params.get("focus")?.split(",").filter(Boolean) ?? [];
  const [selection, setSelection] = useState<Selection>(focusIds.length === 1 ? { type: "element", id: focusIds[0]! } : null);
  const [tab, setTab] = useState<Tab>("findings");
  const [spot, setSpot] = useState<{ key: string; ids: ReadonlySet<string> }>();
  const [overlaysOn, setOverlaysOn] = useState(localStorage.getItem("cartograph.overlays") !== "off");
  // add-ons whose kinds the map leaves out, e.g. the physical layers to read the logical design alone
  const [hidden, setHidden] = useState<ReadonlySet<string>>(new Set((params.get("hide") ?? "").split(",").filter(Boolean)));
  const [flashing, flash] = useTimedSet();
  const [pointed, point] = useTimedSet();
  const [pointer, setPointer] = useState<{ by: string; ids: readonly string[] }>();
  const [fitRequest, setFitRequest] = useState({ n: 0, ids: focusIds as readonly string[] });
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<string>();
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [railOpen, toggleRail] = useSide("rail");
  const [panelOpen, togglePanel] = useSide("panel");
  const [query, setQuery] = useState("");
  const [dir, setDir] = useState<Direction | "auto">((localStorage.getItem("cartograph.direction") as Direction | null) ?? "auto");
  const stageRef = useRef<HTMLElement>(null);
  const [now, setNow] = useState(Date.now());
  const searchRef = useRef<HTMLInputElement>(null);
  const claudeRef = useRef<HTMLTextAreaElement>(null);
  const [dockH, setDockH] = useState(0);

  // ---- the room
  const [me, setMe] = useState<Identity & { known?: boolean }>(loadIdentity);
  const [asking, setAsking] = useState(!me.known);
  const meRef = useRef(me);
  meRef.current = me;
  const meta = usePeerMeta();
  const [following, setFollowing] = useState<string>();
  const [laser, setLaser] = useState(false);
  const [threads, setThreads] = useState<readonly ThreadView[]>([]);
  const [override, setOverride] = useState<Record<string, string>>({});
  const [ghosts, setGhosts] = useState<Record<string, PeerState>>({});
  const viewRef = useRef<{ x: number; y: number; zoom: number } | undefined>(undefined);

  // ---- hand editing: this tab's own history, a floating card, a passing word
  const hist = useRef(new History());
  const [, setHistTick] = useState(0);
  const [pop, setPop] = useState<Pop>();
  const [notice, setNotice] = useState<string>();
  /** Asking for the name of a new model. */
  const [naming, setNaming] = useState(false);
  const modelRef = useRef(model);
  modelRef.current = model;
  /** Shown once the layout has it: something just added, to bring into view. */
  const pendingFocus = useRef<string | undefined>(undefined);

  const fit = useCallback((ids: readonly string[] = []) => setFitRequest((f) => ({ n: f.n + 1, ids })), []);

  useEffect(() => {
    document.documentElement.dataset.brandTheme = theme;
  }, [theme]);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
  }, []);

  // Claude's conversation so far: a page that opens mid-run sees it, and what it is drawing
  useEffect(() => {
    void loadClaude().catch(() => undefined);
  }, []);

  // workspace, then the model named in the URL or the first one
  useEffect(() => {
    api
      .workspace()
      .then((w) => {
        setWs(w);
        setName((n) => (n && w.models.includes(n) ? n : w.models[0]));
      })
      .catch((e) => setError(String(e.message ?? e)));
  }, []);

  const reloadComments = useCallback(async (n: string) => {
    try {
      setThreads(await api.comments(n));
    } catch {
      // comments are a side panel: a failed fetch must not blank the map
    }
  }, []);

  const reload = useCallback(async (n: string) => {
    try {
      const [m, a] = await Promise.all([api.model(n), api.activity(n), reloadComments(n)]);
      setModel(m);
      setActivity(a);
      setError(undefined);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  }, [reloadComments]);

  useEffect(() => {
    if (name) void reload(name);
  }, [name, reload]);

  // ---- tell the room where this tab is
  const selectionIds = selection ? [selection.id] : [];
  useEffect(() => {
    room.patch({ model: name ?? null });
  }, [name]);
  useEffect(() => {
    room.patch({ selection: selectionIds });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection?.id]);
  useEffect(() => {
    room.patch({ following: following ?? null });
  }, [following]);

  const sayWhoIAm = useCallback(() => {
    room.patch({
      name: meRef.current.name,
      color: meRef.current.color,
      model: name ?? null,
      selection: selectionIds,
      following: following ?? null,
      ...(viewRef.current ? { view: viewRef.current } : {}),
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [name, selection?.id, following]);

  // what the map draws: the model, with or without the add-ons' overlay badges
  const drawn = useMemo(() => {
    if (!model) return model;
    return withoutLayers(overlaysOn ? model : { ...model, overlays: [] }, hidden);
  }, [model, overlaysOn, hidden]);
  // what Claude is writing right now, drawn into the model: sketches, names typing in, arrows
  const claude = useClaude();
  const sketch = useMemo<Sketch | undefined>(() => {
    if (!drawn || !model) return undefined;
    const calls = liveCalls(claude.turns[claude.turns.length - 1], model.name, model.version, Date.now());
    return calls.length ? sketchOf(drawn, calls) : noSketch(drawn);
  }, [drawn, model, claude]);
  const sketchRef = useRef(sketch);
  sketchRef.current = sketch;
  // the layout moves only when the structure does: a name typing in does not reflow the map
  const layoutSource = useMemo(() => sketchRef.current?.model, [sketch?.sig, drawn]); // eslint-disable-line react-hooks/exhaustive-deps

  const toggleLayer = (addon: string) =>
    setHidden((h) => {
      const next = new Set(h);
      if (!next.delete(addon)) next.add(addon);
      return next;
    });

  // a scorecard in the spotlight follows the model: it goes when its flow does
  useEffect(() => {
    if (!spot || !model) return;
    const [addon, id] = spot.key.split("/");
    const card = model.overlays.find((o) => o.addon === addon)?.scorecards.find((c) => c.id === id);
    setSpot(card ? { key: spot.key, ids: new Set(card.subjects) } : undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model]);

  // layout follows the model, the scope and the direction; the viewport refits only when those last two change
  const layoutKey = useRef("");
  useEffect(() => {
    if (!model || !layoutSource) return;
    let live = true;
    const st = stageRef.current;
    layoutFor(layoutSource, scope, dir, { w: st?.clientWidth ?? 1000, h: st?.clientHeight ?? 700 })
      .then((l) => {
        if (!live) return;
        setLay(l);
        const key = `${model.name}|${scope ?? ""}|${dir}|${[...hidden].sort().join(",")}`;
        if (key !== layoutKey.current) {
          layoutKey.current = key;
          fit(fitRequest.n === 0 ? fitRequest.ids : []);
        } else if (pendingFocus.current && l.elements.some((p) => p.el.id === pendingFocus.current)) {
          fit([pendingFocus.current]);
          pendingFocus.current = undefined;
        }
      })
      .catch((e) => setError(`layout failed: ${(e as Error).message}`));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutSource, scope, dir]);

  const chooseDir = (d: Direction | "auto") => {
    if (d === "auto") localStorage.removeItem("cartograph.direction");
    else localStorage.setItem("cartograph.direction", d);
    setDir(d);
  };

  // keep the URL shareable: model, scope, selection
  useEffect(() => {
    const p = new URLSearchParams();
    if (name) p.set("model", name);
    if (scope) p.set("scope", scope);
    if (hidden.size) p.set("hide", [...hidden].sort().join(","));
    if (selection?.type === "element") p.set("focus", selection.id);
    history.replaceState(null, "", `${location.pathname}${p.size ? `?${p}` : ""}`);
  }, [name, scope, selection, hidden]);

  const onPresence = useCallback(
    (p: Presence) => {
      switch (p.type) {
        case "state":
          if (p.peer !== room.peer) peerStore.set(p.peer, p.state);
          return;
        case "leave":
          peerStore.remove(p.peer);
          setFollowing((f) => (f === p.peer ? undefined : f));
          return;
        case "laser":
          if (p.model === name && p.peer !== room.peer) laserStore.add(p.peer, peerStore.peers()[p.peer]?.color ?? AGENT_COLOR, p.points);
          return;
        case "highlight": {
          if (p.model !== name) return;
          point(p.ids, 9000);
          const agent = peerStore.peers()[`agent:${p.by}`]?.name ?? (p.by === "claude" ? "Claude" : p.by);
          setPointer(p.ids.length ? { by: agent, ids: p.ids } : undefined);
          if (p.ids.length) fit(p.ids);
          return;
        }
      }
    },
    [name, point, fit],
  );

  /**
   * An agent's transaction arrives whole (an MCP server never sees a tool call's arguments stream in),
   * so the page replays it: the agent's cursor visits each thing the change touched, in log order,
   * and each one lights up as the cursor gets there.
   */
  const replayTimers = useRef<number[]>([]);
  const replay = useCallback(
    (author: string, ids: readonly string[]) => {
      const peer = `agent:${author}`;
      const steps = [...new Set(ids)].slice(0, 24);
      if (!steps.length) return;
      if (!peerStore.peers()[peer])
        setGhosts((g) => ({ ...g, [peer]: { name: author === "claude" ? "Claude" : author, color: AGENT_COLOR, agent: true, model: name ?? "", doing: "editing" } }));
      replayTimers.current.forEach((t) => window.clearTimeout(t));
      replayTimers.current = steps.map((id, i) =>
        window.setTimeout(() => {
          setOverride((o) => ({ ...o, [peer]: id }));
          flash(steps.slice(0, i + 1), 2600);
        }, i * 280),
      );
      replayTimers.current.push(
        window.setTimeout(
          () => {
            setOverride(({ [peer]: _, ...o }) => o);
            setGhosts(({ [peer]: _, ...g }) => g);
            flash(ids, 1800);
          },
          steps.length * 280 + 1400,
        ),
      );
    },
    [name, flash],
  );

  const connection = useLive(
    {
      onChange: (e) => {
        setWs((w) => (w && !w.models.includes(e.model) ? { ...w, models: [...w.models, e.model].sort() } : w));
        // the first model of a workspace, written while this page watched: open it
        if (!name) setName(e.model);
        if (e.model !== name) return;
        setProblem(undefined);
        void reload(e.model);
        const people = new Set(Object.values(peerStore.meta()).filter((p) => !p.agent).map((p) => p.name));
        people.add(meRef.current.name);
        // what Claude wrote in this room was drawn as it was written: it just solidifies, no replay
        const live = claudeJustWrote();
        const byAgent = e.entries.filter((x) => !SYSTEM_AUTHORS.has(x.author) && !people.has(x.author) && !live);
        const rest = e.entries.filter((x) => !byAgent.includes(x));
        if (rest.length) flash(rest.flatMap((x) => x.touched), 2600);
        // oldest first: the replay follows the order Claude wrote in
        for (const author of new Set(byAgent.map((x) => x.author)))
          replay(
            author,
            [...byAgent]
              .filter((x) => x.author === author)
              .reverse()
              .flatMap((x) => x.touched),
          );
      },
      onProblem: (e) => e.model === name && setProblem(e.message),
      onPresence,
      onReconnect: () => {
        void loadClaude().catch(() => undefined);
        if (name) void reload(name);
      },
      onHello: (peer, token) => {
        room.joined(peer, token);
        sayWhoIAm();
      },
      onPeers: (peers) => {
        const { [room.peer]: _, ...others } = peers;
        peerStore.reset(others);
      },
      onComments: (m) => m === name && void reloadComments(m),
      onClaude: (e) => claudeStore.apply(e),
    },
    () => meRef.current,
  );

  const [wasLive, setWasLive] = useState(false);
  useEffect(() => {
    if (connection === "live") setWasLive(true);
  }, [connection]);

  useEffect(() => {
    if (!pointer) return;
    const t = window.setTimeout(() => setPointer(undefined), 9000);
    return () => window.clearTimeout(t);
  }, [pointer]);

  // the keyboard handler is bound once: it reaches the latest actions through this ref
  const keys = useRef({ undo: () => {}, redo: () => {}, del: () => {}, rail: () => {}, panel: () => {} });
  // keyboard: / or Ctrl+K to search, L for the laser, [ and ] to fold the side panels, Esc to clear (and stop following, and put the laser away),
  // Ctrl+Z and Ctrl+Shift+Z (or Ctrl+Y) for this tab's own edits, Delete for the selection
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName;
      const typing = tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
      const mod = e.ctrlKey || e.metaKey;
      if (!typing && mod && !e.altKey && (e.key.toLowerCase() === "z" || e.key.toLowerCase() === "y")) {
        e.preventDefault();
        if (e.key.toLowerCase() === "y" || e.shiftKey) keys.current.redo();
        else keys.current.undo();
      } else if (!typing && (e.key === "Delete" || e.key === "Backspace") && !mod) {
        e.preventDefault();
        keys.current.del();
      } else if ((e.key === "/" && !typing) || (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key.toLowerCase() === "l" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        setLaser((l) => !l);
      } else if ((e.key === "[" || e.key === "]") && !typing && !mod && !e.altKey) {
        e.preventDefault();
        keys.current[e.key === "[" ? "rail" : "panel"]();
      } else if (e.key.toLowerCase() === "c" && !typing && !e.ctrlKey && !e.metaKey && !e.altKey && claudeRef.current) {
        e.preventDefault();
        claudeRef.current.focus();
      } else if (e.key === "Escape") {
        if (typing) (e.target as HTMLInputElement).blur();
        setQuery("");
        setSelection(null);
        setSpot(undefined);
        setFollowing(undefined);
        setLaser(false);
        setPop(undefined);
        setNaming(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const select = useCallback(
    (s: Selection) => {
      setSelection(s);
      if (!s || !model) return;
      // selecting something the scope hides widens the view to the whole model
      if (s.type === "element" && scope) {
        const el = model.elements.find((e) => e.id === s.id);
        const visible = lay?.elements.some((p) => p.el.id === s.id);
        if (el && !visible) setScope(undefined);
      }
    },
    [model, scope, lay],
  );

  // ---- follow mode
  const target = following ? meta[following] : undefined;
  useEffect(() => {
    if (following && !target) setFollowing(undefined);
  }, [following, target]);
  useEffect(() => {
    if (target?.model && target.model !== name && ws?.models.includes(target.model)) {
      setName(target.model);
      setScope(undefined);
    }
  }, [target?.model, name, ws]);
  // an agent has no viewport: following it means keeping what it touches in view
  // Claude's sketches enter the layout a moment after its selection names them: fit what is there
  const agentSel = target?.agent ? (target.selection ?? []).join(",") : "";
  useEffect(() => {
    if (!agentSel || target?.model !== name || !lay) return;
    const placed = new Set([...lay.elements.map((p) => p.el.id), ...lay.groups.map((g) => g.id), ...lay.edges.map((e) => e.edge.id)]);
    const ids = agentSel.split(",").filter((id) => placed.has(id));
    if (ids.length) fit(ids);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentSel, lay]);

  /** This tab asked Claude something: follow it, so what it draws stays in view. Panning stops that. */
  const followClaude = useCallback(() => {
    const attempt = (n: number) => {
      const agent = Object.entries(peerStore.peers()).find(([, p]) => p.agent && p.doing)?.[0];
      if (agent) setFollowing(agent);
      else if (n < 15) window.setTimeout(() => attempt(n + 1), 100);
    };
    attempt(0);
  }, []);
  const followView = target && !target.agent && target.model === name && target.view ? target.view : undefined;

  // ---- what others have selected, and the open threads, drawn on the map
  const marks = useMemo(() => {
    const m = new Map<string, Mark[]>();
    for (const p of Object.values(meta)) {
      if (p.model !== name) continue;
      for (const id of p.selection ?? []) m.set(id, [...(m.get(id) ?? []), { name: p.name, color: p.color, editing: p.editing?.id === id, ...(p.agent ? { agent: true } : {}) }]);
    }
    return m;
  }, [meta, name]);
  const pins = useMemo(() => {
    const m = new Map<string, number>();
    if (!model) return m;
    for (const t of threads) if (!t.resolved && t.on && !isDetached(t, model)) m.set(t.on, (m.get(t.on) ?? 0) + 1);
    return m;
  }, [threads, model]);

  const err = (r: { ok: boolean; body: { error?: string; errors?: string[] } }) => (r.ok ? undefined : (r.body.errors?.join("; ") ?? r.body.error ?? "refused"));
  const comments: CommentApi = {
    threads,
    now,
    colorOf: (who) => (who === me.name ? me.color : Object.values(meta).find((p) => !p.agent && p.name === who)?.color),
    add: async (text, on) => err(await room.comment(name!, text, on)),
    reply: async (thread, text) => err(await room.reply(name!, thread, text)),
    resolve: (thread, resolved) => void room.resolve(name!, thread, resolved),
    go: (id) => {
      const isEdge = model?.edges.some((e) => e.id === id);
      const isGroup = model?.groups.some((g) => g.id === id);
      select({ type: isEdge ? "edge" : isGroup ? "group" : "element", id });
      fit([id]);
    },
  };
  const say = useCallback((text: string) => setNotice(text), []);
  useEffect(() => {
    if (!notice) return;
    const t = window.setTimeout(() => setNotice(undefined), 6000);
    return () => window.clearTimeout(t);
  }, [notice]);
  // an undo never reaches into another model
  useEffect(() => {
    hist.current.clear();
    setHistTick((n) => n + 1);
    setPop(undefined);
  }, [name]);

  const nameOf = (id: string) => modelRef.current?.elements.find((e) => e.id === id)?.name ?? modelRef.current?.groups.find((g) => g.id === id)?.name ?? id;

  /** Sends ops against the version on screen. Answers with what to tell the person, or nothing when it went in. */
  const send = async (ops: readonly PageOp[]): Promise<string | undefined> => {
    const m = modelRef.current;
    if (!m || !name) return "no model";
    const r = await room.ops(name, m.version, [...ops]);
    if (r.status === 409) {
      await reload(name);
      return "someone changed the model meanwhile: here is the latest, try again";
    }
    if (!r.ok) return err(r);
    await reload(name);
    return undefined;
  };

  /** One gesture, one transaction, one undo step. */
  const apply = async (label: string, ops: readonly PageOp[]): Promise<string | undefined> => {
    const m = modelRef.current;
    if (!m || !name || ops.length === 0) return undefined;
    const backward = inverse(m, ops);
    const e = await send(ops);
    if (!e) {
      hist.current.record({ model: name, label, forward: ops, backward });
      setHistTick((n) => n + 1);
    }
    return e;
  };

  const undo = async () => {
    const s = name ? hist.current.peekUndo(name) : undefined;
    if (!s) return;
    const e = await send(s.backward);
    if (e?.startsWith("someone changed")) return say("The model moved on meanwhile: press Ctrl+Z again to undo on top of the latest.");
    if (e) {
      hist.current.dropUndo();
      say(`Cannot undo “${s.label}”: ${e}`);
    } else {
      hist.current.undid();
      say(`Undone: ${s.label}`);
    }
    setHistTick((n) => n + 1);
  };

  const redo = async () => {
    const s = name ? hist.current.peekRedo(name) : undefined;
    if (!s) return;
    const e = await send(s.forward);
    if (e?.startsWith("someone changed")) return say("The model moved on meanwhile: press Ctrl+Shift+Z again to redo on top of the latest.");
    if (e) {
      hist.current.dropRedo();
      say(`Cannot redo “${s.label}”: ${e}`);
    } else hist.current.redid();
    setHistTick((n) => n + 1);
  };

  const remove = async (s: NonNullable<Selection>): Promise<string | undefined> => {
    const m = modelRef.current;
    if (!m) return "no model";
    if (s.type === "group") {
      const busy = groupBusy(m, s.id);
      if (busy) return `${nameOf(s.id)} cannot go: ${busy}`;
    }
    const edge = s.type === "edge" ? m.edges.find((e) => e.id === s.id) : undefined;
    const label = edge ? `Delete ${nameOf(edge.from)} → ${nameOf(edge.to)}` : `Delete ${nameOf(s.id)}`;
    const e = await apply(label, removeOps(m, s.id));
    if (!e) setSelection(null);
    return e;
  };

  /** Where a click on the palette adds: the group selected, the group of the element selected, or the scope. */
  const contextGroup = (): string | undefined => {
    const m = modelRef.current;
    if (selection?.type === "group") return selection.id;
    if (selection?.type === "element") return m?.elements.find((e) => e.id === selection.id)?.group;
    return scope;
  };

  const startAdd = (pick: Picked, at: { x: number; y: number }, group?: string) => {
    const m = modelRef.current;
    if (!m) return;
    const where = group ? ` in ${nameOf(group)}` : "";
    if (pick.type === "group") {
      setPop({
        type: "name",
        ...at,
        title: `New group${where}`,
        placeholder: "e.g. Payments team",
        done: async (n) => {
          const { id, ops } = addGroup(modelRef.current ?? m, n, group);
          const e = await apply(`Add group ${n}`, ops);
          if (!e) (setPop(undefined), setSelection({ type: "group", id }));
          return e;
        },
      });
      return;
    }
    const kind = m.kinds[pick.item.kind];
    // adding to a hidden layer shows it: nobody adds what they cannot see
    if (kind && hidden.has(kind.addon)) toggleLayer(kind.addon);
    setPop({
      type: "name",
      ...at,
      title: `New ${pick.item.label}${where}`,
      placeholder: "Name",
      done: async (n) => {
        const { id, ops } = addElement(modelRef.current ?? m, pick.item, n, group);
        const e = await apply(`Add ${n}`, ops);
        if (!e) {
          setPop(undefined);
          pendingFocus.current = id;
          setSelection({ type: "element", id });
        }
        return e;
      },
    });
  };

  const connect = async (c: Candidate, flipped: boolean) => {
    setPop(undefined);
    const e = await apply(`Connect ${c.sentence}`, linkOps(c));
    say(e ?? (flipped ? `Connected the other way round: ${c.sentence}` : `Connected: ${c.sentence}`));
  };

  const editing: CanvasEditing = {
    onDrop: startAdd,
    lonely: (id) => {
      const m = modelRef.current;
      if (!m) return undefined;
      const want = missingPartners(m, id);
      if (!want.length) return undefined;
      const label = m.kinds[m.elements.find((e) => e.id === id)?.kind ?? ""]?.label ?? "element";
      return `Nothing on this map can connect to a ${label} yet: it connects to ${anyOf(want)}. Add one from the palette first.`;
    },
    onLonely: say,
    targets: (from) => {
      const m = modelRef.current;
      const ok = new Set<string>();
      if (m) for (const e of m.elements) if (e.id !== from && candidates(m, from, e.id).list.length > 0) ok.add(e.id);
      return ok;
    },
    onConnect: (from, to, at) => {
      const m = modelRef.current;
      if (!m) return;
      const { list, flipped } = candidates(m, from, to);
      if (list.length === 0) {
        const kindOf = (id: string) => m.kinds[m.elements.find((e) => e.id === id)?.kind ?? ""]?.label ?? "element";
        const linked = m.edges.some((e) => (e.from === from && e.to === to) || (e.from === to && e.to === from));
        return say(
          linked
            ? `${nameOf(from)} and ${nameOf(to)} are already connected in every way the add-ons allow.`
            : `No connection joins a ${kindOf(from)} and a ${kindOf(to)}: none of the enabled add-ons declares one.`,
        );
      }
      if (list.length === 1) return void connect(list[0]!, flipped);
      setPop({ type: "connect", ...at, list, flipped });
    },
  };

  const edit: EditApi = {
    save: (id, key, value) => {
      const op: PageOp = key === "name" ? { op: "rename", id, name: String(value) } : { op: "set", id, key, value };
      return apply(key === "name" ? `Rename ${nameOf(id)} to ${value}` : `Set ${key} on ${nameOf(id)}`, [op]);
    },
    remove,
    move: (id, group) => {
      const m = modelRef.current;
      if (!m) return Promise.resolve("no model");
      return apply(group ? `Move ${nameOf(id)} to ${nameOf(group)}` : `Take ${nameOf(id)} out of its group`, moveOps(m, id, group));
    },
    focus: (id, key) => room.patch({ editing: key ? { id, key } : null }),
    editors: (id, key) =>
      Object.values(meta)
        .filter((p) => p.model === name && p.editing?.id === id && p.editing.key === key)
        .map((p) => ({ name: p.name, color: p.color })),
  };

  keys.current = {
    undo: () => void undo(),
    redo: () => void redo(),
    del: () => {
      if (selection) void remove(selection).then((e) => e && say(e));
    },
    rail: toggleRail,
    panel: togglePanel,
  };
  const undoStep = name ? hist.current.peekUndo(name) : undefined;
  const redoStep = name ? hist.current.peekRedo(name) : undefined;
  const stageBox = () => stageRef.current?.getBoundingClientRect();

  const join = (id: Identity) => {
    saveIdentity(id);
    setMe({ ...id, known: true });
    setAsking(false);
    room.patch({ name: id.name, color: id.color });
  };

  const openModel = (n: string) => {
    setName(n);
    setScope(undefined);
    setSelection(null);
    // following someone means being where they are, and they are in the other model
    setFollowing(undefined);
  };

  const createModel = async (typed: string): Promise<string | undefined> => {
    const id = slug(typed, "");
    if (!id) return "a letter from a to z or a digit, please: the file name is made from it";
    const e = err(await room.create(id));
    if (e) return e;
    setWs((w) => (w && !w.models.includes(id) ? { ...w, models: [...w.models, id].sort() } : w));
    openModel(id);
    setNaming(false);
    return undefined;
  };

  const goTo = (el: ElementView) => {
    select({ type: "element", id: el.id });
    setQuery("");
    fit([el.id]);
  };

  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q || !model) return [];
    return model.elements
      .filter((e) => e.id.toLowerCase().includes(q) || e.name.toLowerCase().includes(q) || e.kind.toLowerCase().includes(q))
      .slice(0, 8);
  }, [query, model]);

  const counts = model
    ? { error: model.findings.filter((f) => f.severity === "error").length, warn: model.findings.filter((f) => f.severity === "warn").length }
    : { error: 0, warn: 0 };
  const scopeName = scope ? (model?.groups.find((g) => g.id === scope)?.name ?? scope) : undefined;

  return (
    <div className="app">
      <header className="masthead cg-masthead">
        <div className="masthead__brand">
          <a className="masthead__mark" href="/" aria-label="Cartograph home">
            <ZBMonogram size={44} />
          </a>
          <span className="masthead__id">
            Cartograph
            <b className="cg-crumbs">
              {ws && ws.models.length > 1 ? (
                <select
                  className="cg-model-pick"
                  value={name}
                  aria-label="Model"
                  onChange={(e) => openModel(e.target.value)}
                >
                  {ws.models.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              ) : (
                <span>{name ?? (ws ? "No model yet" : "…")}</span>
              )}
              {model && <span className="cg-ver">v{model.version}</span>}
              {ws && (
                <button className="cg-new-model" aria-label="New model" aria-expanded={naming} title="New model" onClick={() => setNaming(true)}>
                  <PlusIcon />
                </button>
              )}
            </b>
          </span>
          {naming && (
            <NamePrompt
              x={0}
              y={52}
              title="New model"
              placeholder="Order flow"
              hint={(v) => (slug(v, "") ? `Enter to create ${slug(v, "")}` : "Enter to create, Esc to cancel")}
              onDone={createModel}
              onCancel={() => setNaming(false)}
            />
          )}
        </div>
        <div className="cg-search">
          <input
            ref={searchRef}
            className="bk-field__control"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && matches[0] && goTo(matches[0])}
            placeholder="Find an element"
            aria-label="Find an element"
          />
          <kbd>/</kbd>
          {matches.length > 0 && (
            <ul className="cg-search__results" data-brand-theme={theme}>
              {matches.map((m) => (
                <li key={m.id}>
                  <button onClick={() => goTo(m)}>
                    <span className="cg-swatch" style={{ background: model?.kinds[m.kind]?.stroke }} />
                    <span>{m.name}</span>
                    <span className="cg-search__kind">{model?.kinds[m.kind]?.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="masthead__right">
          {counts.error > 0 && (
            <button className="bk-badge bk-badge--danger" onClick={() => (setSelection(null), setTab("findings"), panelOpen || togglePanel())}>
              <span className="bk-badge__dot" />
              {counts.error} {counts.error === 1 ? "error" : "errors"}
            </button>
          )}
          {counts.warn > 0 && (
            <button className="bk-badge bk-badge--warning" onClick={() => (setSelection(null), setTab("findings"), panelOpen || togglePanel())}>
              <span className="bk-badge__dot" />
              {counts.warn} {counts.warn === 1 ? "warning" : "warnings"}
            </button>
          )}
          <Facepile me={me} meta={meta} {...(following ? { following } : {})} onFollow={setFollowing} onMe={() => setAsking(true)} {...(name ? { model: name } : {})} />
          <button
            className={`cg-icon-btn cg-laser-btn${laser ? " is-on" : ""}`}
            aria-pressed={laser}
            onClick={() => setLaser((l) => !l)}
            title={laser ? "Laser on: everyone sees your trail. L or Esc to put it away" : "Laser pointer (L): a fading trail everyone in the room sees"}
            style={{ "--peer": me.color } as React.CSSProperties}
          >
            <LaserIcon />
          </button>
          <span className={`cg-live cg-live--${connection}`} title={connection === "live" ? "This page follows the model as it changes" : "Reconnecting to Cartograph"}>
            <span className="live-dot" aria-hidden="true" />
            {connection === "live" ? "Live" : connection === "connecting" ? "Connecting" : "Offline"}
          </span>
          {model && (
            <span className="cg-sides" role="group" aria-label="Side panels">
              <button className="cg-icon-btn cg-side-btn--rail" aria-pressed={railOpen} onClick={toggleRail} title={`${railOpen ? "Hide" : "Show"} layers, groups and kinds ([)`}>
                <SideIcon side="rail" open={railOpen} />
              </button>
              <button
                className={`cg-icon-btn${!panelOpen && selection ? " has-news" : ""}`}
                aria-pressed={panelOpen}
                onClick={togglePanel}
                title={`${panelOpen ? "Hide" : "Show"} ${selection ? "the inspector" : "findings, reviews and comments"} (])`}
              >
                <SideIcon side="panel" open={panelOpen} />
              </button>
            </span>
          )}
          <button
            className="cg-icon-btn"
            onClick={() => {
              const next = theme === "dark" ? "light" : "dark";
              localStorage.setItem("cartograph.theme", next);
              setTheme(next);
            }}
            aria-label={theme === "dark" ? "Use the light theme" : "Use the dark theme"}
            title={theme === "dark" ? "Light theme" : "Dark theme"}
          >
            {theme === "dark" ? <SunIcon /> : <MoonIcon />}
          </button>
        </div>
      </header>

      {connection !== "live" && wasLive && model && (
        <p className="bk-callout bk-callout--mute cg-banner">Cartograph stopped answering. You are looking at v{model.version}; the page catches up as soon as it is back.</p>
      )}
      {problem && <p className="bk-callout bk-callout--danger cg-banner">{problem}. You are looking at the last version that parsed.</p>}
      {error && connection === "live" && <p className="bk-callout bk-callout--danger cg-banner">{error}</p>}

      <main className={`body${model ? "" : " body--bare"}${railOpen ? "" : " is-rail-folded"}${panelOpen ? "" : " is-panel-folded"}`}>
        {model ? (
          <Sidebar model={model} hidden={hidden} onLayer={toggleLayer} scope={scope} onScope={(g) => (setScope(g), g && setSelection(null))} onSelect={select} selection={selection} />
        ) : (
          <aside className="sidebar" />
        )}
        <section
          className={`stage${target ? " is-following" : ""}`}
          ref={stageRef}
          style={target ? ({ "--peer": target.color } as React.CSSProperties) : undefined}
          // the map takes drops itself; an empty model has no map yet, so the stage does
          onDragOver={(e) => {
            if (model && e.dataTransfer.types.includes(DRAG_TYPE)) e.preventDefault();
          }}
          onDrop={(e) => {
            const pick = decodePick(e.dataTransfer.getData(DRAG_TYPE));
            const r = stageBox();
            if (pick && model) (e.preventDefault(), startAdd(pick, { x: e.clientX - (r?.left ?? 0), y: e.clientY - (r?.top ?? 0) }));
          }}
        >
          {target && (
            <div className="cg-following" role="status">
              Following <b>{target.name}</b>
              {target.agent ? ": the view keeps what it touches in sight" : ""}
              <button className="text-link" onClick={() => setFollowing(undefined)}>
                Stop
              </button>
            </div>
          )}
          {model && lay && sketch && sketch.model.elements.length > 0 && (
            <ReactFlowProvider>
              <Canvas
                model={sketch.model}
                sketch={sketch}
                insetBottom={dockH}
                {...(spot ? { spotlight: spot.ids } : {})}
                layout={lay}
                selection={selection}
                onSelect={select}
                onScope={(g) => (setScope(g), setSelection(null))}
                flashing={flashing}
                pointed={pointed}
                fitRequest={fitRequest}
                theme={theme}
                marks={marks}
                pins={pins}
                override={override}
                ghosts={ghosts}
                laser={laser}
                onPointer={(p) => room.patch({ cursor: p ? { x: Math.round(p.x), y: Math.round(p.y) } : null })}
                onLaser={(p) => {
                  laserStore.add("me", me.color, [[p.x, p.y]]);
                  if (name) room.laser(name, p.x, p.y);
                }}
                onView={(v) => {
                  viewRef.current = v;
                  room.patch({ view: v });
                }}
                onUserMove={() => setFollowing(undefined)}
                {...(followView ? { follow: followView } : {})}
                editing={editing}
              />
            </ReactFlowProvider>
          )}
          {model && model.elements.length === 0 && !(sketch && sketch.model.elements.length > 0) && (
            <div className="cg-island" data-brand-theme="dark">
              <SignalPaths pulse="loop" />
              <div className="cg-island__text">
                <h2>Nothing modelled yet</h2>
                <p>
                  Ask {agentName(claude)} below to model your design, for example “model our order flow on Kafka”, or drag something in from Add. Each element appears here the
                  moment it is written.
                </p>
              </div>
            </div>
          )}
          {ws && ws.models.length === 0 && (
            <div className="cg-island" data-brand-theme="dark">
              <SignalPaths pulse="loop" />
              <div className="cg-island__text">
                <h2>No model in this workspace</h2>
                <p>
                  Ask {agentName(claude)} to create one, or start with an empty one. It will be saved in <code className="bk-code">{ws.root}</code>.
                </p>
                <button className="btn btn--primary btn--sm" onClick={() => setNaming(true)}>
                  New model
                </button>
              </div>
            </div>
          )}
          {!model && !ws && !error && (
            <div className="cg-island" data-brand-theme="dark">
              <SignalPaths pulse="loop" />
            </div>
          )}
          {model && (
            <Palette
              model={model}
              hidden={hidden}
              onPick={(p) => {
                const r = stageBox();
                startAdd(p, { x: (r?.width ?? 600) / 2 - 150, y: 96 }, contextGroup());
              }}
              {...(undoStep ? { undo: undoStep.label } : {})}
              {...(redoStep ? { redo: redoStep.label } : {})}
              onUndo={() => void undo()}
              onRedo={() => void redo()}
            />
          )}
          {pop?.type === "name" && (
            <NamePrompt key={`${pop.title}${pop.x}${pop.y}`} x={pop.x} y={pop.y} title={pop.title} placeholder={pop.placeholder} {...(stageBox() ? { stage: stageBox()! } : {})} onDone={pop.done} onCancel={() => setPop(undefined)} />
          )}
          {pop?.type === "connect" && (
            <ConnectMenu x={pop.x} y={pop.y} list={pop.list} flipped={pop.flipped} {...(stageBox() ? { stage: stageBox()! } : {})} onPick={(c) => void connect(c, pop.flipped)} onCancel={() => setPop(undefined)} />
          )}
          {notice && (
            <div className="cg-notice" role="status" onClick={() => setNotice(undefined)}>
              {notice}
            </div>
          )}
          {pointer && (
            <div className="cg-pointer" role="status">
              <span className="live-dot live-dot--ice" aria-hidden="true" />
              <b>{pointer.by}</b> is pointing at {pointer.ids.map((id) => model?.elements.find((e) => e.id === id)?.name ?? id).join(", ")}
            </div>
          )}
          {lay && model && model.overlays.length > 0 && (
            <button
              className="bk-seg__btn cg-overlays"
              aria-pressed={overlaysOn}
              onClick={() => {
                localStorage.setItem("cartograph.overlays", overlaysOn ? "off" : "on");
                setOverlaysOn(!overlaysOn);
              }}
              title={`Show what ${model.overlays.map((o) => o.title.toLowerCase()).join(" and ")} say about each route`}
            >
              {model.overlays.map((o) => o.title).join(" · ")} badges
            </button>
          )}
          {lay && (
            <div className="bk-seg cg-dir" role="group" aria-label="Layout direction">
              {(["auto", "RIGHT", "DOWN"] as const).map((d) => (
                <button
                  key={d}
                  className="bk-seg__btn"
                  aria-pressed={dir === d}
                  onClick={() => chooseDir(d)}
                  title={d === "auto" ? `Picks the direction that fits your screen (now ${lay.direction === "RIGHT" ? "left to right" : "top to bottom"})` : d === "RIGHT" ? "Left to right" : "Top to bottom"}
                >
                  {d === "auto" ? "Fit" : d === "RIGHT" ? "Across" : "Down"}
                </button>
              ))}
            </div>
          )}
          {ws && (
            <ClaudeDock
              ref={claudeRef}
              {...(model ? { model } : {})}
              {...(name ? { modelName: name } : {})}
              selection={selectionIds}
              me={me.name}
              onGo={(id) => comments.go(id)}
              onAsked={followClaude}
              onHeight={setDockH}
            />
          )}
          {scopeName && (
            <div className="cg-scope">
              <span>
                <b>{scopeName}</b> and what it touches
              </span>
              <button className="text-link" onClick={() => setScope(undefined)}>
                Show the whole model
              </button>
            </div>
          )}
        </section>
        <aside className="panel">
          {model && selection ? (
            <Inspector
              model={model}
              selection={selection}
              onSelect={select}
              onScope={(g) => setScope(g)}
              onClose={() => setSelection(null)}
              edit={edit}
              comments={comments}
            />
          ) : model ? (
            <Overview
              model={model}
              comments={comments}
              activity={activity}
              tab={tab}
              onTab={(t) => (setTab(t), setSpot(undefined))}
              onSelect={select}
              onFlash={(ids) => (flash(ids, 2600), fit(ids))}
              {...(spot ? { spot: spot.key } : {})}
              onSpot={(addon, card) => {
                setSpot(card ? { key: `${addon}/${card.id}`, ids: new Set(card.subjects) } : undefined);
                if (card) fit(card.subjects.filter((s) => model.elements.some((e) => e.id === s)));
              }}
              now={now}
            />
          ) : null}
        </aside>
      </main>
      {asking && <NameDialog initial={me} onDone={join} {...(me.known ? { onCancel: () => setAsking(false) } : {})} />}
    </div>
  );
};

const PlusIcon = () => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
    <path d="M10 4v12M4 10h12" />
  </svg>
);

const SunIcon = () => (
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="10" cy="10" r="3.5" />
    <path d="M10 1.5v2M10 16.5v2M1.5 10h2M16.5 10h2M4 4l1.4 1.4M14.6 14.6 16 16M4 16l1.4-1.4M14.6 5.4 16 4" />
  </svg>
);

const MoonIcon = () => (
  <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
    <path d="M16.5 12.5A7 7 0 0 1 7.5 3.5a7 7 0 1 0 9 9Z" />
  </svg>
);
