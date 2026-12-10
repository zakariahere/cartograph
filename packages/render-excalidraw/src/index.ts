import { mkdir, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import {
  type Element,
  type Finding,
  type Model,
  type Registry,
  type ToolSpec,
  OpError,
  assertInsideRoot,
  byKey,
  fmtValue,
  inScope,
  sortedIds,
} from "@cartograph/core";
import { z } from "zod";

/**
 * Writes a model as an .excalidraw scene: one box per element, one labelled arrow per edge,
 * findings as red (error) or amber (warn) notes under the element they concern.
 * Generic: shapes, colours and arrow direction come from the add-ons' render hints.
 * Deterministic: same model, same file, so the drawing can be committed next to the model.
 */

const PALETTE = {
  ink: "#0b1018",
  muted: "#5d6b82",
  canvas: "#f5f7fb",
  box: "#ffffff",
  error: { fill: "#fde8eb", stroke: "#bb3045" },
  warn: { fill: "#fdf1dc", stroke: "#e8a33d" },
  info: { fill: "#e3ecff", stroke: "#315cfd" },
};

const BOX_W = 230;
const BOX_H = 96;
const COL_GAP = 170;
const ROW_GAP = 40;
const NOTE_W = BOX_W;
const NOTE_CHARS = 31;
const FONT = 2; // Helvetica: a technical drawing, not a sketch
const FONT_SIZE = 15;
const NOTE_FONT = 13;

/** Small stable hash so ids, seeds and nonces do not change between exports. */
const hash = (s: string): number => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
};

type Scene = Record<string, unknown>[];

const base = (id: string, type: string, x: number, y: number, w: number, h: number, extra: Record<string, unknown> = {}) => ({
  id,
  type,
  x: Math.round(x),
  y: Math.round(y),
  width: Math.round(w),
  height: Math.round(h),
  angle: 0,
  strokeColor: PALETTE.ink,
  backgroundColor: "transparent",
  fillStyle: "solid",
  strokeWidth: 1,
  strokeStyle: "solid",
  roughness: 0,
  opacity: 100,
  groupIds: [],
  frameId: null,
  roundness: null,
  seed: hash(id + "s"),
  version: 1,
  versionNonce: hash(id + "n"),
  isDeleted: false,
  boundElements: [] as { id: string; type: string }[],
  updated: 1,
  link: null,
  locked: false,
  ...extra,
});

const textEl = (id: string, text: string, container: { id: string; x: number; y: number; width: number; height: number }, size: number, color: string) => {
  const lines = text.split("\n");
  const w = Math.min(container.width - 12, Math.max(...lines.map((l) => l.length)) * size * 0.56);
  const h = lines.length * size * 1.25;
  return base(id, "text", container.x + (container.width - w) / 2, container.y + (container.height - h) / 2, w, h, {
    strokeColor: color,
    text,
    originalText: text,
    fontSize: size,
    fontFamily: FONT,
    textAlign: "center",
    verticalAlign: "middle",
    containerId: container.id,
    autoResize: true,
    lineHeight: 1.25,
  });
};

const wrap = (s: string, width: number): string[] => {
  const out: string[] = [];
  let line = "";
  for (const word of s.split(/\s+/)) {
    if (line && (line + " " + word).length > width) {
      out.push(line);
      line = word;
    } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out;
};

/** Columns follow the data flow: longest path from the sources, cycles cut after n rounds. */
const ranks = (reg: Registry, els: Element[], m: Model, ids: Set<string>): Map<string, number> => {
  const flows: [string, string][] = [...m.edges.values()]
    .filter((e) => ids.has(e.from) && ids.has(e.to))
    .map((e) => (reg.edgeStyle(e.kind).reverse ? [e.to, e.from] : [e.from, e.to]));
  const r = new Map(els.map((e) => [e.id, 0]));
  for (let i = 0; i < els.length; i++) {
    let changed = false;
    for (const [a, b] of flows) {
      if (r.get(b)! < r.get(a)! + 1) {
        r.set(b, r.get(a)! + 1);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return r;
};

const FLOAT_Y = -BOX_H - 80;

const SEV_RANK = { error: 0, warn: 1, info: 2 } as const;

export interface ExportResult {
  readonly scene: { type: string; version: number; source: string; elements: Scene; appState: Record<string, unknown>; files: Record<string, never> };
  readonly boxes: number;
  readonly arrows: number;
  readonly notes: number;
}

export const toExcalidraw = (reg: Registry, m: Model, findings: readonly Finding[], scope?: string): ExportResult => {
  const keep = inScope(reg, m, scope);
  const els = sortedIds(m.elements)
    .map((id) => m.elements.get(id)!)
    .filter(keep);
  const ids = new Set(els.map((e) => e.id));
  const edges = sortedIds(m.edges)
    .map((id) => m.edges.get(id)!)
    .filter((e) => ids.has(e.from) && ids.has(e.to));
  const linked = new Set(edges.flatMap((e) => [e.from, e.to]));
  const rank = ranks(reg, els, m, ids);

  // findings attach to their first subject that is drawn
  const notesFor = new Map<string, Finding[]>();
  for (const f of findings) {
    const at = f.subjects.find((s) => ids.has(s));
    if (at) notesFor.set(at, [...(notesFor.get(at) ?? []), f]);
  }
  const noteText = (fs: Finding[]) =>
    fs
      .map((f) => wrap(`${f.severity === "error" ? "ERROR" : f.severity === "warn" ? "WARN" : "INFO"} ${f.message}`, NOTE_CHARS).join("\n"))
      .join("\n\n");
  const noteHeight = (fs: Finding[]) => noteText(fs).split("\n").length * NOTE_FONT * 1.25 + 20;

  // unlinked elements (a cluster, say) go in a row above the flow
  const floating = els.filter((e) => !linked.has(e.id));
  const columns = new Map<number, Element[]>();
  for (const e of els.filter((x) => linked.has(x.id))) {
    const c = rank.get(e.id)!;
    columns.set(c, [...(columns.get(c) ?? []), e]);
  }
  // order each column by group, then by the average row of what feeds it (fewer crossings)
  const row = new Map<string, number>();
  for (const c of [...columns.keys()].sort((a, b) => a - b)) {
    const col = columns.get(c)!;
    const feed = (e: Element) => {
      const ups = edges.filter((x) => x.from === e.id || x.to === e.id).map((x) => row.get(x.from === e.id ? x.to : x.from)).filter((v): v is number => v !== undefined);
      return ups.length ? ups.reduce((s, v) => s + v, 0) / ups.length : Number.POSITIVE_INFINITY;
    };
    col.sort((a, b) => byKey(a.group ?? "~", b.group ?? "~") || feed(a) - feed(b) || byKey(a.id, b.id));
    col.forEach((e, i) => row.set(e.id, i));
  }

  const scene: Scene = [];
  const pos = new Map<string, { x: number; y: number }>();
  const errors = findings.filter((f) => f.severity === "error" && f.subjects.some((s) => ids.has(s))).length;
  const warns = findings.filter((f) => f.severity === "warn" && f.subjects.some((s) => ids.has(s))).length;
  const title = `${m.name}${scope ? ` · ${scope}` : ""} · v${m.version} · ${errors} errors · ${warns} warnings`;
  scene.push(
    base("title", "text", 0, FLOAT_Y - 70, title.length * 22 * 0.56, 28, {
      text: title,
      originalText: title,
      fontSize: 22,
      fontFamily: FONT,
      textAlign: "left",
      verticalAlign: "top",
      containerId: null,
      autoResize: true,
      lineHeight: 1.25,
    }),
  );

  floating.forEach((e, i) => pos.set(e.id, { x: i * (BOX_W + 40), y: FLOAT_Y }));
  let maxY = 0;
  for (const [c, col] of columns) {
    let y = floating.length ? 60 : 0;
    for (const e of col) {
      pos.set(e.id, { x: c * (BOX_W + COL_GAP), y });
      const fs = notesFor.get(e.id);
      y += BOX_H + (fs ? noteHeight(fs) + 10 : 0) + ROW_GAP;
    }
    maxY = Math.max(maxY, y);
  }

  let notes = 0;
  for (const e of els) {
    const p = pos.get(e.id)!;
    const style = reg.kindStyle(e.kind);
    const shape = style.shape ?? "rectangle";
    const boxId = `el:${e.id}`;
    // a few short props, wrapped to fit the shape; long values (class names) stay in the model
    const width = shape === "rectangle" ? 30 : 22;
    const props = Object.entries(e.props)
      .map(([k, v]) => `${reg.shortKey(e.kind, k)}=${fmtValue(v)}`)
      .filter((p) => p.length <= 22)
      .slice(0, 4);
    const propLines = wrap(props.join(" "), width).slice(0, 2);
    const label = [`«${style.label ?? reg.shortKind(e.kind)}»`, e.name, ...propLines].join("\n");
    const box = base(boxId, shape, p.x, p.y, BOX_W, BOX_H, {
      strokeColor: style.stroke ?? PALETTE.ink,
      backgroundColor: style.fill ?? PALETTE.box,
      strokeWidth: 2,
      roundness: shape === "rectangle" ? { type: 3 } : { type: 2 },
      customData: { cartograph: { id: e.id, kind: e.kind } },
    });
    const txt = textEl(`${boxId}:text`, label, box, FONT_SIZE, PALETTE.ink);
    box.boundElements.push({ id: txt.id, type: "text" });
    scene.push(box, txt);

    const fs = notesFor.get(e.id);
    if (fs) {
      notes += fs.length;
      const worst = [...fs].sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity])[0]!.severity;
      const colours = PALETTE[worst];
      const noteId = `note:${e.id}`;
      const note = base(noteId, "rectangle", p.x, p.y + BOX_H + 10, NOTE_W, noteHeight(fs), {
        strokeColor: colours.stroke,
        backgroundColor: colours.fill,
        roundness: { type: 3 },
        customData: { cartograph: { findings: fs.map((f) => f.rule) } },
      });
      const t = textEl(`${noteId}:text`, noteText(fs), note, NOTE_FONT, PALETTE.ink);
      note.boundElements.push({ id: t.id, type: "text" });
      scene.push(note, t);
    }
  }

  for (const ed of edges) {
    const style = reg.edgeStyle(ed.kind);
    const [src, dst] = style.reverse ? [ed.to, ed.from] : [ed.from, ed.to];
    const a = pos.get(src)!;
    const b = pos.get(dst)!;
    const forward = b.x > a.x;
    const sx = forward ? a.x + BOX_W : a.x + BOX_W / 2;
    const sy = forward ? a.y + BOX_H / 2 : a.y + BOX_H;
    const ex = forward ? b.x : b.x + BOX_W / 2;
    const ey = forward ? b.y + BOX_H / 2 : b.y;
    const id = `edge:${ed.id}`;
    const arrow = base(id, "arrow", sx, sy, Math.abs(ex - sx), Math.abs(ey - sy), {
      strokeColor: PALETTE.muted,
      strokeWidth: 1.5,
      strokeStyle: style.dashed ? "dashed" : "solid",
      roundness: { type: 2 },
      points: [
        [0, 0],
        [Math.round(ex - sx), Math.round(ey - sy)],
      ],
      lastCommittedPoint: null,
      startBinding: { elementId: `el:${src}`, focus: 0, gap: 4 },
      endBinding: { elementId: `el:${dst}`, focus: 0, gap: 4 },
      startArrowhead: null,
      endArrowhead: "arrow",
      elbowed: false,
      customData: { cartograph: { id: ed.id, kind: ed.kind } },
    });
    const label = style.label ?? reg.shortKind(ed.kind);
    const t = base(`${id}:text`, "text", sx + (ex - sx) / 2 - label.length * 3.5, sy + (ey - sy) / 2 - 8, label.length * 7, 16, {
      strokeColor: PALETTE.muted,
      text: label,
      originalText: label,
      fontSize: 12,
      fontFamily: FONT,
      textAlign: "center",
      verticalAlign: "middle",
      containerId: id,
      autoResize: true,
      lineHeight: 1.25,
    });
    arrow.boundElements.push({ id: t.id, type: "text" });
    for (const end of [src, dst]) {
      const box = scene.find((s) => s.id === `el:${end}`) as { boundElements: { id: string; type: string }[] };
      box.boundElements.push({ id, type: "arrow" });
    }
    scene.push(arrow, t);
  }

  return {
    scene: {
      type: "excalidraw",
      version: 2,
      source: "https://github.com/cartograph",
      elements: scene,
      appState: { viewBackgroundColor: PALETTE.canvas, gridSize: null },
      files: {},
    },
    boxes: els.length,
    arrows: edges.length,
    notes,
  };
};

export const exportTool: ToolSpec = {
  name: "export_excalidraw",
  description:
    "Draw the model (or a scope of it) as an .excalidraw file that opens at excalidraw.com: elements as boxes, edges as labelled arrows " +
    "in data-flow order, findings as red/amber notes under the element they concern. Writes inside the workspace only.",
  input: {
    scope: z.string().optional().describe("Group id, kind or add-on prefix."),
    path: z.string().optional().describe("Output path relative to the workspace root. Default: next to the model, <model>.excalidraw."),
    model: z.string().optional(),
  },
  run: async (a, { workspace: ws }) => {
    try {
      const name = await ws.resolveName(a.model as string | undefined);
      const m = await ws.model(name);
      const scope = a.scope as string | undefined;
      const rel = (a.path as string | undefined) ?? `${ws.config.models}/${name}${scope ? `.${scope}` : ""}.excalidraw`;
      const target = resolve(ws.root, rel);
      const back = relative(ws.root, target);
      if (isAbsolute(rel) || back.startsWith("..") || isAbsolute(back) || !target.endsWith(".excalidraw"))
        return { text: `path must be a .excalidraw file inside the workspace: ${rel}`, isError: true };
      await assertInsideRoot(ws.root, target);
      const r = toExcalidraw(ws.registry, m, ws.registry.validate(m), scope);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, JSON.stringify(r.scene, null, 1) + "\n", "utf8");
      return { text: `wrote ${back.replaceAll("\\", "/")} · ${r.boxes} boxes · ${r.arrows} arrows · ${r.notes} notes` };
    } catch (e) {
      if (e instanceof OpError) return { text: e.message, isError: true };
      throw e;
    }
  },
};
