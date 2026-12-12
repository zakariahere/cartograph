import { describe, expect, it } from "vitest";
import { type CallView, type ClaudeUi, applyClaude, liveCalls, sketchOf } from "../app/sketch.ts";
import type { ClaudeEvent, ModelView } from "../src/protocol.ts";

const model: ModelView = {
  name: "shop",
  version: 7,
  groups: [{ id: "payments-domain", name: "Payments" }],
  elements: [
    { id: "orders", kind: "kafka.topic", name: "orders", props: [] },
    { id: "checkout", kind: "kafka.producer", name: "Checkout", props: [] },
  ],
  edges: [],
  findings: [],
  overlays: [],
  kinds: {
    "kafka.topic": { kind: "kafka.topic", short: "topic", label: "topic", doc: "", addon: "kafka", shape: "rectangle" },
    "kafka.producer": { kind: "kafka.producer", short: "producer", label: "producer", doc: "", addon: "kafka", shape: "rectangle" },
  },
  edgeKinds: { "kafka.produces": { kind: "kafka.produces", short: "produces", label: "produces", doc: "", addon: "kafka", reverse: false, dashed: false, from: ["kafka.producer"], to: ["kafka.topic"] } },
  addons: [],
  palette: [],
};

const call = (tool: string, input: unknown, done = false, result?: CallView["result"]): CallView => ({ call: "c", tool, input, done, ...(result ? { result } : {}) });

describe("what Claude is drawing", () => {
  it("draws a box only once its id is whole, then types its name in", () => {
    // `id` is the last field so far: it may still be growing ("pay", "paym", ...)
    expect(sketchOf(model, [call("model_upsert", { items: [{ id: "pay" }] })]).drawing.size).toBe(0);
    const s = sketchOf(model, [call("model_upsert", { items: [{ id: "payments", kind: "produ" }] })]);
    expect([...s.drawing]).toEqual(["payments"]);
    expect(s.model.elements.find((e) => e.id === "payments")).toMatchObject({ kind: "…", name: "payments" });
    const later = sketchOf(model, [call("model_upsert", { items: [{ id: "payments", kind: "producer", name: "Paym" }] })]);
    expect(later.model.elements.find((e) => e.id === "payments")).toMatchObject({ kind: "kafka.producer", name: "Paym" });
    expect(later.at).toBe("payments");
    // the layout only moves for structure, not for a name typing in
    expect(later.sig).toBe(s.sig);
  });

  it("puts a box in its group once the group is known, and leaves unknown groups out", () => {
    const s = sketchOf(model, [call("model_upsert", { items: [{ id: "pay", kind: "producer", group: "payments-domain", name: "x" }] })]);
    expect(s.model.elements.find((e) => e.id === "pay")?.group).toBe("payments-domain");
    const t = sketchOf(model, [call("model_upsert", { items: [{ id: "pay", kind: "producer", group: "nowhere", name: "x" }] })]);
    expect(t.model.elements.find((e) => e.id === "pay")?.group).toBeUndefined();
  });

  it("draws new groups, and marks existing elements it changes", () => {
    const s = sketchOf(model, [
      call("model_upsert", { items: [{ id: "billing", kind: "group", name: "Billing" }, { id: "orders", name: "orders v2", props: { partitions: 12 } }] }, true),
    ]);
    expect(s.drawing.has("billing")).toBe(true);
    expect(s.touching.has("orders")).toBe(true);
    expect(s.model.elements.find((e) => e.id === "orders")).toMatchObject({ name: "orders v2", props: [{ key: "partitions", value: 12 }] });
  });

  it("draws an arrow once both ends and the kind are known", () => {
    const upsert = call("model_upsert", { items: [{ id: "pay", kind: "producer", name: "Pay" }] }, true);
    const half = call("model_link", { items: [{ from: "pay", kind: "produces", to: "ord" }] });
    expect(sketchOf(model, [upsert, half]).model.edges).toHaveLength(0);
    const whole = call("model_link", { items: [{ from: "pay", kind: "produces", to: "orders" }] }, true);
    const s = sketchOf(model, [upsert, whole]);
    expect(s.model.edges.map((e) => e.id)).toEqual(["pay>kafka.produces>orders"]);
    expect(s.drawing.has("pay>kafka.produces>orders")).toBe(true);
  });

  it("marks removals, and refused writes", () => {
    const s = sketchOf(model, [call("model_remove", { ids: ["checkout"] }, true)]);
    expect([...s.doomed]).toEqual(["checkout"]);
    const f = sketchOf(model, [call("model_upsert", { items: [{ id: "bad", kind: "topic" }] }, true, { ok: false, text: "rejected", at: 0 })]);
    expect(f.failed.has("bad")).toBe(true);
  });
});

describe("which calls still belong on the map", () => {
  const ev = (e: ClaudeEvent, ui: ClaudeUi, now = 1000) => applyClaude(ui, e, now);
  const run = (now = 1000): ClaudeUi => {
    let ui: ClaudeUi = { turns: [] };
    ui = ev({ kind: "start", run: "r", by: "Zak", prompt: "add", model: "shop", at: "" }, ui);
    ui = ev({ kind: "call", run: "r", call: "a", tool: "model_upsert", input: { items: [{ id: "x", kind: "topic" }] }, done: true }, ui);
    ui = ev({ kind: "call", run: "r", call: "b", tool: "model_get", input: { id: "orders" }, done: true }, ui, now);
    return ui;
  };

  it("keeps a committed write until the page holds its version, then lets the real one take over", () => {
    const ui = ev({ kind: "result", run: "r", call: "a", ok: true, text: "ok v8\n+ x" }, run());
    const turn = ui.turns[0]!;
    expect(liveCalls(turn, "shop", 7, 1100).map((c) => c.call)).toEqual(["a"]);
    expect(liveCalls(turn, "shop", 8, 1100)).toEqual([]);
    expect(liveCalls(turn, "insurance", 7, 1100)).toEqual([]);
  });

  it("shows a refused write for a moment, and drops a stopped run's half-written ones", () => {
    const refused = ev({ kind: "result", run: "r", call: "a", ok: false, text: "rejected" }, run(), 1000).turns[0]!;
    expect(liveCalls(refused, "shop", 7, 1500)).toHaveLength(1);
    expect(liveCalls(refused, "shop", 7, 9000)).toHaveLength(0);
    const stopped = ev({ kind: "end", run: "r", outcome: "stopped" }, run()).turns[0]!;
    expect(liveCalls(stopped, "shop", 7, 1100)).toEqual([]);
  });

  it("folds the stream into turns: text merges, a call keeps its latest input, busy clears at the end", () => {
    let ui: ClaudeUi = { status: { model: "m", effort: "high", credentials: "env", canAsk: true }, turns: [] };
    ui = ev({ kind: "start", run: "r", by: "Zak", prompt: "hi", at: "" }, ui);
    expect(ui.status?.busy).toEqual({ run: "r", by: "Zak" });
    expect(ui.turns[0]!.seen).toBeUndefined();
    ui = ev({ kind: "seen", run: "r" }, ui);
    expect(ui.turns[0]!.seen).toBe(true);
    expect(ev({ kind: "seen", run: "r" }, ui)).toBe(ui);
    ui = ev({ kind: "text", run: "r", delta: "Hel" }, ui);
    ui = ev({ kind: "text", run: "r", delta: "lo" }, ui);
    ui = ev({ kind: "call", run: "r", call: "a", tool: "model_outline", input: {}, done: false }, ui);
    ui = ev({ kind: "call", run: "r", call: "a", tool: "model_outline", input: { model: "shop" }, done: true }, ui);
    ui = ev({ kind: "end", run: "r", outcome: "done" }, ui);
    const t = ui.turns[0]!;
    expect(t.entries).toEqual([{ type: "text", text: "Hello" }, { type: "call", call: "a" }]);
    expect(t.calls.a).toMatchObject({ input: { model: "shop" }, done: true });
    expect(ui.status?.busy).toBeUndefined();
    expect(ev({ kind: "reset" }, ui).turns).toEqual([]);
  });
});
