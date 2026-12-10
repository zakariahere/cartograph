import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Model,
  type Op,
  OpError,
  ParseError,
  applyOp,
  diffModels,
  emptyModel,
  parseModel,
  replay,
  serializeModel,
} from "../src/index.ts";
import { CANONICAL } from "./fixtures.ts";

describe("canonical JSONL", () => {
  it("load then save is byte-identical", () => {
    expect(serializeModel(parseModel(CANONICAL))).toBe(CANONICAL);
  });

  it("normalises a reordered, CRLF file to the canonical form", () => {
    const lines = CANONICAL.trimEnd().split("\n");
    const shuffled = [lines[0], lines[5], lines[3], lines[2], lines[4], lines[1]].join("\r\n");
    expect(serializeModel(parseModel(shuffled))).toBe(CANONICAL);
  });

  it("reports the line of a broken record", () => {
    expect(() => parseModel('{"cartograph":1,"model":"m"}\n{"t":"el","id":"x"}\n')).toThrow(ParseError);
    expect(() => parseModel('{"cartograph":1,"model":"m"}\n{"t":"el","id":"x"}\n')).toThrow(/line 2/);
  });

  it("rejects dangling edges and duplicate ids", () => {
    expect(() => parseModel('{"cartograph":1,"model":"m"}\n{"t":"edge","id":"e","kind":"k","from":"a","to":"b"}\n')).toThrow(/missing element/);
    expect(() =>
      parseModel('{"cartograph":1,"model":"m"}\n{"t":"el","id":"a","kind":"k","name":"a"}\n{"t":"el","id":"a","kind":"k","name":"a"}\n'),
    ).toThrow(/duplicate/);
  });
});

// ------------------------------------------------------------ random op sequences

const ids = ["a", "b", "c", "d", "e"];
const groups = ["g1", "g2"];
const arbValue = fc.oneof(fc.integer({ min: -5, max: 99 }), fc.boolean(), fc.string({ maxLength: 6 }));
const arbOp: fc.Arbitrary<Op> = fc.oneof(
  fc.record({
    op: fc.constant("put" as const),
    id: fc.constantFrom(...ids),
    kind: fc.constantFrom("demo.box", "demo.bin"),
    name: fc.string({ minLength: 1, maxLength: 8 }),
    props: fc.dictionary(fc.constantFrom("size", "label", "x.y"), arbValue, { maxKeys: 3 }),
    group: fc.option(fc.constantFrom(...groups), { nil: undefined }),
  }).map((o) => (o.group === undefined ? { op: o.op, id: o.id, kind: o.kind, name: o.name, props: o.props } : o)),
  fc.record({ op: fc.constant("set" as const), id: fc.constantFrom(...ids), key: fc.constantFrom("size", "label"), value: fc.option(arbValue, { nil: null }) }),
  fc.record({ op: fc.constant("link" as const), from: fc.constantFrom(...ids), to: fc.constantFrom(...ids), kind: fc.constant("demo.pipe") }).map(
    (o): Op => ({ ...o, id: `${o.from}>${o.kind}>${o.to}` }),
  ),
  fc.record({ op: fc.constant("remove" as const), id: fc.constantFrom(...ids, ...groups, "a>demo.pipe>b") }),
  fc.record({ op: fc.constant("group" as const), id: fc.constantFrom(...groups), name: fc.string({ minLength: 1, maxLength: 5 }) }),
  fc.record({ op: fc.constant("rename" as const), id: fc.constantFrom(...ids), name: fc.string({ minLength: 1, maxLength: 5 }) }),
);

/** Applies what applies, like the workspace does with valid ops; returns the log and the live model. */
const run = (ops: Op[]) => {
  let m: Model = emptyModel("m");
  const log = [];
  for (const op of ops) {
    try {
      m = applyOp(m, op);
    } catch (e) {
      if (e instanceof OpError) continue;
      throw e;
    }
    log.push({ seq: log.length + 1, opId: `o${log.length}`, txId: "t", baseVersion: log.length, author: "test", at: "2026-01-01T00:00:00.000Z", op });
    m = { ...m, version: log.length };
  }
  return { m, log };
};

describe("op log", () => {
  it("replaying the log rebuilds the same snapshot, byte for byte", () => {
    fc.assert(
      fc.property(fc.array(arbOp, { maxLength: 60 }), (ops) => {
        const { m, log } = run(ops);
        const rebuilt = replay("m", log);
        expect(rebuilt.version).toBe(m.version);
        expect(serializeModel(rebuilt)).toBe(serializeModel(m));
        // and the snapshot survives a save/load round trip
        expect(serializeModel(parseModel(serializeModel(m)))).toBe(serializeModel(m));
      }),
      { numRuns: 300 },
    );
  });

  it("diffModels(a, b) applied to a gives b", () => {
    fc.assert(
      fc.property(fc.array(arbOp, { maxLength: 40 }), fc.array(arbOp, { maxLength: 40 }), (x, y) => {
        const a = run(x).m;
        const b = run(y).m;
        const patched = diffModels(a, b).reduce(applyOp, a);
        expect(serializeModel({ ...patched, name: "m" })).toBe(serializeModel({ ...b, name: "m" }));
      }),
      { numRuns: 300 },
    );
  });
});
