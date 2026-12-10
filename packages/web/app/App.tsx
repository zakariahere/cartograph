import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityEntry, ElementView, ModelView, Presence, WorkspaceInfo } from "../src/protocol.ts";
import { api, useLive } from "./api.ts";
import { Canvas, type Selection } from "./canvas.tsx";
import { type Direction, type Layout, layoutFor } from "./layout.ts";
import { Inspector, Overview, Sidebar } from "./panels.tsx";

type Theme = "light" | "dark";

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
  const [tab, setTab] = useState<"findings" | "activity">("findings");
  const [flashing, flash] = useTimedSet();
  const [pointed, point] = useTimedSet();
  const [pointer, setPointer] = useState<{ by: string; ids: readonly string[] }>();
  const [fitRequest, setFitRequest] = useState({ n: 0, ids: focusIds as readonly string[] });
  const [problem, setProblem] = useState<string>();
  const [error, setError] = useState<string>();
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [query, setQuery] = useState("");
  const [dir, setDir] = useState<Direction | "auto">((localStorage.getItem("cartograph.direction") as Direction | null) ?? "auto");
  const stageRef = useRef<HTMLElement>(null);
  const [now, setNow] = useState(Date.now());
  const searchRef = useRef<HTMLInputElement>(null);

  const fit = useCallback((ids: readonly string[] = []) => setFitRequest((f) => ({ n: f.n + 1, ids })), []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);

  useEffect(() => {
    const t = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(t);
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

  const reload = useCallback(async (n: string) => {
    try {
      const [m, a] = await Promise.all([api.model(n), api.activity(n)]);
      setModel(m);
      setActivity(a);
      setError(undefined);
    } catch (e) {
      setError(String((e as Error).message ?? e));
    }
  }, []);

  useEffect(() => {
    if (name) void reload(name);
  }, [name, reload]);

  // layout follows the model, the scope and the direction; the viewport refits only when those last two change
  const layoutKey = useRef("");
  useEffect(() => {
    if (!model) return;
    let live = true;
    const st = stageRef.current;
    layoutFor(model, scope, dir, { w: st?.clientWidth ?? 1000, h: st?.clientHeight ?? 700 })
      .then((l) => {
        if (!live) return;
        setLay(l);
        const key = `${model.name}|${scope ?? ""}|${dir}`;
        if (key !== layoutKey.current) {
          layoutKey.current = key;
          fit(fitRequest.n === 0 ? fitRequest.ids : []);
        }
      })
      .catch((e) => setError(`layout failed: ${(e as Error).message}`));
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [model, scope, dir]);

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
    if (selection?.type === "element") p.set("focus", selection.id);
    history.replaceState(null, "", `${location.pathname}${p.size ? `?${p}` : ""}`);
  }, [name, scope, selection]);

  const onPresence = useCallback(
    (p: Presence) => {
      if (p.model !== name) return;
      switch (p.type) {
        case "highlight":
          point(p.ids, 9000);
          setPointer(p.ids.length ? { by: p.by, ids: p.ids } : undefined);
          if (p.ids.length) fit(p.ids);
          return;
        // cursor, laser, selection, follow: the channel carries them already; drawing them comes with multi-user sessions
        default:
          return;
      }
    },
    [name, point, fit],
  );

  const connection = useLive({
    onChange: (e) => {
      setWs((w) => (w && !w.models.includes(e.model) ? { ...w, models: [...w.models, e.model].sort() } : w));
      if (e.model !== name) return;
      setProblem(undefined);
      void reload(e.model);
      flash(
        e.entries.flatMap((x) => x.touched),
        2600,
      );
    },
    onProblem: (e) => e.model === name && setProblem(e.message),
    onPresence,
    onReconnect: () => name && void reload(name),
  });

  const [wasLive, setWasLive] = useState(false);
  useEffect(() => {
    if (connection === "live") setWasLive(true);
  }, [connection]);

  useEffect(() => {
    if (!pointer) return;
    const t = window.setTimeout(() => setPointer(undefined), 9000);
    return () => window.clearTimeout(t);
  }, [pointer]);

  // keyboard: / or Ctrl+K to search, Esc to clear
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.tagName === "INPUT";
      if ((e.key === "/" && !typing) || (e.key.toLowerCase() === "k" && (e.ctrlKey || e.metaKey))) {
        e.preventDefault();
        searchRef.current?.focus();
      } else if (e.key === "Escape") {
        if (typing) (e.target as HTMLInputElement).blur();
        setQuery("");
        setSelection(null);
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
      <header className="topbar">
        <a className="brand" href="/" aria-label="Cartograph">
          <Mark />
          <span className="brand__word">Cartograph</span>
        </a>
        <div className="crumbs">
          {ws && ws.models.length > 1 ? (
            <select className="model-pick" value={name} onChange={(e) => (setName(e.target.value), setScope(undefined), setSelection(null))}>
              {ws.models.map((m) => (
                <option key={m}>{m}</option>
              ))}
            </select>
          ) : (
            <span className="crumbs__model">{name ?? "…"}</span>
          )}
          {model && <span className="ver mono">v{model.version}</span>}
          {scopeName && (
            <>
              <span className="crumbs__sep">/</span>
              <span className="crumbs__scope">
                {scopeName}
                <button className="icon-btn" onClick={() => setScope(undefined)} aria-label="Show the whole model">
                  ×
                </button>
              </span>
            </>
          )}
        </div>
        <div className="search">
          <input
            ref={searchRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && matches[0] && goTo(matches[0])}
            placeholder="Find an element   /"
            aria-label="Find an element"
          />
          {matches.length > 0 && (
            <ul className="search__results">
              {matches.map((m) => (
                <li key={m.id}>
                  <button onClick={() => goTo(m)}>
                    <span className="swatch" style={{ background: model?.kinds[m.kind]?.stroke }} />
                    <span>{m.name}</span>
                    <span className="mono muted small">{model?.kinds[m.kind]?.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
        <div className="status">
          <button className="count sev-error" onClick={() => (setSelection(null), setTab("findings"))} title="Errors">
            <span className="dot sev-error" />
            {counts.error}
          </button>
          <button className="count sev-warn" onClick={() => (setSelection(null), setTab("findings"))} title="Warnings">
            <span className="dot sev-warn" />
            {counts.warn}
          </button>
          <span className={`live live-${connection}`} title={connection === "live" ? "Updates as the model changes" : "Reconnecting to Cartograph"}>
            <span className="live__dot" />
            {connection === "live" ? "live" : connection === "connecting" ? "connecting" : "offline"}
          </span>
          <button className="icon-btn" onClick={() => {
              const next = theme === "dark" ? "light" : "dark";
              localStorage.setItem("cartograph.theme", next);
              setTheme(next);
            }} aria-label="Switch theme" title="Switch theme">
            {theme === "dark" ? "☀" : "☾"}
          </button>
        </div>
      </header>

      {connection !== "live" && wasLive && model && (
        <div className="banner banner-quiet">Lost the connection to Cartograph. Showing v{model.version}; this page picks up again as soon as it is back.</div>
      )}
      {problem && <div className="banner banner-error">{problem}. Showing the last version that parsed.</div>}
      {error && connection === "live" && <div className="banner banner-error">{error}</div>}

      <main className="body">
        {model ? (
          <Sidebar model={model} scope={scope} onScope={(g) => (setScope(g), g && setSelection(null))} onSelect={select} selection={selection} />
        ) : (
          <aside className="sidebar" />
        )}
        <section className="stage" ref={stageRef}>
          {model && lay && model.elements.length > 0 && (
            <ReactFlowProvider>
              <Canvas
                model={model}
                layout={lay}
                selection={selection}
                onSelect={select}
                onScope={(g) => (setScope(g), setSelection(null))}
                flashing={flashing}
                pointed={pointed}
                fitRequest={fitRequest}
                theme={theme}
              />
            </ReactFlowProvider>
          )}
          {model && model.elements.length === 0 && (
            <div className="empty-stage">
              <h2>Nothing modelled yet</h2>
              <p>
                Ask Claude to model your design, for example: <em>“model our order flow on Kafka”</em>. It shows up here as it is written.
              </p>
            </div>
          )}
          {ws && ws.models.length === 0 && (
            <div className="empty-stage">
              <h2>No model in this workspace</h2>
              <p>
                Models live in <code>{ws.root}</code>. Ask Claude to create one.
              </p>
            </div>
          )}
          {pointer && (
            <div className="pointer-banner">
              <span className="who">{pointer.by}</span> is pointing at{" "}
              {pointer.ids.map((id) => model?.elements.find((e) => e.id === id)?.name ?? id).join(", ")}
            </div>
          )}
          {lay && (
            <div className="dir-switch" role="radiogroup" aria-label="Layout direction">
              {(["auto", "RIGHT", "DOWN"] as const).map((d) => (
                <button
                  key={d}
                  role="radio"
                  aria-checked={dir === d}
                  className={dir === d ? "is-active" : ""}
                  onClick={() => chooseDir(d)}
                  title={d === "auto" ? `Auto (now ${lay.direction === "RIGHT" ? "left to right" : "top to bottom"})` : d === "RIGHT" ? "Left to right" : "Top to bottom"}
                >
                  {d === "auto" ? "Auto" : d === "RIGHT" ? "→" : "↓"}
                </button>
              ))}
            </div>
          )}
          {scopeName && (
            <div className="scope-hint">
              Showing <strong>{scopeName}</strong> and its direct neighbours (faded).
            </div>
          )}
        </section>
        <aside className="panel">
          {model && selection ? (
            <Inspector model={model} selection={selection} onSelect={select} onScope={(g) => setScope(g)} onClose={() => setSelection(null)} />
          ) : model ? (
            <Overview model={model} activity={activity} tab={tab} onTab={setTab} onSelect={select} onFlash={(ids) => (flash(ids, 2600), fit(ids))} now={now} />
          ) : null}
        </aside>
      </main>
    </div>
  );
};

/** A Z drawn as one path through five stops: the zakaria.lu mark, reduced. */
const Mark = () => (
  <svg className="mark" viewBox="0 0 32 32" aria-hidden="true">
    <rect x="1" y="1" width="30" height="30" rx="7" className="mark__bg" />
    <path d="M9 10 H23 L9 22 H23" className="mark__z" />
    <circle cx="9" cy="10" r="2" className="mark__stop" />
    <circle cx="23" cy="22" r="2" className="mark__stop" />
  </svg>
);
