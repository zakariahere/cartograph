import type React from "react";
import { type CSSProperties, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import type { ActivityEntry, EdgeView, ElementView, FindingView, ModelView, OverlayView, PropView, Scalar, ScorecardView, Severity, ThreadView } from "../src/protocol.ts";
import { Badges, type Mark, type Selection } from "./canvas.tsx";
import { Composer, Thread, isDetached } from "./collab.tsx";
import { badgesOf } from "./layout.ts";

const SEV_LABEL: Record<Severity, string> = { error: "Error", warn: "Warning", info: "Info" };

export const ago = (iso: string, now = Date.now()): string => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

// ---------------------------------------------------------------- sidebar

interface SidebarProps {
  model: ModelView;
  /** Add-ons whose kinds the map leaves out. */
  hidden: ReadonlySet<string>;
  onLayer: (addon: string) => void;
  scope?: string;
  onScope: (g?: string) => void;
  onSelect: (s: Selection) => void;
  selection: Selection;
}

export const Sidebar = ({ model, hidden, onLayer, scope, onScope, onSelect, selection }: SidebarProps) => {
  const [open, setOpen] = useState<Record<string, boolean>>({});
  const membersOf = (g: string | undefined) => model.elements.filter((e) => (g ? e.group === g : !e.group || !model.groups.some((x) => x.id === e.group)));
  const sevOf = (ids: Set<string>) => {
    const fs = model.findings.filter((f) => f.subjects[0] && ids.has(f.subjects[0]));
    return fs.some((f) => f.severity === "error") ? "error" : fs.some((f) => f.severity === "warn") ? "warn" : undefined;
  };

  const groupRow = (id: string, name: string, depth: number): ReactNode => {
    const members = membersOf(id);
    const subs = model.groups.filter((g) => g.parent === id);
    const sev = sevOf(new Set(members.map((e) => e.id)));
    const expanded = open[id] ?? scope === id;
    return (
      <li key={id}>
        <div className={`tree__row${scope === id ? " is-active" : ""}`} style={{ paddingLeft: 10 + depth * 14 }}>
          <button className="tree__twist" aria-label={expanded ? "Collapse" : "Expand"} onClick={() => setOpen({ ...open, [id]: !expanded })}>
            {expanded ? "▾" : "▸"}
          </button>
          <button className="tree__label" onClick={() => onScope(scope === id ? undefined : id)} title={`Show ${name} and what it touches`}>
            {name}
          </button>
          {sev && <span className={`dot sev-${sev}`} />}
          <span className="tree__count">{members.length}</span>
        </div>
        {expanded && (
          <ul>
            {subs.map((g) => groupRow(g.id, g.name, depth + 1))}
            {members.map((e) => elementRow(e, depth + 1))}
          </ul>
        )}
      </li>
    );
  };
  const elementRow = (e: ElementView, depth: number) => (
    <li key={e.id}>
      <button
        className={`tree__el${selection?.type === "element" && selection.id === e.id ? " is-active" : ""}`}
        style={{ paddingLeft: 30 + depth * 14 }}
        onClick={() => onSelect({ type: "element", id: e.id })}
      >
        <span className="swatch" style={{ background: model.kinds[e.kind]?.stroke ?? "var(--ink-mute)" }} />
        {e.name}
      </button>
    </li>
  );

  const kinds = useMemo(() => {
    const count = new Map<string, number>();
    for (const e of model.elements) count.set(e.kind, (count.get(e.kind) ?? 0) + 1);
    return [...count.entries()].sort((a, b) => b[1] - a[1]);
  }, [model]);
  const loose = membersOf(undefined);

  // one layer per add-on that owns something in this model: a lens that owns no kinds has none
  const layers = useMemo(() => {
    const count = new Map<string, number>();
    for (const e of model.elements) {
      const a = model.kinds[e.kind]?.addon;
      if (a) count.set(a, (count.get(a) ?? 0) + 1);
    }
    return model.addons.filter((a) => count.has(a.id)).map((a) => ({ ...a, n: count.get(a.id)! }));
  }, [model]);

  return (
    <aside className="sidebar">
      {layers.length > 1 && (
        <section>
          <h3 className="cg-h">Layers</h3>
          <ul className="layers">
            {layers.map((l) => (
              <li key={l.id} title={l.doc}>
                <label className="layers__row">
                  <input type="checkbox" checked={!hidden.has(l.id)} onChange={() => onLayer(l.id)} />
                  <span>{l.id}</span>
                  <span className="tree__count">{l.n}</span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h3 className="cg-h">Groups</h3>
        <ul className="tree">
          <li>
            <div className={`tree__row${!scope ? " is-active" : ""}`} style={{ paddingLeft: 10 }}>
              <span className="tree__twist" />
              <button className="tree__label" onClick={() => onScope(undefined)}>
                Whole model
              </button>
              <span className="tree__count">{model.elements.length}</span>
            </div>
          </li>
          {model.groups.filter((g) => !g.parent).map((g) => groupRow(g.id, g.name, 0))}
          {loose.length > 0 && loose.map((e) => elementRow(e, 0))}
        </ul>
      </section>
      <section>
        <h3 className="cg-h">Kinds</h3>
        <ul className="legend">
          {kinds.map(([kind, n]) => {
            const k = model.kinds[kind];
            return (
              <li key={kind} title={k?.doc}>
                <span className={`legend__chip shape-${k?.shape ?? "rectangle"}`} style={{ borderColor: k?.stroke, background: k?.fill }} />
                <span>{k?.label ?? kind}</span>
                <span className="tree__count">{n}</span>
              </li>
            );
          })}
        </ul>
      </section>
      <section className="sidebar__foot">
        {model.addons.map((a) => (
          <p key={a.id} title={a.doc}>
            Rules and kinds from the <b>{a.id}</b> add-on
          </p>
        ))}
      </section>
    </aside>
  );
};

// ---------------------------------------------------------------- shared bits

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const CALLOUT: Record<Severity, string> = { error: "bk-callout--danger", warn: "bk-callout--warning", info: "" };
const BADGE: Record<Severity, string> = { error: "bk-badge--danger", warn: "bk-badge--warning", info: "bk-badge--accent" };

/** A finding's identity across versions of the model: the rule and what it is about. */
const findingKey = (f: FindingView) => `${f.rule}|${f.subjects.join(",")}`;

/** What the person folded or unfolded, kept while the inspector and the overview take turns in the panel. */
const unfolded = new Map<string, boolean>();

/**
 * A finding folds to its badge, rule and the first line of its message; unfolded it shows the whole message,
 * the fix and what it is about. A long list starts folded, the few on one element start open.
 */
const Finding = ({ f, model, onSelect, startOpen = true }: { f: FindingView; model: ModelView; onSelect: (s: Selection) => void; startOpen?: boolean }) => {
  const [, bump] = useState(0);
  const key = findingKey(f);
  const open = unfolded.get(key) ?? startOpen;
  return (
    <details className={`bk-callout ${CALLOUT[f.severity]} finding`} open={open}>
      <summary
        onClick={(e) => {
          e.preventDefault();
          unfolded.set(key, !open);
          bump((n) => n + 1);
        }}
        title={open ? "Fold" : "Show the fix and what it is about"}
      >
        <header>
          <span className={`bk-badge ${BADGE[f.severity]}`}>{SEV_LABEL[f.severity]}</span>
          <code className="finding__rule">{f.rule}</code>
          <svg className="finding__twist" viewBox="0 0 12 12" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 4.5 6 7.5 9 4.5" />
          </svg>
        </header>
        <p className="finding__msg">{f.message}</p>
      </summary>
      {f.fix && (
        <p className="finding__fix">
          <span>Fix:</span> <code>{f.fix}</code>
        </p>
      )}
      <div className="chips">
        {f.subjects.map((s) => (
          <button key={s} className="bk-tag chip" onClick={() => onSelect(model.edges.some((e) => e.id === s) ? { type: "edge", id: s } : { type: "element", id: s })}>
            {model.elements.find((e) => e.id === s)?.name ?? s}
          </button>
        ))}
      </div>
    </details>
  );
};

/** A kind's own props, then each cross-cutting add-on's "addon:key" props under its own heading. */
const AllProps = ({ props, model, id, edit }: { props: readonly PropView[]; model: ModelView; id: string; edit: EditApi }) => {
  const nsOf = (k: string) => (k.indexOf(":") > 0 ? k.slice(0, k.indexOf(":")) : "");
  const own = props.filter((p) => nsOf(p.key) === "");
  const spaces = [...new Set(props.map((p) => nsOf(p.key)).filter(Boolean))];
  const badges = badgesOf(model, id);
  return (
    <>
      <section>
        <h3 className="cg-h">Properties</h3>
        <Props props={own} id={id} edit={edit} />
      </section>
      {(spaces.length > 0 || badges.length > 0) && (
        <section>
          <h3 className="cg-h">{spaces.length === 1 ? sentence(spaces[0]!) : (model.overlays.filter((o) => o.badges[id]?.length).map((o) => o.title).join(" · ") || "Cross-cutting")}</h3>
          {badges.length > 0 && <Badges badges={badges} className="insp__badges" />}
          {spaces.map((ns) => (
            <Props
              key={ns}
              id={id}
              edit={edit}
              props={props.filter((p) => nsOf(p.key) === ns).map((p) => ({ ...p, full: p.key, key: spaces.length === 1 ? p.key.slice(ns.length + 1) : p.key }))}
            />
          ))}
          {spaces.length === 0 && <p className="muted small">Nothing declared: these come from the add-ons' defaults.</p>}
        </section>
      )}
    </>
  );
};

const Props = ({ props, id, edit }: { props: readonly (PropView & { full?: string })[]; id: string; edit: EditApi }) =>
  props.length === 0 ? (
    <p className="muted small">No properties.</p>
  ) : (
    <table className="props">
      <tbody>
        {props.map((p) => (
          <tr key={p.key} className={p.defaulted ? "is-default" : ""}>
            <th title={p.short ? `short: ${p.short}` : undefined}>{p.key}</th>
            <td>
              <Editable value={p.defaulted ? undefined : p.value} id={id} field={p.full ?? p.key} edit={edit} kind={typeof p.value as "string" | "number" | "boolean"}>
                {String(p.value)}
                {p.defaulted && <span className="cg-default">default</span>}
              </Editable>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );

// ---------------------------------------------------------------- editing and comments

/**
 * What a person changes by hand: the same ops as Claude's tools, under their name, each one a step
 * they can undo. Every call answers with an error to show, or nothing when it went in.
 */
export interface EditApi {
  /** Saves one value ("name" renames). */
  save(id: string, key: string, value: Scalar | null): Promise<string | undefined>;
  /** Deletes an element with its edges, an edge, or an empty group. */
  remove(s: NonNullable<Selection>): Promise<string | undefined>;
  /** Puts an element in another group, or in none. */
  move(id: string, group: string | undefined): Promise<string | undefined>;
  /** Tells the room which field this tab is editing, or none. */
  focus(id: string, key: string | null): void;
  /** Others editing this field right now. */
  editors(id: string, key: string): readonly Mark[];
}

export interface CommentApi {
  readonly threads: readonly ThreadView[];
  readonly now: number;
  colorOf(name: string): string | undefined;
  add(text: string, on?: string): Promise<string | undefined>;
  reply(thread: string, text: string): Promise<string | undefined>;
  resolve(thread: string, resolved: boolean): void;
  go(id: string): void;
}

const Editors = ({ marks }: { marks: readonly Mark[] }) =>
  marks.length === 0 ? null : (
    <span className="cg-editors">
      {marks.map((m, i) => (
        <span key={i} className="cg-mark" style={{ "--peer": m.color } as CSSProperties}>
          {m.name} ✎
        </span>
      ))}
    </span>
  );

/** A value that turns into a field on click. Enter saves, Escape gives up; the room sees you editing. */
const Editable = ({
  value,
  id,
  field,
  edit,
  kind,
  className = "",
  children,
}: {
  value: Scalar | undefined;
  id: string;
  field: string;
  edit: EditApi;
  kind: "string" | "number" | "boolean";
  className?: string;
  children: ReactNode;
}) => {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState("");
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement & HTMLSelectElement>(null);
  const others = edit.editors(id, field);
  useEffect(() => {
    if (open) input.current?.focus();
  }, [open]);
  const start = () => {
    setDraft(value === undefined ? "" : String(value));
    setErr(undefined);
    setOpen(true);
    edit.focus(id, field);
  };
  const stop = () => {
    setOpen(false);
    edit.focus(id, null);
  };
  const commit = async () => {
    if (busy) return;
    const raw = draft.trim();
    let v: Scalar | null;
    if (raw === "") v = field === "name" ? "" : null;
    else if (kind === "number") v = Number(raw);
    else if (kind === "boolean") v = raw === "true";
    else v = raw;
    if (kind === "number" && typeof v === "number" && !Number.isFinite(v)) return setErr("not a number");
    if (field === "name" && !raw) return setErr("a name cannot be empty");
    if (v === value || (v === null && value === undefined)) return stop();
    setBusy(true);
    const e = await edit.save(id, field, v);
    setBusy(false);
    if (e) setErr(e);
    else stop();
  };
  if (!open)
    return (
      <span className={`cg-editable ${className}`}>
        <button className="cg-editable__value" onClick={start} title={`Edit ${field}`} aria-label={`Edit ${field}: ${value ?? "default"}`}>
          {children}
        </button>
        <Editors marks={others} />
      </span>
    );
  const keys = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === "Enter") void commit();
    if (e.key === "Escape") stop();
  };
  return (
    <span className={`cg-editable is-open ${className}`}>
      {kind === "boolean" ? (
        <select ref={input} className="bk-field__control" value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={keys} onBlur={() => void commit()}>
          <option value="true">true</option>
          <option value="false">false</option>
        </select>
      ) : (
        <input
          ref={input}
          className="bk-field__control"
          inputMode={kind === "number" ? "decimal" : undefined}
          value={draft}
          disabled={busy}
          placeholder={field === "name" ? "" : "empty: back to the default"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={keys}
          onBlur={() => void commit()}
        />
      )}
      <Editors marks={others} />
      {err && <span className="cg-editable__err">{err}</span>}
    </span>
  );
};

/** Threads pinned to one thing, and a box to start one there. */
const PinnedComments = ({ id, model, c }: { id: string; model: ModelView; c: CommentApi }) => {
  const mine = c.threads.filter((t) => t.on === id);
  const open = mine.filter((t) => !t.resolved);
  const [showResolved, setShowResolved] = useState(false);
  return (
    <section className="cg-pinned">
      <h3 className="cg-h">
        Comments <span className="cg-h__n">{open.length}</span>
      </h3>
      {(showResolved ? mine : open).map((t) => (
        <Thread key={t.id} t={t} model={model} now={c.now} showPin={false} colorOf={c.colorOf} onGo={c.go} onReply={(text) => c.reply(t.id, text)} onResolve={(r) => c.resolve(t.id, r)} />
      ))}
      {mine.length > open.length && (
        <button className="text-link small" onClick={() => setShowResolved((s) => !s)}>
          {showResolved ? "Hide resolved" : `Show ${mine.length - open.length} resolved`}
        </button>
      )}
      <Composer placeholder="Pin a comment here: a question, a decision, a doubt" onSubmit={(text) => c.add(text, id)} />
    </section>
  );
};

// ---------------------------------------------------------------- inspector

interface InspectorProps {
  model: ModelView;
  selection: NonNullable<Selection>;
  onSelect: (s: Selection) => void;
  onScope: (g?: string) => void;
  onClose: () => void;
  edit: EditApi;
  comments: CommentApi;
}

export const Inspector = ({ model, selection, onSelect, onScope, onClose, edit, comments }: InspectorProps) => {
  const nameOf = (id: string) => model.elements.find((e) => e.id === id)?.name ?? id;
  const findingsOn = (id: string) => model.findings.filter((f) => f.subjects.includes(id));
  const head = (eyebrow: ReactNode, title: string, id: string, renamable = false) => (
    <header className="insp__head">
      <div className="insp__eyebrow">{eyebrow}</div>
      <h2>
        {renamable ? (
          <Editable value={title} id={id} field="name" edit={edit} kind="string" className="is-title">
            {title}
          </Editable>
        ) : (
          title
        )}
      </h2>
      <code className="insp__id">{id}</code>
      <button className="icon-btn insp__close" onClick={onClose} aria-label="Close">
        ×
      </button>
    </header>
  );

  if (selection.type === "element") {
    const el = model.elements.find((e) => e.id === selection.id);
    if (!el) return <Gone onClose={onClose} />;
    const kind = model.kinds[el.kind];
    const group = model.groups.find((g) => g.id === el.group);
    const edges = model.edges.filter((e) => e.from === el.id || e.to === el.id);
    const fs = findingsOn(el.id);
    return (
      <div className="insp">
        {head(
          <span className="kind-chip" style={{ "--k-stroke": kind?.stroke, "--k-fill": kind?.fill } as React.CSSProperties}>
            {sentence(kind?.label ?? el.kind)}
          </span>,
          el.name,
          el.id,
          true,
        )}
        {kind?.doc && <p className="insp__doc">{kind.doc}</p>}
        <GroupPicker model={model} el={el} edit={edit} onScope={onScope} {...(group ? { group: group.id } : {})} />
        {fs.length > 0 && (
          <section>
            <h3 className="cg-h">Findings <span className="cg-h__n">{fs.length}</span></h3>
            {fs.map((f, i) => (
              <Finding key={i} f={f} model={model} onSelect={onSelect} />
            ))}
          </section>
        )}
        <PinnedComments id={el.id} model={model} c={comments} />
        <AllProps props={el.props} model={model} id={el.id} edit={edit} />
        <section>
          <h3 className="cg-h">Connections <span className="cg-h__n">{edges.length}</span></h3>
          {edges.length === 0 && <p className="muted small">Not connected to anything.</p>}
          <ul className="conns">
            {edges.map((e) => (
              <Connection key={e.id} e={e} at={el.id} model={model} nameOf={nameOf} onSelect={onSelect} />
            ))}
          </ul>
        </section>
        <DeleteButton what={edges.length ? `Delete with its ${edges.length} connection${edges.length === 1 ? "" : "s"}` : "Delete"} onDelete={() => edit.remove(selection)} />
        <ReadOnlyNote />
      </div>
    );
  }

  if (selection.type === "edge") {
    const e = model.edges.find((x) => x.id === selection.id);
    if (!e) return <Gone onClose={onClose} />;
    const k = model.edgeKinds[e.kind];
    return (
      <div className="insp">
        {head(<span className="kind-chip edge">{sentence(k?.label ?? e.kind)}</span>, `${nameOf(e.from)} → ${nameOf(e.to)}`, e.id)}
        {k?.doc && <p className="insp__doc">{k.doc}</p>}
        <p className="small">
          <button className="text-link" onClick={() => onSelect({ type: "element", id: e.from })}>
            {nameOf(e.from)}
          </button>{" "}
          {k?.label ?? e.kind}{" "}
          <button className="text-link" onClick={() => onSelect({ type: "element", id: e.to })}>
            {nameOf(e.to)}
          </button>
          {k?.reverse && <span className="muted"> (the data flows the other way)</span>}
        </p>
        {findingsOn(e.id).map((f, i) => (
          <Finding key={i} f={f} model={model} onSelect={onSelect} />
        ))}
        <PinnedComments id={e.id} model={model} c={comments} />
        <AllProps props={e.props} model={model} id={e.id} edit={edit} />
        <DeleteButton what="Delete this connection" onDelete={() => edit.remove(selection)} />
        <ReadOnlyNote />
      </div>
    );
  }

  const g = model.groups.find((x) => x.id === selection.id);
  if (!g) return <Gone onClose={onClose} />;
  const members = model.elements.filter((e) => e.group === g.id);
  const ids = new Set(members.map((e) => e.id));
  const fs = model.findings.filter((f) => f.subjects.some((s) => ids.has(s)));
  return (
    <div className="insp">
      {head(<span className="kind-chip">Group</span>, g.name, g.id, true)}
      <p>
        <button className="btn btn--primary btn--sm" onClick={() => onScope(g.id)}>
          Show {g.name} on its own
        </button>
      </p>
      {fs.length > 0 && (
        <section>
          <h3 className="cg-h">Findings <span className="cg-h__n">{fs.length}</span></h3>
          {fs.map((f, i) => (
            <Finding key={i} f={f} model={model} onSelect={onSelect} startOpen={fs.length <= 2} />
          ))}
        </section>
      )}
      <PinnedComments id={g.id} model={model} c={comments} />
      <section>
        <h3 className="cg-h">Elements <span className="cg-h__n">{members.length}</span></h3>
        <ul className="conns">
          {members.map((e) => (
            <li key={e.id}>
              <button className="conn" onClick={() => onSelect({ type: "element", id: e.id })}>
                <span className="conn__verb">{model.kinds[e.kind]?.label ?? e.kind}</span>
                <span>{e.name}</span>
              </button>
            </li>
          ))}
        </ul>
        {members.length === 0 && <p className="muted small">Empty. Drop something from Add onto it, or select it and click an item.</p>}
      </section>
      {members.length === 0 && !model.groups.some((x) => x.parent === g.id) ? (
        <DeleteButton what="Delete this group" onDelete={() => edit.remove(selection)} />
      ) : (
        <p className="muted small">A group goes once it is empty: move or delete what is in it first.</p>
      )}
    </div>
  );
};

/** Which group an element is part of, changed in place. Moving keeps its id, props and connections. */
const GroupPicker = ({ model, el, group, edit, onScope }: { model: ModelView; el: ElementView; group?: string; edit: EditApi; onScope: (g?: string) => void }) => {
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const label = (id: string): string => {
    const g = model.groups.find((x) => x.id === id);
    return g?.parent ? `${label(g.parent)} › ${g.name}` : (g?.name ?? id);
  };
  const options = model.groups.map((g) => ({ id: g.id, label: label(g.id) })).sort((a, b) => a.label.localeCompare(b.label));
  return (
    <p className="insp__where">
      <label htmlFor="cg-group">Part of</label>
      <select
        id="cg-group"
        className="bk-field__control cg-group-pick"
        value={group ?? ""}
        disabled={busy}
        onChange={async (e) => {
          setBusy(true);
          setErr(await edit.move(el.id, e.target.value || undefined));
          setBusy(false);
        }}
      >
        <option value="">No group</option>
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </select>
      {group && (
        <button className="text-link" onClick={() => onScope(group)}>
          Show on its own
        </button>
      )}
      {err && <span className="cg-editable__err">{err}</span>}
    </p>
  );
};

const DeleteButton = ({ what, onDelete }: { what: string; onDelete: () => Promise<string | undefined> }) => {
  const [err, setErr] = useState<string>();
  return (
    <section className="insp__danger">
      <button className="btn btn--ghost btn--sm cg-delete" onClick={async () => setErr(await onDelete())} title="Del. Ctrl+Z brings it back.">
        {what}
      </button>
      {err && <span className="cg-editable__err">{err}</span>}
    </section>
  );
};

const Connection = ({ e, at, model, nameOf, onSelect }: { e: EdgeView; at: string; model: ModelView; nameOf: (id: string) => string; onSelect: (s: Selection) => void }) => {
  const verb = model.edgeKinds[e.kind]?.short ?? e.kind;
  const outgoing = e.from === at;
  const other = outgoing ? e.to : e.from;
  const props = e.props.map((p) => `${p.short ?? p.key}=${p.value}`).join(" ");
  // read as a sentence in the model's own words: "consumes orders", "Order service produces this"
  return (
    <li>
      <button className="conn" onClick={() => onSelect({ type: "element", id: other })} title="Click: go there">
        <span className="conn__dir">{outgoing ? "→" : "←"}</span>
        {outgoing ? (
          <>
            <span className="conn__verb">{verb}</span>
            <span>{nameOf(other)}</span>
          </>
        ) : (
          <>
            <span>{nameOf(other)}</span>
            <span className="conn__verb">{verb} this</span>
          </>
        )}
        {props && <span className="mono muted small">{props}</span>}
      </button>
    </li>
  );
};

const Gone = ({ onClose }: { onClose: () => void }) => (
  <div className="insp">
    <p className="muted">This is no longer in the model.</p>
    <button className="btn btn--ghost btn--sm" onClick={onClose}>
      Back to findings
    </button>
  </div>
);

const ReadOnlyNote = () => (
  <p className="insp__note">
    Click a name or a value to change it. Every change goes in as an op under your name, through the same checks as Claude's, and Ctrl+Z takes back
    your own. Add more from the palette; drag from a box's right edge to connect it.
  </p>
);

// ---------------------------------------------------------------- overview

/** "findings", "activity", or the id of an add-on whose overlay has scorecards. */
export type Tab = string;

interface OverviewProps {
  model: ModelView;
  comments: CommentApi;
  activity: readonly ActivityEntry[];
  tab: Tab;
  onTab: (t: Tab) => void;
  onSelect: (s: Selection) => void;
  onFlash: (ids: readonly string[]) => void;
  /** The scorecard in the spotlight, as "addon/id". */
  spot?: string;
  onSpot: (addon: string, card: ScorecardView | undefined) => void;
  now: number;
}

export const Overview = ({ model, comments, activity, tab, onTab, onSelect, onFlash, spot, onSpot, now }: OverviewProps) => {
  const count = (s: Severity) => model.findings.filter((f) => f.severity === s).length;
  const [, bump] = useState(0);
  const allOpen = model.findings.length > 0 && model.findings.every((f) => unfolded.get(findingKey(f)) === true);
  const foldAll = (open: boolean) => {
    for (const f of model.findings) unfolded.set(findingKey(f), open);
    bump((n) => n + 1);
  };
  const graded = model.overlays.filter((o) => o.scorecards.length > 0);
  const current = graded.find((o) => o.addon === tab);
  return (
    <div className="overview">
      <div className="tabs" role="tablist">
        <button role="tab" aria-selected={tab === "findings"} className={tab === "findings" ? "is-active" : ""} onClick={() => onTab("findings")}>
          Findings <span className="tab__n">{model.findings.length}</span>
        </button>
        {graded.map((o) => {
          const worst = [...o.scorecards].sort((a, b) => a.score - b.score)[0]!;
          return (
            <button key={o.addon} role="tab" aria-selected={tab === o.addon} className={tab === o.addon ? "is-active" : ""} onClick={() => onTab(o.addon)}>
              {o.title} <span className={`tab__n grade-${worst.grade}`}>{worst.grade}</span>
            </button>
          );
        })}
        <button role="tab" aria-selected={tab === "comments"} className={tab === "comments" ? "is-active" : ""} onClick={() => onTab("comments")}>
          Comments <span className="tab__n">{comments.threads.filter((t) => !t.resolved).length}</span>
        </button>
        <button role="tab" aria-selected={tab === "activity"} className={tab === "activity" ? "is-active" : ""} onClick={() => onTab("activity")}>
          Activity <span className="tab__n">v{model.version}</span>
        </button>
      </div>
      {current ? (
        <Scorecards overlay={current} model={model} spot={spot} onSpot={onSpot} onSelect={onSelect} />
      ) : tab === "comments" ? (
        <AllComments model={model} c={comments} />
      ) : tab === "findings" ? (
        <div className="overview__body">
          <p className="overview__lede">
            {model.findings.length === 0
              ? "The rules have nothing to say about this model."
              : `${count("error")} ${count("error") === 1 ? "error" : "errors"} and ${count("warn")} ${count("warn") === 1 ? "warning" : "warnings"} from the ${model.addons.map((a) => a.id).join(" and ")} rules. Click a name to find it on the map.`}
          </p>
          {model.findings.length > 1 && (
            <p className="finding__all">
              <button className="text-link" onClick={() => foldAll(!allOpen)}>
                {allOpen ? "Fold all" : "Unfold all"}
              </button>
            </p>
          )}
          {model.findings.map((f, i) => (
            <Finding key={i} f={f} model={model} onSelect={onSelect} startOpen={false} />
          ))}
        </div>
      ) : (
        <div className="overview__body">
          <p className="overview__lede">Every change is recorded with who made it and when. Click one to light up what it touched.</p>
          <ol className="activity">
            {activity.map((a) => (
              <li key={a.version}>
                <button className="activity__item" onClick={() => onFlash(a.touched)}>
                  <header>
                    <span className={`who who-${a.author}`}>{a.author}</span>
                    <span className="activity__ver">v{a.version}</span>
                    <time dateTime={a.at}>{ago(a.at, now)}</time>
                  </header>
                  <pre>
                    {a.lines.slice(0, 8).map((l, i) => (
                      <span key={i} className={`op op-${l[0] === "+" ? "add" : l[0] === "-" ? "del" : "mod"}`}>
                        {l}
                        {"\n"}
                      </span>
                    ))}
                    {a.lines.length > 8 && <span className="muted">… {a.lines.length - 8} more</span>}
                  </pre>
                </button>
              </li>
            ))}
          </ol>
        </div>
      )}
    </div>
  );
};

const AllComments = ({ model, c }: { model: ModelView; c: CommentApi }) => {
  const [showResolved, setShowResolved] = useState(false);
  const open = c.threads.filter((t) => !t.resolved);
  const detached = open.filter((t) => isDetached(t, model));
  const shown = [...(showResolved ? c.threads : open)].sort((a, b) => (a.updated < b.updated ? 1 : -1));
  return (
    <div className="overview__body">
      <p className="overview__lede">
        The design discussion, pinned to what it is about. Saved next to the model in Git, never inside it; Claude reads it before it changes
        what a thread is about.{detached.length > 0 && ` ${detached.length} open ${detached.length === 1 ? "thread is" : "threads are"} about something no longer in the model.`}
      </p>
      <Composer placeholder="Comment on the whole model (select a box to pin one to it)" onSubmit={(text) => c.add(text)} />
      {shown.map((t) => (
        <Thread key={t.id} t={t} model={model} now={c.now} showPin colorOf={c.colorOf} onGo={c.go} onReply={(text) => c.reply(t.id, text)} onResolve={(r) => c.resolve(t.id, r)} />
      ))}
      {shown.length === 0 && <p className="muted small">No open threads.</p>}
      {c.threads.length > open.length && (
        <button className="text-link small" onClick={() => setShowResolved((s) => !s)}>
          {showResolved ? "Hide resolved" : `Show ${c.threads.length - open.length} resolved`}
        </button>
      )}
    </div>
  );
};

// ---------------------------------------------------------------- scorecards

const MARK = { pass: "✓", fail: "✕", "n/a": "–" } as const;

const Scorecards = ({
  overlay,
  model,
  spot,
  onSpot,
  onSelect,
}: {
  overlay: OverlayView;
  model: ModelView;
  spot?: string;
  onSpot: (addon: string, card: ScorecardView | undefined) => void;
  onSelect: (s: Selection) => void;
}) => {
  const nameOf = (id: string) => model.elements.find((e) => e.id === id)?.name ?? id;
  return (
    <div className="overview__body">
      <p className="overview__lede">
        Each flow starts where data enters and follows it downstream, graded on the practices that apply to it. Worst first. Click a flow to light it up on the map.
      </p>
      {overlay.scorecards.map((c) => {
        const key = `${overlay.addon}/${c.id}`;
        const active = spot === key;
        const applicable = c.items.filter((i) => i.status !== "n/a");
        const passed = applicable.filter((i) => i.status === "pass").length;
        const shown = active ? applicable : applicable.filter((i) => i.status === "fail");
        const na = c.items.filter((i) => i.status === "n/a");
        return (
          <article key={c.id} className={`score grade-${c.grade}${active ? " is-active" : ""}`}>
            <button className="score__head" onClick={() => onSpot(overlay.addon, active ? undefined : c)} aria-pressed={active}>
              <span className={`score__grade grade-${c.grade}`}>{c.grade}</span>
              <span className="score__title">{c.title}</span>
              <span className="score__n">
                {passed}/{applicable.length}
              </span>
            </button>
            <div className="score__bar" aria-hidden="true">
              <span style={{ width: `${Math.round(c.score * 100)}%` }} />
            </div>
            {shown.length > 0 && (
              <ul className="score__items">
                {shown.map((i) => (
                  <li key={i.label} className={`score__item is-${i.status}`}>
                    <span className="score__mark" aria-label={i.status}>
                      {MARK[i.status]}
                    </span>
                    <div>
                      <div className="score__label">
                        {i.label} {i.ref && <code>{i.ref}</code>}
                      </div>
                      {i.detail && <p className="score__detail">{i.detail}</p>}
                      {i.subjects && i.status === "fail" && (
                        <div className="chips">
                          {i.subjects
                            .filter((s) => model.elements.some((e) => e.id === s))
                            .map((s) => (
                              <button key={s} className="bk-tag chip" onClick={() => onSelect({ type: "element", id: s })}>
                                {nameOf(s)}
                              </button>
                            ))}
                        </div>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
            {active && na.length > 0 && <p className="muted small score__na">Does not apply here: {na.map((i) => i.label.toLowerCase()).join(", ")}.</p>}
            {!active && passed > 0 && <p className="muted small score__na">{passed} passing. Click to see them.</p>}
          </article>
        );
      })}
    </div>
  );
};
