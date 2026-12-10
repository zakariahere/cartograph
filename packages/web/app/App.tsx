import { ReactFlowProvider } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityEntry, ElementView, ModelView, Presence, WorkspaceInfo } from "../src/protocol.ts";
import { api, useLive } from "./api.ts";
import { Canvas, type Selection } from "./canvas.tsx";
import { type Direction, type Layout, layoutFor, withoutLayers } from "./layout.ts";
import { SignalPaths, ZBMonogram } from "./brand/identity.tsx";
import { Inspector, Overview, Sidebar, type Tab } from "./panels.tsx";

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
  const [query, setQuery] = useState("");
  const [dir, setDir] = useState<Direction | "auto">((localStorage.getItem("cartograph.direction") as Direction | null) ?? "auto");
  const stageRef = useRef<HTMLElement>(null);
  const [now, setNow] = useState(Date.now());
  const searchRef = useRef<HTMLInputElement>(null);

  const fit = useCallback((ids: readonly string[] = []) => setFitRequest((f) => ({ n: f.n + 1, ids })), []);

  useEffect(() => {
    document.documentElement.dataset.brandTheme = theme;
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

  // what the map draws: the model, with or without the add-ons' overlay badges
  const drawn = useMemo(() => {
    if (!model) return model;
    return withoutLayers(overlaysOn ? model : { ...model, overlays: [] }, hidden);
  }, [model, overlaysOn, hidden]);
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
    if (!model) return;
    let live = true;
    const st = stageRef.current;
    layoutFor(drawn!, scope, dir, { w: st?.clientWidth ?? 1000, h: st?.clientHeight ?? 700 })
      .then((l) => {
        if (!live) return;
        setLay(l);
        const key = `${model.name}|${scope ?? ""}|${dir}|${[...hidden].sort().join(",")}`;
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
  }, [model, scope, dir, overlaysOn, hidden]);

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
      if (p.type !== "highlight" || p.model !== name) return;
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
        setSpot(undefined);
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
      <header className="masthead cg-masthead">
        <a className="masthead__brand" href="/" aria-label="Cartograph home">
          <span className="masthead__mark">
            <ZBMonogram size={44} />
          </span>
          <span className="masthead__id">
            Cartograph
            <b className="cg-crumbs">
              {ws && ws.models.length > 1 ? (
                <select
                  className="cg-model-pick"
                  value={name}
                  aria-label="Model"
                  onClick={(e) => e.preventDefault()}
                  onChange={(e) => (setName(e.target.value), setScope(undefined), setSelection(null))}
                >
                  {ws.models.map((m) => (
                    <option key={m}>{m}</option>
                  ))}
                </select>
              ) : (
                <span>{name ?? (ws ? "No model yet" : "…")}</span>
              )}
              {model && <span className="cg-ver">v{model.version}</span>}
            </b>
          </span>
        </a>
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
            <button className="bk-badge bk-badge--danger" onClick={() => (setSelection(null), setTab("findings"))}>
              <span className="bk-badge__dot" />
              {counts.error} {counts.error === 1 ? "error" : "errors"}
            </button>
          )}
          {counts.warn > 0 && (
            <button className="bk-badge bk-badge--warning" onClick={() => (setSelection(null), setTab("findings"))}>
              <span className="bk-badge__dot" />
              {counts.warn} {counts.warn === 1 ? "warning" : "warnings"}
            </button>
          )}
          <span className={`cg-live cg-live--${connection}`} title={connection === "live" ? "This page follows the model as it changes" : "Reconnecting to Cartograph"}>
            <span className="live-dot" aria-hidden="true" />
            {connection === "live" ? "Live" : connection === "connecting" ? "Connecting" : "Offline"}
          </span>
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

      <main className={`body${model ? "" : " body--bare"}`}>
        {model ? (
          <Sidebar model={model} hidden={hidden} onLayer={toggleLayer} scope={scope} onScope={(g) => (setScope(g), g && setSelection(null))} onSelect={select} selection={selection} />
        ) : (
          <aside className="sidebar" />
        )}
        <section className="stage" ref={stageRef}>
          {model && lay && model.elements.length > 0 && (
            <ReactFlowProvider>
              <Canvas
                model={drawn!}
                {...(spot ? { spotlight: spot.ids } : {})}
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
            <div className="cg-island" data-brand-theme="dark">
              <SignalPaths pulse="loop" />
              <div className="cg-island__text">
                <h2>Nothing modelled yet</h2>
                <p>Ask Claude to model your design, for example “model our order flow on Kafka”. Each element appears here the moment it is written.</p>
              </div>
            </div>
          )}
          {ws && ws.models.length === 0 && (
            <div className="cg-island" data-brand-theme="dark">
              <SignalPaths pulse="loop" />
              <div className="cg-island__text">
                <h2>No model in this workspace</h2>
                <p>
                  Ask Claude to create one. It will be saved in <code className="bk-code">{ws.root}</code>.
                </p>
              </div>
            </div>
          )}
          {!model && !ws && !error && (
            <div className="cg-island" data-brand-theme="dark">
              <SignalPaths pulse="loop" />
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
            <Inspector model={model} selection={selection} onSelect={select} onScope={(g) => setScope(g)} onClose={() => setSelection(null)} />
          ) : model ? (
            <Overview
              model={model}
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
    </div>
  );
};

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
