import { useViewport } from "@xyflow/react";
import { type CSSProperties, type FormEvent, useEffect, useRef, useState } from "react";
import type { CursorAt, ModelView, PeerState, ThreadView } from "../src/protocol.ts";
import { type Identity, LASER_FADE_MS, PEER_COLORS, initials, laserStore, usePeers } from "./presence.ts";

type Box = { x: number; y: number; w: number; h: number };

// ---------------------------------------------------------------- who is here

interface FacepileProps {
  me: Identity;
  meta: Readonly<Record<string, PeerState>>;
  following?: string;
  onFollow: (peer: string | undefined) => void;
  onMe: () => void;
  model?: string;
}

/** Everyone in the room, Claude included. Click someone to follow their view; click again to stop. */
export const Facepile = ({ me, meta, following, onFollow, onMe, model }: FacepileProps) => {
  const others = Object.entries(meta).sort(([, a], [, b]) => Number(!!b.agent) - Number(!!a.agent) || a.name.localeCompare(b.name));
  return (
    <div className="cg-faces" role="group" aria-label="People here">
      {others.map(([id, p]) => {
        const elsewhere = p.model && model && p.model !== model;
        const what = p.agent ? (p.doing ? `${p.doing}` : "here") : elsewhere ? `on ${p.model}` : p.editing ? "editing" : p.following ? `following ${meta[p.following]?.name ?? "someone"}` : "here";
        return (
          <button
            key={id}
            className={`cg-face${p.agent ? " is-agent" : ""}${following === id ? " is-followed" : ""}`}
            style={{ "--peer": p.color } as CSSProperties}
            onClick={() => onFollow(following === id ? undefined : id)}
            aria-pressed={following === id}
            title={`${p.name}: ${what}. ${following === id ? "Click to stop following" : "Click to follow their view"}`}
          >
            {p.agent ? <SparkIcon /> : initials(p.name)}
          </button>
        );
      })}
      <button className="cg-face is-me" style={{ "--peer": me.color } as CSSProperties} onClick={onMe} title={`You are ${me.name}. Click to change your name or colour`}>
        {initials(me.name)}
      </button>
    </div>
  );
};

export const SparkIcon = () => (
  <svg viewBox="0 0 20 20" width="15" height="15" aria-hidden="true" fill="currentColor">
    <path d="M10 1.5c.5 4.3 2.2 6 6.5 6.5v.1c-4.3.5-6 2.2-6.5 6.5h-.1c-.5-4.3-2.2-6-6.5-6.5V8c4.3-.5 6-2.2 6.5-6.5Z" />
    <path d="M16 13c.2 1.7.9 2.4 2.5 2.6-1.6.2-2.3.9-2.5 2.6-.2-1.7-.9-2.4-2.5-2.6 1.6-.2 2.3-.9 2.5-2.6Z" />
  </svg>
);

// ---------------------------------------------------------------- name

export const NameDialog = ({ initial, onDone, onCancel }: { initial: Identity; onDone: (id: Identity) => void; onCancel?: () => void }) => {
  const [name, setName] = useState(initial.name === "Guest" ? "" : initial.name);
  const [color, setColor] = useState(initial.color);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (name.trim()) onDone({ name: name.trim().slice(0, 40), color });
  };
  return (
    <div className="cg-modal" role="dialog" aria-modal="true" aria-labelledby="cg-name-h" onKeyDown={(e) => e.key === "Escape" && onCancel?.()}>
      <form className="cg-modal__card" onSubmit={submit}>
        <h2 id="cg-name-h">Who's looking?</h2>
        <p className="muted small">Others in this room see your cursor, what you select and what you edit under this name. Nothing of it is saved.</p>
        <label className="bk-field">
          <span className="bk-field__label">Name</span>
          <input className="bk-field__control" autoFocus value={name} maxLength={40} onChange={(e) => setName(e.target.value)} placeholder="Your name" />
        </label>
        <div className="cg-swatches" role="radiogroup" aria-label="Colour">
          {PEER_COLORS.map((c) => (
            <button key={c} type="button" role="radio" aria-checked={c === color} className="cg-swatch-btn" style={{ "--peer": c } as CSSProperties} onClick={() => setColor(c)} aria-label={c} />
          ))}
        </div>
        <div className="cg-modal__actions">
          {onCancel && (
            <button type="button" className="btn btn--ghost btn--sm" onClick={onCancel}>
              Cancel
            </button>
          )}
          <button className="btn btn--primary btn--sm" disabled={!name.trim()}>
            Join
          </button>
        </div>
      </form>
    </div>
  );
};

// ---------------------------------------------------------------- cursors

/** Where an agent's pointer sits on a box: low and to the right, clear of the name. */
const onBox = (b: Box) => ({ x: b.x + b.w * 0.72, y: b.y + b.h * 0.62 });

export const cursorPoint = (c: CursorAt | null | undefined, boxes: ReadonlyMap<string, Box>) => {
  if (!c) return undefined;
  if ("at" in c) {
    const b = boxes.get(c.at);
    return b ? onBox(b) : undefined;
  }
  return c;
};

interface CursorLayerProps {
  model: string;
  boxes: ReadonlyMap<string, Box>;
  /** Where an agent's cursor is while the page replays its last transaction. */
  override: Readonly<Record<string, string>>;
  /** Agents the page animates but the room does not know (yet). */
  ghosts: Readonly<Record<string, PeerState>>;
}

/** Everyone's pointer, drawn in model coordinates and kept the same size on screen at any zoom. */
export const CursorLayer = ({ model, boxes, override, ghosts }: CursorLayerProps) => {
  const peers = usePeers();
  const { zoom } = useViewport();
  const all = { ...ghosts, ...peers };
  return (
    <>
      {Object.entries(all).map(([id, p]) => {
        if (p.model !== model && !ghosts[id]) return null;
        const at = override[id] ? { at: override[id]! } : p.cursor;
        const pos = cursorPoint(at, boxes);
        if (!pos) return null;
        return (
          // the glide is on the position only: the counter-scale must follow the zoom at once
          <div key={id} className={`cg-cursor${p.agent ? " is-agent" : ""}`} style={{ "--peer": p.color, transform: `translate(${pos.x}px, ${pos.y}px)` } as CSSProperties} aria-hidden="true">
            <div className="cg-cursor__body" style={{ transform: `scale(${1 / zoom})` }}>
              <svg viewBox="0 0 16 20" width="16" height="20">
                <path d="M1 1 L1 16 L5.2 12.4 L8 19 L10.6 17.8 L7.9 11.4 L14 11.2 Z" />
              </svg>
              <span className="cg-cursor__tag">
                {p.agent && <SparkIcon />}
                {p.name}
                {p.agent && p.doing ? <i> {p.doing}</i> : p.editing ? <i> editing</i> : null}
              </span>
            </div>
          </div>
        );
      })}
    </>
  );
};

// ---------------------------------------------------------------- laser

/** Fading trails of everyone's laser, ours included. Animates only while a trail is visible. */
export const LaserLayer = () => {
  const [, tick] = useState(0);
  const { zoom } = useViewport();
  useEffect(() => {
    let raf: number | undefined;
    const loop = () => {
      const live = laserStore.prune(performance.now());
      tick((t) => t + 1);
      raf = live ? requestAnimationFrame(loop) : undefined;
    };
    const unsub = laserStore.subscribe(() => {
      if (raf === undefined) raf = requestAnimationFrame(loop);
    });
    return () => {
      unsub();
      if (raf !== undefined) cancelAnimationFrame(raf);
    };
  }, []);
  const now = performance.now();
  return (
    <svg className="cg-laser" aria-hidden="true">
      {[...laserStore.trails].map(([k, t]) => (
        <g key={k} stroke={t.color} fill={t.color}>
          {t.points.slice(1).map((p, i) => {
            const a = t.points[i]!;
            if (p.t - a.t > 160) return null; // the pointer left and came back: no line across
            const life = Math.max(0, 1 - (now - p.t) / LASER_FADE_MS);
            return <line key={i} x1={a.x} y1={a.y} x2={p.x} y2={p.y} strokeOpacity={life} strokeWidth={(1.5 + 5 * life) / zoom} strokeLinecap="round" />;
          })}
          {(() => {
            const head = t.points[t.points.length - 1]!;
            const life = Math.max(0, 1 - (now - head.t) / LASER_FADE_MS);
            return <circle cx={head.x} cy={head.y} r={7 / zoom} fillOpacity={life} className="cg-laser__head" />;
          })()}
        </g>
      ))}
    </svg>
  );
};

// ---------------------------------------------------------------- comments

const ago = (iso: string, now: number): string => {
  const s = Math.max(0, Math.round((now - Date.parse(iso)) / 1000));
  if (s < 45) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short" });
};

export const Composer = ({ placeholder, onSubmit, autoFocus, cta = "Comment" }: { placeholder: string; onSubmit: (text: string) => Promise<string | undefined>; autoFocus?: boolean; cta?: string }) => {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string>();
  const ref = useRef<HTMLTextAreaElement>(null);
  const send = async () => {
    if (!text.trim() || busy) return;
    setBusy(true);
    const e = await onSubmit(text.trim());
    setBusy(false);
    setErr(e);
    if (!e) setText("");
  };
  return (
    <div className="cg-composer">
      <textarea
        ref={ref}
        className="bk-field__control"
        rows={2}
        value={text}
        autoFocus={autoFocus}
        maxLength={4000}
        placeholder={placeholder}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void send();
          e.stopPropagation();
        }}
      />
      <div className="cg-composer__row">
        {err ? <span className="cg-composer__err">{err}</span> : <span className="muted small">Ctrl+Enter</span>}
        <button className="btn btn--primary btn--sm" disabled={!text.trim() || busy} onClick={() => void send()}>
          {cta}
        </button>
      </div>
    </div>
  );
};

interface ThreadProps {
  t: ThreadView;
  model: ModelView;
  now: number;
  /** Show what it is pinned to, with a link to it. */
  showPin: boolean;
  colorOf: (name: string) => string | undefined;
  onGo: (id: string) => void;
  onReply: (text: string) => Promise<string | undefined>;
  onResolve: (resolved: boolean) => void;
}

export const isDetached = (t: ThreadView, m: ModelView) =>
  t.on !== undefined && !m.elements.some((e) => e.id === t.on) && !m.edges.some((e) => e.id === t.on) && !m.groups.some((g) => g.id === t.on);

export const Thread = ({ t, model, now, showPin, colorOf, onGo, onReply, onResolve }: ThreadProps) => {
  const [replying, setReplying] = useState(false);
  const detached = isDetached(t, model);
  const line = (by: string, at: string, text: string, key: string, agent?: boolean) => (
    <div className={`cg-comment${agent ? " is-agent" : ""}`} key={key}>
      <header>
        <span className="cg-comment__who" style={{ "--peer": agent ? "#315cfd" : (colorOf(by) ?? "var(--text-muted)") } as CSSProperties}>
          {agent && <SparkIcon />}
          {agent && by.toLowerCase() === "claude" ? "Claude" : by}
        </span>
        <time dateTime={at}>{ago(at, now)}</time>
      </header>
      <p>{text}</p>
    </div>
  );
  return (
    <article className={`cg-thread${t.resolved ? " is-resolved" : ""}${detached ? " is-detached" : ""}`}>
      {showPin && (
        <div className="cg-thread__pin">
          {t.on === undefined ? (
            <span className="muted">On the whole model</span>
          ) : detached ? (
            <span title="What it was pinned to is no longer in the model">
              <b>{t.name ?? t.on}</b> <span className="cg-tag">detached</span>
            </span>
          ) : (
            <button className="text-link" onClick={() => onGo(t.on!)}>
              {model.elements.find((e) => e.id === t.on)?.name ?? model.groups.find((g) => g.id === t.on)?.name ?? t.name ?? t.on}
            </button>
          )}
        </div>
      )}
      {line(t.by, t.at, t.text, t.id, t.agent)}
      {t.replies.map((r) => line(r.by, r.at, r.text, r.id, r.agent))}
      <footer className="cg-thread__actions">
        {t.resolved ? (
          <>
            <span className="muted small">Resolved by {t.resolvedBy}</span>
            <button className="text-link" onClick={() => onResolve(false)}>
              Reopen
            </button>
          </>
        ) : (
          <>
            <button className="text-link" onClick={() => setReplying((r) => !r)}>
              Reply
            </button>
            <button className="text-link" onClick={() => onResolve(true)}>
              Resolve
            </button>
          </>
        )}
      </footer>
      {replying && !t.resolved && (
        <Composer
          autoFocus
          cta="Reply"
          placeholder="Reply"
          onSubmit={async (text) => {
            const e = await onReply(text);
            if (!e) setReplying(false);
            return e;
          }}
        />
      )}
    </article>
  );
};

export const CommentIcon = () => (
  <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round">
    <path d="M2.5 3.5h11v7h-6l-3 2.5v-2.5h-2z" />
  </svg>
);

export const LaserIcon = () => (
  <svg viewBox="0 0 20 20" width="17" height="17" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
    <circle cx="13.5" cy="6.5" r="2.5" fill="currentColor" stroke="none" />
    <path d="M3 17 11.5 8.5M15.8 2.6l.9-.9M17.4 6.5h1.2M15.8 10.4l.9.9M13.5 1.1V0" />
  </svg>
);
