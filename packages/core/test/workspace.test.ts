import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { type Op, Registry, Workspace, applyOp, emptyModel, removeCascade, replay, serializeModel } from "../src/index.ts";
import { CANONICAL, boxes, notes, tmpRoot } from "./fixtures.ts";

const open = async (root = tmpRoot()) => {
  writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["demo"] }));
  return Workspace.open(root, [boxes]);
};

const seed: Op[] = [
  { op: "group", id: "g1", name: "One" },
  { op: "put", id: "a", kind: "demo.box", name: "A", props: { size: 9, colour: "red" }, group: "g1" },
  { op: "put", id: "b", kind: "demo.bin", name: "B", props: {} },
  { op: "link", id: "a>demo.pipe>b", kind: "demo.pipe", from: "a", to: "b" },
];

describe("registry", () => {
  const reg = new Registry([boxes]);
  const m = emptyModel("m");

  it("rejects unknown kinds, bad values and unknown props, with readable messages", () => {
    expect(reg.validateOp(m, { op: "put", id: "x", kind: "demo.nope", name: "x", props: {} })[0]).toMatch(/unknown kind/);
    expect(reg.validateOp(m, { op: "put", id: "x", kind: "demo.box", name: "x", props: { size: 0 } })[0]).toMatch(/x.size/);
    expect(reg.validateOp(m, { op: "put", id: "x", kind: "demo.box", name: "x", props: { weight: 1 } })[0]).toMatch(/unknown prop.*weight/);
  });

  it("checks the kinds at both ends of an edge", async () => {
    const ws = await open();
    await ws.commit("m", seed, "t");
    const model = await ws.model("m");
    expect(reg.validateOp(model, { op: "link", id: "x", kind: "demo.pipe", from: "b", to: "a" })[0]).toMatch(/cannot start at bin/);
  });

  it("refuses an add-on kind outside its namespace", () => {
    expect(() => new Registry([{ ...boxes, elementTypes: [{ ...boxes.elementTypes[0]!, kind: "other.box" }] }])).toThrow(/must start with "demo."/);
  });

  it("applies schema defaults when rules read props", () => {
    expect(reg.resolve({ id: "x", kind: "demo.box", name: "x", props: {} })).toEqual({ colour: "blue" });
  });
});

describe("palette", () => {
  const sized = { ...boxes, elementTypes: [{ ...boxes.elementTypes[0]!, props: z.object({ size: z.int().min(1) }) }, boxes.elementTypes[1]!] };

  it("offers every kind whose schema needs nothing, in declaration order", () => {
    expect(new Registry([boxes]).palette).toEqual([{ addon: "demo", entries: [{ kind: "demo.box" }, { kind: "demo.bin" }] }]);
  });

  it("leaves out a kind that needs a value, until the add-on lists it with starter props, variants included", () => {
    expect(new Registry([sized]).palette[0]!.entries).toEqual([{ kind: "demo.bin" }]);
    const listed = { ...sized, palette: [{ kind: "demo.box", label: "small box", props: { size: 1 } }, { kind: "demo.box", label: "big box", props: { size: 9 } }] };
    expect(new Registry([listed]).palette[0]!.entries.map((e) => e.label ?? e.kind)).toEqual(["small box", "big box", "demo.bin"]);
  });

  it("refuses an entry its own schema would refuse, or a kind that is not the add-on's", () => {
    expect(() => new Registry([{ ...sized, palette: [{ kind: "demo.box", props: { size: 0 } }] }])).toThrow(/refused by its own schema/);
    expect(() => new Registry([{ ...boxes, palette: [{ kind: "other.box" }] }])).toThrow(/not one of its element kinds/);
  });

  it("leaves out an add-on with nothing to add", () => {
    expect(new Registry([boxes, { ...notes, elementTypes: [] }]).palette.map((p) => p.addon)).toEqual(["demo"]);
  });
});

describe("facets", () => {
  const reg = new Registry([boxes, notes]);
  const m = replay("m", seed.map((op, i) => ({ seq: i + 1, opId: `o${i}`, txId: "t", baseVersion: 0, author: "t", at: "2026-01-01T00:00:00Z", op })));

  it("lets an add-on put namespaced props on another add-on's elements and edges", () => {
    expect(reg.validateOp(m, { op: "put", id: "x", kind: "demo.box", name: "x", props: { size: 1, "notes:text": "hi", "notes:priority": 2 } })).toEqual([]);
    expect(reg.validateOp(m, { op: "set", id: "a>demo.pipe>b", key: "notes:priority", value: 1 })).toEqual([]);
    expect(reg.validateOp(m, { op: "link", id: "y", kind: "demo.pipe", from: "a", to: "b", props: { width: 2, "notes:text": "t" } })).toEqual([]);
  });

  it("checks facet props against the facet's schema, its target kinds and its namespace", () => {
    expect(reg.validateOp(m, { op: "set", id: "a", key: "notes:priority", value: 9 })[0]).toMatch(/a\.notes:priority/);
    expect(reg.validateOp(m, { op: "set", id: "a", key: "notes:colour", value: "x" })[0]).toMatch(/unknown notes: prop.*colour/);
    expect(reg.validateOp(m, { op: "set", id: "b", key: "notes:text", value: "x" })[0]).toMatch(/notes: props do not apply to bin/);
    expect(reg.validateOp(m, { op: "set", id: "a", key: "ghost:text", value: "x" })[0]).toMatch(/no enabled add-on "ghost"/);
    expect(new Registry([boxes]).validateOp(m, { op: "set", id: "a", key: "notes:text", value: "x" })[0]).toMatch(/no enabled add-on "notes"/);
  });

  it("carries facet props of a disabled add-on untouched, and refuses only changing them", () => {
    const annotated = applyOp(m, { op: "set", id: "a", key: "notes:text", value: "kept" });
    const plain = new Registry([boxes]);
    expect(plain.validateOp(annotated, { op: "set", id: "a", key: "size", value: 2 })).toEqual([]);
    expect(plain.validateOp(annotated, { op: "put", id: "a", kind: "demo.box", name: "A", props: { size: 2, "notes:text": "kept" } })).toEqual([]);
    expect(plain.validateOp(annotated, { op: "set", id: "a", key: "notes:text", value: "new" })[0]).toMatch(/no enabled add-on "notes"/);
  });

  it("keeps facet props next to the defaulted own props, and hands each add-on its own", () => {
    const el = { id: "x", kind: "demo.box", name: "x", props: { "notes:text": "hi" } };
    expect(reg.resolve(el)).toEqual({ colour: "blue", "notes:text": "hi" });
    expect(reg.ruleCtx.facet(el, "notes")).toEqual({ text: "hi" });
    expect(reg.ruleCtx.facet(el, "other")).toEqual({});
  });

  it("refuses a kind prop that looks like a facet key", () => {
    const bad = { ...boxes, elementTypes: [{ ...boxes.elementTypes[0]!, props: z.object({ "a:b": z.string() }) }] };
    expect(() => new Registry([bad])).toThrow(/must not contain ":"/);
  });

  it("collects overlays, which see every add-on's findings", () => {
    const withNote = applyOp(m, { op: "set", id: "a", key: "notes:text", value: "check" });
    const [o] = reg.overlays(withNote);
    expect(o!.addon).toBe("notes");
    expect(o!.badges.a).toEqual([{ text: "check", tone: "info" }]);
    expect(o!.scorecards[0]!.items.map((i) => i.label)).toEqual(["demo.big-red"]);
  });
});

describe("workspace", () => {
  it("commits ops: snapshot rewritten, envelopes appended, versions counted", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    const r = await ws.commit("m", seed, "claude");
    expect(r.ok).toBe(true);
    const log = await ws.log("m");
    expect(log.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(new Set(log.map((e) => e.txId)).size).toBe(1);
    expect(log[0]!.author).toBe("claude");
    const snap = readFileSync(join(root, "docs/architecture/m.cg.jsonl"), "utf8");
    expect(snap).toBe(serializeModel(replay("m", log)));
    expect(snap).not.toMatch(/version/);
  });

  it("is all or nothing: one bad op rejects the transaction", async () => {
    const ws = await open();
    await ws.commit("m", seed, "t");
    const r = await ws.commit("m", [{ op: "set", id: "a", key: "size", value: 2 }, { op: "set", id: "a", key: "size", value: "big" }], "t");
    expect(r.ok).toBe(false);
    expect((await ws.model("m")).elements.get("a")!.props.size).toBe(9);
    expect((await ws.model("m")).version).toBe(4);
  });

  it("rejects a write based on a stale version", async () => {
    const ws = await open();
    await ws.commit("m", seed, "t");
    const r = await ws.commit("m", [{ op: "rename", id: "a", name: "AA" }], "t", 2);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.errors[0]).toMatch(/v4, not v2/);
  });

  it("cascades a removal into explicit edge removals", async () => {
    const ws = await open();
    await ws.commit("m", seed, "t");
    const ops = removeCascade(await ws.model("m"), "a");
    expect(ops).toEqual([{ op: "remove", id: "a>demo.pipe>b" }, { op: "remove", id: "a" }]);
    expect((await ws.commit("m", ops, "t")).ok).toBe(true);
  });

  it("reloads from disk to the same model and version", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    await ws.commit("m", seed, "t");
    const again = await open(root);
    const m = await again.model("m");
    expect(m.version).toBe(4);
    expect(serializeModel(m)).toBe(serializeModel(await ws.model("m")));
  });

  it("creates an empty model as a file, without an op, and tells who listens", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    const heard: unknown[] = [];
    ws.onChange((c) => heard.push(c));
    expect(await ws.create("m")).toMatchObject({ name: "m", version: 0 });
    expect(heard).toEqual([{ model: "m", version: 0, envelopes: [] }]);
    expect(readFileSync(join(root, "docs/architecture/m.cg.jsonl"), "utf8")).toBe(serializeModel(emptyModel("m")));
    expect(await (await open(root)).modelNames()).toEqual(["m"]);
    expect((await ws.commit("m", seed, "t", 0)).ok).toBe(true);
  });

  it("never creates over a model, in any case, nor outside the models folder", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    await ws.commit("shop", seed, "t");
    const file = join(root, "docs/architecture/shop.cg.jsonl");
    const before = readFileSync(file, "utf8");
    for (const name of ["shop", "Shop"]) await expect(ws.create(name)).rejects.toThrow('there is already a model "shop"');
    for (const name of ["", "../x", "a/b", ".x"]) await expect(ws.create(name)).rejects.toThrow("invalid model name");
    for (const name of ["con", "AUX", "com1", "nul.x"]) await expect(ws.create(name)).rejects.toThrow("is a device on Windows");
    // reading a model that does not exist takes no name
    await ws.model("Ghost");
    await ws.create("ghost");
    expect(await ws.modelNames()).toEqual(["ghost", "shop"]);
    const both = await Promise.allSettled([ws.create("two"), ws.create("TWO")]);
    expect(both.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
    expect(readFileSync(file, "utf8")).toBe(before);
    expect(await ws.modelNames()).toEqual(["ghost", "shop", "two"]);
  });

  it("a log left by a deleted model is reconciled when its name is used again", async () => {
    const root = tmpRoot();
    await (await open(root)).commit("m", seed, "t");
    rmSync(join(root, "docs/architecture/m.cg.jsonl"));
    const ws = await open(root);
    const m = await ws.create("m");
    expect(m.elements.size).toBe(0);
    expect(serializeModel(replay("m", await ws.log("m")))).toBe(readFileSync(join(root, "docs/architecture/m.cg.jsonl"), "utf8"));
  });

  it("imports a hand-written snapshot as ops, leaving the file untouched", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    const dir = join(root, "docs/architecture");
    await ws.commit("seedonly", [], "t");
    // write a snapshot by hand, as a git checkout would
    const { mkdirSync } = await import("node:fs");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "m.cg.jsonl"), CANONICAL);
    const m = await ws.model("m");
    const log = await ws.log("m");
    expect(log.every((e) => e.author === "import")).toBe(true);
    expect(serializeModel(m)).toBe(CANONICAL);
    expect(readFileSync(join(dir, "m.cg.jsonl"), "utf8")).toBe(CANONICAL);
  });

  it("records changes made outside Cartograph as ops by 'external'", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    await ws.commit("m", seed, "t");
    const p = join(root, "docs/architecture/m.cg.jsonl");
    writeFileSync(p, readFileSync(p, "utf8").replace('"size":9', '"size":4'));
    const fresh = await open(root);
    const log = await fresh.log("m");
    expect(log.at(-1)).toMatchObject({ seq: 5, author: "external", op: { op: "set", id: "a", key: "size", value: 4 } });
  });

  it("loads once when the first requests arrive together, even over a broken log", async () => {
    const root = tmpRoot();
    const ws = await open(root);
    await ws.commit("m", seed, "t");
    const lp = join(root, ".cartograph/m.ops.jsonl");
    writeFileSync(lp, readFileSync(lp, "utf8") + readFileSync(lp, "utf8")); // duplicate seqs: replay refuses it
    const fresh = await open(root);
    const models = await Promise.all([fresh.model("m"), fresh.model("m"), fresh.log("m")]);
    expect(models[0]).toBe(models[1]);
    expect(readdirSync(join(root, ".cartograph")).filter((f) => f.includes(".broken-"))).toHaveLength(1);
  });

  it("adopts the log on disk when it explains the snapshot, instead of forking the history", async () => {
    const root = tmpRoot();
    const a = await open(root);
    const b = await open(root);
    await a.commit("m", seed, "a");
    await b.model("m"); // b loads v4
    await a.commit("m", [{ op: "set", id: "a", key: "size", value: 5 }], "a");
    await b.refresh("m");
    await a.commit("m", [{ op: "set", id: "a", key: "size", value: 6 }], "a");
    // b's history has drifted from the disk (an old process, a lost race): it must still adopt the disk, not append "external"
    const mine = (b as unknown as { loaded: Map<string, { log: { opId: string }[] }> }).loaded.get("m")!.log;
    mine[3] = { ...mine[3]!, opId: "forked" };
    const change = await b.refresh("m");
    expect(change?.version).toBe(6);
    const log = await b.log("m");
    expect(log.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(log.some((e) => e.author === "external")).toBe(false);
  });

  it("keeps presence out of the model: highlight goes to the live channel only", async () => {
    const root = tmpRoot();
    const events: unknown[] = [];
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["demo"] }));
    const ws = await Workspace.open(root, [boxes], { publish: (e) => events.push(e) });
    await ws.commit("m", seed, "t");
    ws.highlight("m", ["a"], "claude");
    expect(events).toEqual([{ type: "highlight", by: "claude", model: "m", ids: ["a"] }]);
    expect((await ws.model("m")).version).toBe(4);
    expect(existsSync(join(root, ".cartograph"))).toBe(true);
  });
});

describe("workspace config", () => {
  it("refuses folders outside the workspace root", async () => {
    for (const bad of [{ models: "../elsewhere" }, { opLog: "C:/Windows/Temp" }, { opLog: "/tmp/x" }, { models: "..\\elsewhere" }, { opLog: "C:elsewhere" }]) {
      const root = tmpRoot();
      writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["demo"], ...bad }));
      await expect(Workspace.open(root, [boxes])).rejects.toThrow(/inside the workspace/);
    }
  });

  it("refuses to follow a symlinked folder out of the workspace", async () => {
    const { mkdirSync, symlinkSync } = await import("node:fs");
    const root = tmpRoot();
    const outside = tmpRoot();
    mkdirSync(join(root, "docs"));
    symlinkSync(outside, join(root, "docs", "architecture"), "junction");
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["demo"] }));
    await expect(Workspace.open(root, [boxes])).rejects.toThrow(/outside the workspace/);
    // created after open: the write itself is checked too
    const root2 = tmpRoot();
    writeFileSync(join(root2, "cartograph.json"), JSON.stringify({ addons: ["demo"] }));
    const ws = await Workspace.open(root2, [boxes]);
    mkdirSync(join(root2, "docs"));
    symlinkSync(outside, join(root2, "docs", "architecture"), "junction");
    await expect(ws.commit("m", seed, "t")).rejects.toThrow(/outside the workspace/);
    expect(readdirSync(outside)).toEqual([]);
    expect(existsSync(join(root2, ".cartograph", "m.ops.jsonl"))).toBe(false);
  });

  it("refuses unknown keys and unknown add-ons", async () => {
    const root = tmpRoot();
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addons: ["nope"] }));
    await expect(Workspace.open(root, [boxes])).rejects.toThrow(/unknown add-on "nope"/);
    writeFileSync(join(root, "cartograph.json"), JSON.stringify({ addon: ["demo"] }));
    await expect(Workspace.open(root, [boxes])).rejects.toThrow(/cartograph.json/);
  });
});

describe("the core is domain-free", () => {
  it("no core source mentions an add-on or a domain", () => {
    const dir = join(import.meta.dirname, "../src");
    for (const f of readdirSync(dir)) {
      const src = readFileSync(join(dir, f), "utf8");
      expect(src, f).not.toMatch(/kafka|mongo|cqrs|@cartograph\/addon-/i);
    }
  });
});
