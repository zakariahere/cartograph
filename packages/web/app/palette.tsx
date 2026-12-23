import type React from "react";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { NARROW } from "./sides.tsx";
import type { ModelView, PaletteItem } from "../src/protocol.ts";
import type { Candidate } from "./editing.ts";

/** Dragged from the palette: which section and item, or a group. The canvas reads it on drop. */
export const DRAG_TYPE = "application/x-cartograph-palette";
export type Picked = { type: "item"; item: PaletteItem } | { type: "group" };

export const encodePick = (p: Picked): string => JSON.stringify(p);
export const decodePick = (s: string): Picked | undefined => {
  try {
    const p = JSON.parse(s) as Picked;
    return p.type === "group" || (p.type === "item" && typeof p.item?.kind === "string") ? p : undefined;
  } catch {
    return undefined;
  }
};

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

export interface PaletteProps {
  readonly model: ModelView;
  /** Add-ons whose layer is hidden: their items still work, adding one shows the layer again. */
  readonly hidden: ReadonlySet<string>;
  /** A click instead of a drag: add it where the person is working (the selected group or the scope). */
  readonly onPick: (p: Picked) => void;
  readonly undo?: string;
  readonly redo?: string;
  readonly onUndo: () => void;
  readonly onRedo: () => void;
}

/**
 * What a person can add: one section per add-on, each item a kind with the starter props its add-on
 * chose. Drag onto the map (the group you drop on is where it goes) or click. No shapes, no colours,
 * no free text boxes: everything here is something the rules can read.
 */
export const Palette = ({ model, hidden, onPick, undo, redo, onUndo, onRedo }: PaletteProps) => {
  // like the side panels, it starts folded on a laptop until the person opens it
  const [open, setOpen] = useState(() => {
    const chosen = localStorage.getItem("cartograph.palette");
    return chosen ? chosen !== "closed" : !matchMedia(NARROW.rail).matches;
  });
  const [q, setQ] = useState("");
  const toggle = () => {
    localStorage.setItem("cartograph.palette", open ? "closed" : "open");
    setOpen(!open);
  };
  const sections = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const match = (i: PaletteItem) => !needle || i.label.toLowerCase().includes(needle) || i.kind.toLowerCase().includes(needle);
    return model.palette.map((s) => ({ ...s, items: s.items.filter(match) })).filter((s) => s.items.length > 0);
  }, [model.palette, q]);
  const showGroup = !q.trim() || "group".includes(q.trim().toLowerCase());

  const drag = (p: Picked) => (e: React.DragEvent) => {
    e.dataTransfer.setData(DRAG_TYPE, encodePick(p));
    e.dataTransfer.effectAllowed = "copy";
  };

  return (
    <div className={`cg-palette${open ? " is-open" : ""}`} aria-label="Add to the model">
      <div className="cg-palette__bar">
        <button className="cg-palette__toggle" onClick={toggle} aria-expanded={open} title={open ? "Hide the palette" : "Add elements, groups and connections by hand"}>
          <PlusIcon />
          Add
        </button>
        <button className="cg-icon-btn cg-palette__hist" onClick={onUndo} disabled={!undo} title={undo ? `Undo: ${undo} (Ctrl+Z)` : "Nothing of yours to undo"} aria-label="Undo">
          <UndoIcon />
        </button>
        <button className="cg-icon-btn cg-palette__hist" onClick={onRedo} disabled={!redo} title={redo ? `Redo: ${redo} (Ctrl+Shift+Z)` : "Nothing to redo"} aria-label="Redo">
          <UndoIcon flip />
        </button>
      </div>
      {open && (
        <div className="cg-palette__body">
          <input className="bk-field__control cg-palette__filter" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter" aria-label="Filter the palette" onKeyDown={(e) => e.stopPropagation()} />
          {sections.map((s) => (
            <section key={s.addon} className={hidden.has(s.addon) ? "is-hidden-layer" : ""}>
              <h3 className="cg-palette__h" title={hidden.has(s.addon) ? "This layer is hidden: adding shows it again" : undefined}>
                {sentence(s.addon)}
              </h3>
              <ul>
                {s.items.map((item, i) => {
                  const k = model.kinds[item.kind];
                  return (
                    <li key={i}>
                      <button
                        className="cg-palette__item"
                        draggable
                        onDragStart={drag({ type: "item", item })}
                        onClick={() => onPick({ type: "item", item })}
                        title={`${item.hint}\nDrag onto the map, or click to add.`}
                      >
                        <span className={`cg-palette__glyph shape-${k?.shape ?? "rectangle"}`} style={{ "--k-stroke": k?.stroke, "--k-fill": k?.fill } as CSSProperties} />
                        {sentence(item.label)}
                      </button>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
          {showGroup && (
            <section>
              <h3 className="cg-palette__h">Structure</h3>
              <ul>
                <li>
                  <button className="cg-palette__item" draggable onDragStart={drag({ type: "group" })} onClick={() => onPick({ type: "group" })} title="A box around elements that belong together: a team, a service, a bounded context.">
                    <span className="cg-palette__glyph is-group" />
                    Group
                  </button>
                </li>
              </ul>
            </section>
          )}
          <p className="cg-palette__tip">Drag from a box's right edge to another box to connect them.</p>
        </div>
      )}
    </div>
  );
};

/** Keeps a floating card inside the stage. */
const clamp = (x: number, y: number, w: number, h: number, box?: DOMRect) => {
  if (!box) return { left: x, top: y };
  return { left: Math.max(8, Math.min(x, box.width - w - 8)), top: Math.max(8, Math.min(y, box.height - h - 8)) };
};

/** Asks for a name where something was dropped. The id comes from it, so it is asked before anything is written. */
export const NamePrompt = ({ x, y, title, placeholder, stage, hint, onDone, onCancel }: { x: number; y: number; title: string; placeholder: string; stage?: DOMRect; hint?: (name: string) => string; onDone: (name: string) => Promise<string | undefined>; onCancel: () => void }) => {
  const [v, setV] = useState("");
  const [err, setErr] = useState<string>();
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => input.current?.focus(), []);
  const submit = async () => {
    if (busy) return;
    if (!v.trim()) return setErr("a name, please: the id is made from it");
    setBusy(true);
    const e = await onDone(v.trim());
    setBusy(false);
    if (e) setErr(e);
  };
  return (
    <form
      className="cg-pop"
      style={clamp(x, y, 300, 120, stage)}
      data-brand-theme="dark"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <label className="cg-pop__title" htmlFor="cg-name">
        {title}
      </label>
      <input
        id="cg-name"
        ref={input}
        className="bk-field__control"
        value={v}
        // not disabled: that drops the focus, and what is typed after a refusal would reach the page's shortcuts
        readOnly={busy}
        placeholder={placeholder}
        onChange={(e) => (setV(e.target.value), setErr(undefined))}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Escape") onCancel();
        }}
        onBlur={() => !v.trim() && onCancel()}
        maxLength={120}
      />
      {err ? <span className="cg-pop__err">{err}</span> : <span className="cg-pop__hint">{hint?.(v.trim()) ?? "Enter to add, Esc to cancel"}</span>}
    </form>
  );
};

/** Several edge kinds fit between the two boxes: the person picks, in the model's own words. */
export const ConnectMenu = ({ x, y, list, flipped, stage, onPick, onCancel }: { x: number; y: number; list: readonly Candidate[]; flipped: boolean; stage?: DOMRect; onPick: (c: Candidate) => void; onCancel: () => void }) => {
  const first = useRef<HTMLButtonElement>(null);
  useEffect(() => first.current?.focus(), []);
  return (
    <div
      className="cg-pop cg-pop--menu"
      style={clamp(x, y, 320, 60 + list.length * 52, stage)}
      data-brand-theme="dark"
      role="menu"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Escape") onCancel();
      }}
    >
      <span className="cg-pop__title">{flipped ? "Only the other way round fits:" : "Connect as"}</span>
      {list.map((c, i) => (
        <button key={c.kind} ref={i === 0 ? first : undefined} role="menuitem" className="cg-pop__choice" onClick={() => onPick(c)} title={c.doc}>
          {c.sentence}
        </button>
      ))}
      <button className="text-link cg-pop__cancel" onClick={onCancel}>
        Cancel
      </button>
    </div>
  );
};

const PlusIcon = () => (
  <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
    <path d="M8 3v10M3 8h10" />
  </svg>
);

const UndoIcon = ({ flip = false }: { flip?: boolean }) => (
  <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={flip ? { transform: "scaleX(-1)" } : undefined}>
    <path d="M7.5 5 3.5 9l4 4" />
    <path d="M3.5 9h8a5 5 0 0 1 0 10H9" />
  </svg>
);
