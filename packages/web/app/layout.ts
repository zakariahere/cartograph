import ELK from "elkjs/lib/elk.bundled.js";
import type { ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api";
import type { BadgeView, EdgeView, ElementView, ModelView } from "../src/protocol.ts";

/**
 * The model has no coordinates, on purpose: a picture is a render, never the source.
 * ELK's layered algorithm places everything from the data flow (left to right),
 * with groups as real containers and orthogonal edges routed around them.
 */

export const NODE_W = 224;
/** A box without badges. Each row of badges adds BOX_BADGE_ROW_H. */
export const NODE_H = 84;
const BOX_BADGE_ROW_H = 22;
const GROUP_PAD = "[top=44,left=20,bottom=20,right=20]";
const LABEL_H = 18;
const BADGE_ROW_H = 20;
const labelWidth = (s: string) => Math.ceil(s.length * 6.6) + 14;
const badgeWidth = (b: BadgeView) => Math.ceil(b.text.length * 6.4) + 14;
const badgesWidth = (bs: readonly BadgeView[]) => bs.reduce((w, b) => w + badgeWidth(b) + 4, 0);

/** Tall enough for its badges, wrapped as styles.css wraps them; one wider than the box is cut there. */
export const boxHeight = (badges: readonly BadgeView[], shape = "rectangle"): number => {
  const room = NODE_W - 2 * (shape === "rectangle" ? 17 : 29);
  let rows = 0;
  let used = Infinity;
  for (const b of badges) {
    const w = Math.min(room, badgeWidth(b));
    if (used + 4 + w > room) {
      rows++;
      used = w;
    } else used += 4 + w;
  }
  return NODE_H + rows * BOX_BADGE_ROW_H;
};

/** Every overlay's badges for one id, in add-on order. */
export const badgesOf = (m: ModelView, id: string): BadgeView[] => m.overlays.flatMap((o) => o.badges[id] ?? []);

/**
 * The model without the kinds of some add-ons: hide the physical layers to read the logical
 * design alone, or the reverse. Edges go with either end; findings and overlays stay as they are.
 */
export const withoutLayers = (m: ModelView, hidden: ReadonlySet<string>): ModelView => {
  if (hidden.size === 0) return m;
  const elements = m.elements.filter((e) => !hidden.has(m.kinds[e.kind]?.addon ?? ""));
  const shown = new Set(elements.map((e) => e.id));
  return { ...m, elements, edges: m.edges.filter((e) => shown.has(e.from) && shown.has(e.to)) };
};

export interface Point {
  x: number;
  y: number;
}

export interface PlacedElement {
  readonly el: ElementView;
  /** Relative to the parent group when there is one, as React Flow wants it. */
  readonly x: number;
  readonly y: number;
  readonly h: number;
  readonly parent?: string;
  readonly ghost: boolean;
}

export interface PlacedGroup {
  readonly id: string;
  readonly name: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly parent?: string;
  readonly depth: number;
  readonly ghost: boolean;
}

export interface PlacedEdge {
  readonly edge: EdgeView;
  /** Ends in data-flow order: the arrow points at `target`. */
  readonly source: string;
  readonly target: string;
  /** Absolute polyline from ELK, start to end. */
  readonly points: readonly Point[];
  readonly label: string;
  readonly labelAt?: Point;
  /** Overlay badges, drawn under the label; ELK reserves room for them. */
  readonly badges: readonly BadgeView[];
  readonly dashed: boolean;
  readonly ghost: boolean;
}

export type Direction = "RIGHT" | "DOWN";

export interface Layout {
  readonly elements: readonly PlacedElement[];
  readonly groups: readonly PlacedGroup[];
  readonly edges: readonly PlacedEdge[];
  readonly direction: Direction;
  readonly width: number;
  readonly height: number;
}

/** What to draw for a scope: the group's elements, plus their direct neighbours as ghosts. */
export const visibleSet = (m: ModelView, scope?: string): { shown: Set<string>; ghosts: Set<string> } => {
  if (!scope) return { shown: new Set(m.elements.map((e) => e.id)), ghosts: new Set() };
  const groups = new Set([scope]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const g of m.groups)
      if (g.parent && groups.has(g.parent) && !groups.has(g.id)) {
        groups.add(g.id);
        grew = true;
      }
  }
  const shown = new Set(m.elements.filter((e) => e.group && groups.has(e.group)).map((e) => e.id));
  const ghosts = new Set<string>();
  for (const e of m.edges) {
    if (shown.has(e.from) && !shown.has(e.to)) ghosts.add(e.to);
    if (shown.has(e.to) && !shown.has(e.from)) ghosts.add(e.from);
  }
  return { shown, ghosts };
};

const elk = new ELK();

export const layout = async (m: ModelView, scope: string | undefined, direction: Direction): Promise<Layout> => {
  const { shown, ghosts } = visibleSet(m, scope);
  const drawn = m.elements.filter((e) => shown.has(e.id) || ghosts.has(e.id));
  const ids = new Set(drawn.map((e) => e.id));
  const groupById = new Map(m.groups.map((g) => [g.id, g]));

  // groups that hold something drawn, with their ancestors
  const usedGroups = new Set<string>();
  for (const e of drawn) for (let g = e.group; g && !usedGroups.has(g); g = groupById.get(g)?.parent) usedGroups.add(g);

  const groupNode = (id: string): ElkNode => ({
    id: `g:${id}`,
    layoutOptions: { "elk.padding": GROUP_PAD },
    children: [
      ...m.groups.filter((g) => g.parent === id && usedGroups.has(g.id)).map((g) => groupNode(g.id)),
      ...drawn.filter((e) => e.group === id).map(leaf),
    ],
  });
  function leaf(e: ElementView): ElkNode {
    return { id: e.id, width: NODE_W, height: boxHeight(badgesOf(m, e.id), m.kinds[e.kind]?.shape) };
  }

  const edges = m.edges.filter((e) => ids.has(e.from) && ids.has(e.to) && !(ghosts.has(e.from) && ghosts.has(e.to)));
  const flow = (e: EdgeView) => (m.edgeKinds[e.kind]?.reverse ? [e.to, e.from] : [e.from, e.to]) as [string, string];
  const label = (e: EdgeView) => m.edgeKinds[e.kind]?.label ?? e.kind;

  const graph: ElkNode = {
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": direction,
      "elk.hierarchyHandling": "INCLUDE_CHILDREN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.spacing.nodeNodeBetweenLayers": direction === "RIGHT" ? "84" : "60",
      "elk.layered.spacing.edgeNodeBetweenLayers": "28",
      "elk.spacing.nodeNode": "28",
      "elk.spacing.edgeNode": "20",
      "elk.spacing.edgeEdge": "14",
      "elk.spacing.componentComponent": "56",
      "elk.layered.nodePlacement.strategy": "NETWORK_SIMPLEX",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.edgeLabels.placement": "CENTER",
      "elk.json.edgeCoords": "ROOT",
    },
    children: [
      ...m.groups.filter((g) => !g.parent && usedGroups.has(g.id)).map((g) => groupNode(g.id)),
      ...drawn.filter((e) => !e.group || !groupById.has(e.group)).map(leaf),
    ],
    edges: edges.map((e): ElkExtendedEdge => {
      const [s, t] = flow(e);
      const bs = badgesOf(m, e.id);
      const width = Math.max(labelWidth(label(e)), badgesWidth(bs));
      const height = LABEL_H + (bs.length ? BADGE_ROW_H : 0);
      // ELK never places a label without text, and a kind may show badges only. The text is not drawn from here.
      return { id: e.id, sources: [s], targets: [t], labels: [{ id: `${e.id}:l`, text: label(e) || e.kind, width, height }] };
    }),
  };

  const out = await elk.layout(graph);

  const elements: PlacedElement[] = [];
  const groups: PlacedGroup[] = [];
  const byId = new Map(drawn.map((e) => [e.id, e]));
  const walk = (n: ElkNode, parent: string | undefined, depth: number) => {
    for (const c of n.children ?? []) {
      if (c.id.startsWith("g:")) {
        const id = c.id.slice(2);
        groups.push({
          id,
          name: groupById.get(id)!.name,
          x: c.x ?? 0,
          y: c.y ?? 0,
          w: c.width ?? 0,
          h: c.height ?? 0,
          ...(parent ? { parent } : {}),
          depth,
          ghost: !scopeTouches(id),
        });
        walk(c, id, depth + 1);
      } else {
        elements.push({ el: byId.get(c.id)!, x: c.x ?? 0, y: c.y ?? 0, h: c.height ?? NODE_H, ...(parent ? { parent } : {}), ghost: ghosts.has(c.id) });
      }
    }
  };
  const scopeTouches = (groupId: string) => {
    if (!scope) return true;
    for (let g: string | undefined = groupId; g; g = groupById.get(g)?.parent) if (g === scope) return true;
    return false;
  };
  walk(out, undefined, 0);

  const placedEdges: PlacedEdge[] = (out.edges ?? []).map((le) => {
    const edge = edges.find((e) => e.id === le.id)!;
    const [source, target] = flow(edge);
    const points: Point[] = [];
    for (const s of le.sections ?? []) {
      points.push(s.startPoint, ...(s.bendPoints ?? []), s.endPoint);
    }
    const l = le.labels?.[0];
    return {
      edge,
      source,
      target,
      points,
      label: label(edge),
      badges: badgesOf(m, edge.id),
      ...(l && l.x !== undefined && l.y !== undefined ? { labelAt: { x: l.x + (l.width ?? 0) / 2, y: l.y + (l.height ?? 0) / 2 } } : {}),
      dashed: m.edgeKinds[edge.kind]?.dashed ?? false,
      ghost: ghosts.has(edge.from) || ghosts.has(edge.to),
    };
  });

  return { elements, groups, edges: placedEdges, direction, width: out.width ?? 0, height: out.height ?? 0 };
};

/**
 * Left to right reads like a pipeline, top to bottom suits wide boxes on a narrow screen.
 * Auto lays out both and keeps the one that shows the boxes biggest in the space there is,
 * preferring left to right unless top to bottom is clearly better.
 */
export const layoutFor = async (m: ModelView, scope: string | undefined, dir: Direction | "auto", space: { w: number; h: number }): Promise<Layout> => {
  if (dir !== "auto") return layout(m, scope, dir);
  const [right, down] = await Promise.all([layout(m, scope, "RIGHT"), layout(m, scope, "DOWN")]);
  const scale = (l: Layout) => Math.min(space.w / Math.max(1, l.width), space.h / Math.max(1, l.height));
  return scale(down) > scale(right) * 1.15 ? down : right;
};
