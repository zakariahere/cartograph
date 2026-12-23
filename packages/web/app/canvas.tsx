import {
  Background,
  BackgroundVariant,
  type Edge,
  type EdgeProps,
  EdgeLabelRenderer,
  Controls,
  Handle,
  MarkerType,
  MiniMap,
  type Node,
  type NodeProps,
  Position,
  ReactFlow,
  ViewportPortal,
  useReactFlow,
} from "@xyflow/react";
import type React from "react";
import { type CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react";
import type { BadgeView, ElementView, FindingView, KindInfo, ModelView, PeerState, Severity } from "../src/protocol.ts";
import { CommentIcon, CursorLayer, LaserLayer } from "./collab.tsx";
import { type Layout, NODE_W, type Point, badgesOf } from "./layout.ts";
import { DRAG_TYPE, type Picked, decodePick } from "./palette.tsx";
import type { Sketch } from "./sketch.ts";

export type Selection = { type: "element" | "edge" | "group"; id: string } | null;

/** Someone else selecting (or editing) a box. */
export type Mark = { readonly name: string; readonly color: string; readonly editing?: boolean; readonly agent?: boolean };

type ElementData = {
  el: ElementView;
  kind?: KindInfo;
  findings: readonly FindingView[];
  badges: readonly BadgeView[];
  ghost: boolean;
  marks: readonly Mark[];
  /** Open comment threads pinned here. */
  pins: number;
  /** Hand editing is on: the right edge is a handle to drag a connection from. */
  connectable: boolean;
  /** Why nothing on the map can take a connection from here yet. */
  lonely?: string;
};
type GroupData = { name: string; id: string; count: number; depth: number; ghost: boolean; worst?: Severity; marks: readonly Mark[]; pins: number };

/** Who else has this selected: a ring in their colour and their name on a tab. */
const Marks = ({ marks }: { marks: readonly Mark[] }) =>
  marks.length === 0 ? null : (
    <span className="cg-marks">
      {marks.slice(0, 3).map((m, i) => (
        <span key={i} className={`cg-mark${m.agent ? " is-agent" : ""}`} style={{ "--peer": m.color } as CSSProperties}>
          {m.name}
          {m.editing ? " ✎" : ""}
        </span>
      ))}
      {marks.length > 3 && <span className="cg-mark">+{marks.length - 3}</span>}
    </span>
  );

const Pin = ({ n }: { n: number }) =>
  n === 0 ? null : (
    <span className="cg-pin" title={`${n} open comment${n === 1 ? "" : "s"}`}>
      <CommentIcon />
      {n}
    </span>
  );
type FlowEdgeData = { points: readonly Point[]; label: string; labelAt?: Point; badges: readonly BadgeView[]; dashed: boolean; ghost: boolean; dim: boolean };

/** Overlay badges: what protects a route or a box, and what is missing. */
export const Badges = ({ badges, className = "" }: { badges: readonly BadgeView[]; className?: string }) =>
  badges.length === 0 ? null : (
    <span className={`cg-badges ${className}`}>
      {badges.map((b, i) => (
        <span key={i} className={`cg-ob tone-${b.tone}`} title={b.title ? `${b.text}\n${b.title}` : b.text}>
          {b.text}
        </span>
      ))}
    </span>
  );

type ElementNode = Node<ElementData, "element">;
type GroupNode = Node<GroupData, "group">;
type FlowEdge = Edge<FlowEdgeData, "flow">;

const SEV_RANK: Record<Severity, number> = { error: 0, warn: 1, info: 2 };
const worst = (fs: readonly FindingView[]): Severity | undefined =>
  fs.length ? [...fs].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])[0]!.severity : undefined;

/** First stored props, short keys: what an architect scans for on a box. */
const summary = (el: ElementView): string =>
  el.props
    .filter((p) => !p.defaulted)
    .map((p) => `${p.short ?? p.key}=${p.value}`)
    .filter((s) => s.length <= 24)
    .slice(0, 3)
    .join("  ");

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

const ElementBox = memo(({ data }: NodeProps<ElementNode>) => {
  const { el, kind, findings, badges, marks, pins } = data;
  const sev = worst(findings);
  const style = {
    "--k-stroke": kind?.stroke ?? "var(--border-strong)",
    "--k-fill": kind?.fill ?? "var(--surface-raised)",
    ...(marks.length ? { "--peer": marks[0]!.color } : {}),
  } as CSSProperties;
  const tally = findings.length === 1 ? findings[0]!.message : `${findings.length} findings: ${findings.map((f) => f.message).join("; ")}`;
  return (
    <>
    <Marks marks={marks} />
    <Pin n={pins} />
    {/* outside the box: it clips its overflow, and a handle sits half over the edge */}
    <Handle type="target" position={Position.Left} isConnectable={false} />
    <Handle
      type="source"
      position={Position.Right}
      isConnectable={data.connectable}
      className={data.lonely ? "is-lonely" : undefined}
      title={data.connectable ? (data.lonely ?? "Drag onto another box to connect them") : undefined}
    />
    <div className={`box shape-${kind?.shape ?? "rectangle"}${sev ? ` has-${sev}` : ""}${marks.length ? " is-marked" : ""}`} style={style}>
      <div className="box__kind">{sentence(kind?.label ?? el.kind)}</div>
      <div className="box__name">{el.name}</div>
      <div className="box__props" title={summary(el)}>{summary(el) || el.id}</div>
      {sev && (
        <span className={`box__flag sev-${sev}`} title={tally}>
          <span className="bk-badge__dot" />
          {findings.length}
          <span className="bk-sr-only">{findings.length === 1 ? " finding" : " findings"}</span>
        </span>
      )}
      <Badges badges={badges} className="box__badges" />
    </div>
    </>
  );
});

const GroupBox = memo(({ data }: NodeProps<GroupNode>) => (
  <div className={`grp depth-${Math.min(data.depth, 2)}${data.marks.length ? " is-marked" : ""}`} style={data.marks.length ? ({ "--peer": data.marks[0]!.color } as CSSProperties) : undefined}>
    <Marks marks={data.marks} />
    <div className="grp__head">
      <span className="grp__name">{data.name}</span>
      <Pin n={data.pins} />
      <span className="grp__meta">
        {data.count} {data.count === 1 ? "element" : "elements"}
      </span>
    </div>
  </div>
));

/** Rounded orthogonal polyline through ELK's points. */
const roundedPath = (pts: readonly Point[], r = 10): string => {
  if (pts.length < 2) return "";
  let d = `M ${pts[0]!.x} ${pts[0]!.y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1]!;
    const b = pts[i]!;
    const c = pts[i + 1]!;
    const r1 = Math.min(r, Math.hypot(b.x - a.x, b.y - a.y) / 2, Math.hypot(c.x - b.x, c.y - b.y) / 2);
    const ux = Math.sign(b.x - a.x);
    const uy = Math.sign(b.y - a.y);
    const vx = Math.sign(c.x - b.x);
    const vy = Math.sign(c.y - b.y);
    d += ` L ${b.x - ux * r1} ${b.y - uy * r1} Q ${b.x} ${b.y} ${b.x + vx * r1} ${b.y + vy * r1}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d} L ${last.x} ${last.y}`;
};

/**
 * An edge is a signal route: a hairline at rest, electric when it is part of what you look at,
 * and an ice pulse travels it in the direction of the data when it changes or someone points at it.
 */
const FlowEdgeView = memo(({ id, data, markerEnd, selected }: EdgeProps<FlowEdge>) => {
  if (!data) return null;
  const path = roundedPath(data.points);
  return (
    <>
      <path id={id} className={`flow-edge${data.dashed ? " dashed" : ""}${selected ? " selected" : ""}`} d={path} markerEnd={markerEnd} fill="none" />
      <path d={path} className="flow-edge__pulse" pathLength={1} fill="none" />
      <path d={path} className="flow-edge__hit" fill="none" />
      {data.labelAt && (
        <EdgeLabelRenderer>
          <div className={`edge-label-stack${data.dim ? " dim" : ""}`} style={{ transform: `translate(-50%, -50%) translate(${data.labelAt.x}px, ${data.labelAt.y}px)` }}>
            <span className="edge-label">{data.label}</span>
            <Badges badges={data.badges} />
          </div>
        </EdgeLabelRenderer>
      )}
    </>
  );
});

const nodeTypes = { element: ElementBox, group: GroupBox };
const edgeTypes = { flow: FlowEdgeView };

export interface CanvasProps {
  readonly model: ModelView;
  readonly layout: Layout;
  readonly selection: Selection;
  readonly onSelect: (s: Selection) => void;
  readonly onScope: (group: string) => void;
  /** Ids that changed just now: they flash. */
  readonly flashing: ReadonlySet<string>;
  /** Ids someone is pointing at: they pulse. */
  readonly pointed: ReadonlySet<string>;
  /** Bumped to ask for a zoom to fit, with the ids to fit (all when empty). */
  readonly fitRequest: { n: number; ids: readonly string[] };
  readonly theme: "light" | "dark";
  /** Ids an overlay puts in the spotlight (a flow): the rest steps back while nothing is selected. */
  readonly spotlight?: ReadonlySet<string>;
  /** Others' selections, by id. */
  readonly marks: ReadonlyMap<string, readonly Mark[]>;
  /** Open comment threads, by the id they are pinned to. */
  readonly pins: ReadonlyMap<string, number>;
  /** Agent cursors held on a box while the page replays their last change. */
  readonly override: Readonly<Record<string, string>>;
  readonly ghosts: Readonly<Record<string, PeerState>>;
  /** The laser is on: moving the pointer draws a fading trail everyone sees. */
  readonly laser: boolean;
  /** This tab's pointer in model coordinates, or null when it left the map. */
  readonly onPointer: (p: { x: number; y: number } | null) => void;
  readonly onLaser: (p: { x: number; y: number }) => void;
  /** The centre of the viewport in model coordinates, and the zoom, after every move. */
  readonly onView: (v: { x: number; y: number; zoom: number }) => void;
  /** The user panned or zoomed themselves: following stops. */
  readonly onUserMove: () => void;
  /** Someone's view to mirror, while following them. */
  readonly follow?: { x: number; y: number; zoom: number };
  /** What Claude is writing right now: drawn as sketches over the layout, names live. */
  readonly sketch?: Sketch;
  /** Pixels at the bottom of the stage that something floats over (Claude's conversation): fits stay above them. */
  readonly insetBottom?: number;
  /** Hand editing: drops from the palette and connections dragged between boxes. Absent = look, do not touch. */
  readonly editing?: CanvasEditing;
}

/** Points are in pixels from the canvas's top left corner, where a popover goes. */
export interface CanvasEditing {
  /** Something from the palette was dropped, inside `group` (the innermost one under it) or on the open map. */
  readonly onDrop: (pick: Picked, at: { x: number; y: number }, group?: string) => void;
  /** The boxes a connection from `from` may end at, to light them up while dragging. */
  readonly targets: (from: string) => ReadonlySet<string>;
  /** Why nothing on the map can take a connection from this box ("add a topic first"), or nothing when something can. */
  readonly lonely: (id: string) => string | undefined;
  /** A drag started from a box nothing can take: say why, now, not after the drop. */
  readonly onLonely: (reason: string) => void;
  readonly onConnect: (from: string, to: string, at: { x: number; y: number }) => void;
}

export const Canvas = ({
  model,
  layout,
  selection,
  onSelect,
  onScope,
  flashing,
  pointed,
  fitRequest,
  theme,
  spotlight,
  marks,
  pins,
  override,
  ghosts,
  laser,
  onPointer,
  onLaser,
  onView,
  onUserMove,
  follow,
  sketch,
  insetBottom = 0,
  editing,
}: CanvasProps) => {
  // while a connection is dragged: where from, and which boxes would take it
  const [connecting, setConnecting] = useState<{ from: string; ok: ReadonlySet<string> }>();
  // names and props type in without a relayout: the boxes read them from the sketch
  const liveEls = useMemo(() => {
    const m = new Map<string, ElementView>();
    if (sketch) for (const e of sketch.model.elements) if (sketch.drawing.has(e.id) || sketch.touching.has(e.id)) m.set(e.id, e);
    return m;
  }, [sketch]);
  const sketchClass = (id: string) =>
    !sketch
      ? ""
      : [
          sketch.drawing.has(id) ? "sketch" : "",
          sketch.touching.has(id) ? "sketch-touch" : "",
          sketch.doomed.has(id) ? "doomed" : "",
          sketch.failed.has(id) ? "sketch-failed" : "",
          sketch.at === id ? "sketch-at" : "",
        ].join(" ");
  const findingsBy = useMemo(() => {
    const m = new Map<string, FindingView[]>();
    for (const f of model.findings) {
      const at = f.subjects[0];
      if (at) m.set(at, [...(m.get(at) ?? []), f]);
    }
    return m;
  }, [model]);

  // the neighbourhood of the selection stays lit, the rest steps back
  const focus = useMemo(() => {
    if (!selection) return spotlight && spotlight.size ? { ids: spotlight, edges: spotlight } : undefined;
    if (selection.type === "element") {
      const ids = new Set([selection.id]);
      const edges = new Set<string>();
      for (const e of model.edges)
        if (e.from === selection.id || e.to === selection.id) {
          ids.add(e.from).add(e.to);
          edges.add(e.id);
        }
      return { ids, edges };
    }
    if (selection.type === "edge") {
      const e = model.edges.find((x) => x.id === selection.id);
      return e ? { ids: new Set([e.from, e.to]), edges: new Set([e.id]) } : undefined;
    }
    return undefined;
  }, [selection, model, spotlight]);

  // boxes nothing on the map can connect to: their handle says so before anyone tries
  const lonely = useMemo(() => {
    const out = new Map<string, string>();
    if (editing) for (const p of layout.elements) {
      const why = editing.lonely(p.el.id);
      if (why) out.set(p.el.id, why);
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, model, !!editing]);

  const nodes = useMemo<(ElementNode | GroupNode)[]>(() => {
    const groups: GroupNode[] = [...layout.groups]
      .sort((a, b) => a.depth - b.depth)
      .map((g) => ({
        id: `g:${g.id}`,
        type: "group",
        position: { x: g.x, y: g.y },
        ...(g.parent ? { parentId: `g:${g.parent}` } : {}),
        width: g.w,
        height: g.h,
        data: { id: g.id, name: g.name, depth: g.depth, ghost: g.ghost, count: model.elements.filter((e) => e.group === g.id).length, marks: marks.get(g.id) ?? [], pins: pins.get(g.id) ?? 0 },
        selectable: true,
        draggable: false,
        className: [g.ghost ? "ghost" : "", selection?.type === "group" && selection.id === g.id ? "is-selected" : "", pointed.has(g.id) ? "pointed" : "", sketchClass(g.id)].join(" "),
        zIndex: g.depth,
      }));
    const els: ElementNode[] = layout.elements.map((p) => {
      const dim = focus && !focus.ids.has(p.el.id);
      return {
        id: p.el.id,
        type: "element",
        position: { x: p.x, y: p.y },
        ...(p.parent ? { parentId: `g:${p.parent}` } : {}),
        width: NODE_W,
        height: p.h,
        data: {
          el: liveEls.get(p.el.id) ?? p.el,
          ...(model.kinds[p.el.kind] ? { kind: model.kinds[p.el.kind]! } : {}),
          findings: findingsBy.get(p.el.id) ?? [],
          badges: badgesOf(model, p.el.id),
          ghost: p.ghost,
          marks: marks.get(p.el.id) ?? [],
          pins: pins.get(p.el.id) ?? 0,
          connectable: !!editing,
          ...(editing && lonely.has(p.el.id) ? { lonely: lonely.get(p.el.id)! } : {}),
        },
        draggable: false,
        selected: selection?.type === "element" && selection.id === p.el.id,
        className: [
          p.ghost ? "ghost" : "",
          dim ? "dim" : "",
          flashing.has(p.el.id) ? "flash" : "",
          pointed.has(p.el.id) ? "pointed" : "",
          sketchClass(p.el.id),
          connecting ? (connecting.from === p.el.id ? "is-source" : connecting.ok.has(p.el.id) ? "can-take" : "cannot-take") : "",
        ].join(" "),
        zIndex: 10,
      };
    });
    return [...groups, ...els];
  }, [layout, model, findingsBy, selection, focus, flashing, pointed, marks, pins, liveEls, sketch, editing, connecting, lonely]);

  const edges = useMemo<FlowEdge[]>(
    () =>
      layout.edges.map((e) => {
        const lit = focus?.edges.has(e.edge.id);
        const dim = focus && !lit;
        return {
          id: e.edge.id,
          type: "flow",
          source: e.source,
          target: e.target,
          data: { points: e.points, label: e.label, ...(e.labelAt ? { labelAt: e.labelAt } : {}), badges: e.badges, dashed: e.dashed, ghost: e.ghost, dim: !!dim },
          selected: selection?.type === "edge" && selection.id === e.edge.id,
          markerEnd: { type: MarkerType.ArrowClosed, width: 14, height: 14 },
          className: [e.ghost ? "ghost" : "", dim ? "dim" : "", lit ? "lit" : "", flashing.has(e.edge.id) ? "flash" : "", pointed.has(e.edge.id) ? "pointed" : "", sketchClass(e.edge.id)].join(" "),
          zIndex: 5,
        };
      }),
    [layout, selection, focus, flashing, pointed, sketch],
  );

  const flow = useReactFlow();
  const [ready, setReady] = useState(false);
  // absolute boxes straight from the layout: fitting needs no measuring, so it never fits half a graph
  const boxes = useMemo(() => {
    const abs = new Map<string, { x: number; y: number; w: number; h: number }>();
    for (const g of [...layout.groups].sort((a, b) => a.depth - b.depth)) {
      const p = g.parent ? abs.get(g.parent) : undefined;
      abs.set(g.id, { x: g.x + (p?.x ?? 0), y: g.y + (p?.y ?? 0), w: g.w, h: g.h });
    }
    for (const e of layout.elements) {
      const p = e.parent ? abs.get(e.parent) : undefined;
      abs.set(e.el.id, { x: e.x + (p?.x ?? 0), y: e.y + (p?.y ?? 0), w: NODE_W, h: e.h });
    }
    for (const e of layout.edges) {
      if (!e.points.length) continue;
      const xs = e.points.map((p) => p.x);
      const ys = e.points.map((p) => p.y);
      abs.set(e.edge.id, { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) });
    }
    return abs;
  }, [layout]);
  const boxesRef = useRef(boxes);
  boxesRef.current = boxes;
  const size = useRef({ w: layout.width, h: layout.height });
  size.current = { w: layout.width, h: layout.height };
  const inset = useRef(insetBottom);
  inset.current = insetBottom;

  useEffect(() => {
    if (!ready) return;
    const picked = fitRequest.ids.map((id) => boxesRef.current.get(id)).filter((b) => b !== undefined);
    // a few boxes never fill the screen: at least this much of the map stays around them
    const MIN_W = 760;
    const MIN_H = 460;
    const rect = picked.length
      ? (() => {
          const x0 = Math.min(...picked.map((b) => b.x));
          const y0 = Math.min(...picked.map((b) => b.y));
          const w = Math.max(...picked.map((b) => b.x + b.w)) - x0;
          const h = Math.max(...picked.map((b) => b.y + b.h)) - y0;
          const width = Math.max(w + 320, MIN_W);
          const height = Math.max(h + 320, MIN_H);
          return { x: x0 + w / 2 - width / 2, y: y0 + h / 2 - height / 2, width, height };
        })()
      : { x: -24, y: -24, width: size.current.w + 48, height: size.current.h + 48 };
    // keep what is fitted above whatever floats over the bottom of the stage
    const stageH = wrap.current?.clientHeight ?? 0;
    const covered = stageH > 0 ? Math.min(0.6, inset.current / stageH) : 0;
    void flow.fitBounds({ ...rect, height: rect.height / (1 - covered) }, { duration: 450 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, fitRequest.n]);

  // follow mode: mirror their centre and zoom; our own moves report back as our view
  useEffect(() => {
    if (!ready || !follow) return;
    void flow.setCenter(follow.x, follow.y, { zoom: follow.zoom, duration: 180 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, follow?.x, follow?.y, follow?.zoom]);

  const stageSize = useRef({ w: 0, h: 0 });
  const wrap = useRef<HTMLDivElement>(null);
  const reportView = (vp: { x: number; y: number; zoom: number }) => {
    const el = wrap.current;
    if (!el) return;
    stageSize.current = { w: el.clientWidth, h: el.clientHeight };
    onView({ x: Math.round((el.clientWidth / 2 - vp.x) / vp.zoom), y: Math.round((el.clientHeight / 2 - vp.y) / vp.zoom), zoom: Math.round(vp.zoom * 1000) / 1000 });
  };

  const local = (clientX: number, clientY: number) => {
    const r = wrap.current?.getBoundingClientRect();
    return { x: clientX - (r?.left ?? 0), y: clientY - (r?.top ?? 0) };
  };

  /** The innermost group under a point of the map: the box it is on belongs to one, else the deepest frame around it. */
  const groupAt = (p: Point): string | undefined => {
    const inside = (b?: { x: number; y: number; w: number; h: number }) => !!b && p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h;
    const onBox = layout.elements.find((e) => inside(boxes.get(e.el.id)));
    if (onBox) return onBox.el.group;
    return [...layout.groups].sort((a, b) => b.depth - a.depth).find((g) => !g.ghost && inside(boxes.get(g.id)))?.id;
  };

  const dropHandlers = editing
    ? {
        onDragOver: (e: React.DragEvent) => {
          if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        },
        onDrop: (e: React.DragEvent) => {
          const pick = decodePick(e.dataTransfer.getData(DRAG_TYPE));
          if (!pick) return;
          e.preventDefault();
          e.stopPropagation();
          editing.onDrop(pick, local(e.clientX, e.clientY), groupAt(flow.screenToFlowPosition({ x: e.clientX, y: e.clientY })));
        },
      }
    : {};

  return (
    <div
      ref={wrap}
      className={`cg-flow${laser ? " is-laser" : ""}${editing ? " is-editable" : ""}${connecting ? " is-connecting" : ""}${sketch && (sketch.drawing.size || sketch.touching.size || sketch.doomed.size) ? " is-sketching" : ""}`}
      onPointerMove={(e) => {
        const p = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
        onPointer(p);
        if (laser) onLaser(p);
      }}
      onPointerLeave={() => onPointer(null)}
      {...dropHandlers}
    >
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable={false}
      nodesConnectable={!!editing}
      edgesReconnectable={false}
      deleteKeyCode={null}
      // layers are set here, not computed: group frames 0-2, edges 5, boxes 10. React Flow's own mode lifts an edge
      // above its nodes, and then an edge leaving a box covers the handle you drag a connection from.
      zIndexMode="manual"
      connectionLineStyle={{ stroke: "var(--electric)", strokeWidth: 2, strokeDasharray: "6 5" }}
      onConnectStart={(_, p) => {
        if (!editing || !p.nodeId) return;
        const why = lonely.get(p.nodeId);
        if (why) editing.onLonely(why);
        setConnecting({ from: p.nodeId, ok: editing.targets(p.nodeId) });
      }}
      onConnectEnd={(event, state) => {
        setConnecting(undefined);
        const from = state.fromNode?.id;
        if (!editing || !from) return;
        const pt = "changedTouches" in event ? event.changedTouches[0] : event;
        if (!pt) return;
        // a drop anywhere on a box counts, not only on its handle
        let to = state.toNode?.type === "element" ? state.toNode.id : undefined;
        to ??= document
          .elementsFromPoint(pt.clientX, pt.clientY)
          .map((n) => n.closest(".react-flow__node-element"))
          .find((n) => n !== null)
          ?.getAttribute("data-id") ?? undefined;
        if (to && to !== from) editing.onConnect(from, to, local(pt.clientX, pt.clientY));
      }}
      elementsSelectable
      minZoom={0.15}
      maxZoom={2.5}
      forceColorMode={theme}
      proOptions={{ hideAttribution: true }}
      onInit={(f) => {
        setReady(true);
        reportView(f.getViewport());
      }}
      onMoveStart={(event) => event && onUserMove()}
      onMoveEnd={(_, vp) => reportView(vp)}
      onMove={(_, vp) => reportView(vp)}
      onNodeClick={(_, n) => onSelect(n.type === "group" ? { type: "group", id: n.id.slice(2) } : { type: "element", id: n.id })}
      onNodeDoubleClick={(_, n) => n.type === "group" && onScope(n.id.slice(2))}
      onEdgeClick={(_, e) => onSelect({ type: "edge", id: e.id })}
      onPaneClick={() => onSelect(null)}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} />
      {model.elements.length > 25 && <MiniMap pannable zoomable nodeStrokeWidth={2} nodeClassName={(n) => (n.type === "group" ? "mm-group" : "mm-node")} />}
      <Controls showInteractive={false} position="bottom-left" />
      <ViewportPortal>
        <LaserLayer />
        <CursorLayer model={model.name} boxes={boxes} override={override} ghosts={ghosts} />
      </ViewportPortal>
    </ReactFlow>
    </div>
  );
};
