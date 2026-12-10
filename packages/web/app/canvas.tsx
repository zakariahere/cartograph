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
  useReactFlow,
} from "@xyflow/react";
import { type CSSProperties, memo, useEffect, useMemo, useRef, useState } from "react";
import type { BadgeView, ElementView, FindingView, KindInfo, ModelView, Severity } from "../src/protocol.ts";
import { type Layout, NODE_H, NODE_W, type Point, badgesOf } from "./layout.ts";

export type Selection = { type: "element" | "edge" | "group"; id: string } | null;

type ElementData = {
  el: ElementView;
  kind?: KindInfo;
  findings: readonly FindingView[];
  badges: readonly BadgeView[];
  ghost: boolean;
};
type GroupData = { name: string; id: string; count: number; depth: number; ghost: boolean; worst?: Severity };
type FlowEdgeData = { points: readonly Point[]; label: string; labelAt?: Point; badges: readonly BadgeView[]; dashed: boolean; ghost: boolean; dim: boolean };

/** Overlay badges: what protects a route or a box, and what is missing. */
export const Badges = ({ badges, className = "" }: { badges: readonly BadgeView[]; className?: string }) =>
  badges.length === 0 ? null : (
    <span className={`cg-badges ${className}`}>
      {badges.map((b, i) => (
        <span key={i} className={`cg-ob tone-${b.tone}`} title={b.title ?? b.text}>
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
  const { el, kind, findings, badges } = data;
  const sev = worst(findings);
  const style = {
    "--k-stroke": kind?.stroke ?? "var(--border-strong)",
    "--k-fill": kind?.fill ?? "var(--surface-raised)",
  } as CSSProperties;
  const tally = findings.length === 1 ? findings[0]!.message : `${findings.length} findings: ${findings.map((f) => f.message).join("; ")}`;
  return (
    <div className={`box shape-${kind?.shape ?? "rectangle"}${sev ? ` has-${sev}` : ""}`} style={style}>
      <Handle type="target" position={Position.Left} isConnectable={false} />
      <div className="box__kind">{sentence(kind?.label ?? el.kind)}</div>
      <div className="box__name">{el.name}</div>
      <div className="box__props">{summary(el) || el.id}</div>
      {sev && (
        <span className={`box__flag sev-${sev}`} title={tally}>
          <span className="bk-badge__dot" />
          {findings.length}
          <span className="bk-sr-only">{findings.length === 1 ? " finding" : " findings"}</span>
        </span>
      )}
      <Badges badges={badges} className="box__badges" />
      <Handle type="source" position={Position.Right} isConnectable={false} />
    </div>
  );
});

const GroupBox = memo(({ data }: NodeProps<GroupNode>) => (
  <div className={`grp depth-${Math.min(data.depth, 2)}`}>
    <div className="grp__head">
      <span className="grp__name">{data.name}</span>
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
}

export const Canvas = ({ model, layout, selection, onSelect, onScope, flashing, pointed, fitRequest, theme, spotlight }: CanvasProps) => {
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
        data: { id: g.id, name: g.name, depth: g.depth, ghost: g.ghost, count: model.elements.filter((e) => e.group === g.id).length },
        selectable: true,
        draggable: false,
        className: [g.ghost ? "ghost" : "", selection?.type === "group" && selection.id === g.id ? "is-selected" : "", pointed.has(g.id) ? "pointed" : ""].join(" "),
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
        height: NODE_H,
        data: { el: p.el, ...(model.kinds[p.el.kind] ? { kind: model.kinds[p.el.kind]! } : {}), findings: findingsBy.get(p.el.id) ?? [], badges: badgesOf(model, p.el.id), ghost: p.ghost },
        draggable: false,
        selected: selection?.type === "element" && selection.id === p.el.id,
        className: [p.ghost ? "ghost" : "", dim ? "dim" : "", flashing.has(p.el.id) ? "flash" : "", pointed.has(p.el.id) ? "pointed" : ""].join(" "),
        zIndex: 10,
      };
    });
    return [...groups, ...els];
  }, [layout, model, findingsBy, selection, focus, flashing, pointed]);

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
          className: [e.ghost ? "ghost" : "", dim ? "dim" : "", lit ? "lit" : "", flashing.has(e.edge.id) ? "flash" : "", pointed.has(e.edge.id) ? "pointed" : ""].join(" "),
          zIndex: 5,
        };
      }),
    [layout, selection, focus, flashing, pointed],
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
      abs.set(e.el.id, { x: e.x + (p?.x ?? 0), y: e.y + (p?.y ?? 0), w: NODE_W, h: NODE_H });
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

  useEffect(() => {
    if (!ready) return;
    const picked = fitRequest.ids.map((id) => boxesRef.current.get(id)).filter((b) => b !== undefined);
    const rect = picked.length
      ? (() => {
          const x = Math.min(...picked.map((b) => b.x));
          const y = Math.min(...picked.map((b) => b.y));
          return { x, y, width: Math.max(...picked.map((b) => b.x + b.w)) - x, height: Math.max(...picked.map((b) => b.y + b.h)) - y };
        })()
      : { x: 0, y: 0, width: size.current.w, height: size.current.h };
    const pad = picked.length ? 160 : 24;
    void flow.fitBounds(
      { x: rect.x - pad, y: rect.y - pad, width: rect.width + 2 * pad, height: rect.height + 2 * pad },
      { duration: 450 },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, fitRequest.n]);

  return (
    <ReactFlow
      nodes={nodes}
      edges={edges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      nodesDraggable={false}
      nodesConnectable={false}
      edgesReconnectable={false}
      elementsSelectable
      minZoom={0.15}
      maxZoom={2.5}
      forceColorMode={theme}
      proOptions={{ hideAttribution: true }}
      onInit={() => setReady(true)}
      onNodeClick={(_, n) => onSelect(n.type === "group" ? { type: "group", id: n.id.slice(2) } : { type: "element", id: n.id })}
      onNodeDoubleClick={(_, n) => n.type === "group" && onScope(n.id.slice(2))}
      onEdgeClick={(_, e) => onSelect({ type: "edge", id: e.id })}
      onPaneClick={() => onSelect(null)}
    >
      <Background variant={BackgroundVariant.Dots} gap={22} size={1.2} />
      {model.elements.length > 25 && <MiniMap pannable zoomable nodeStrokeWidth={2} nodeClassName={(n) => (n.type === "group" ? "mm-group" : "mm-node")} />}
      <Controls showInteractive={false} position="bottom-left" />
    </ReactFlow>
  );
};
