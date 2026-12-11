import type { z } from "zod";
import type { Edge, Element, Model, Props } from "./model.ts";
import type { Workspace } from "./workspace.ts";

/**
 * The add-on contract. An add-on is a plain value the core reads; the core never
 * pattern-matches on a kind name. Everything domain-specific lives behind this interface.
 */
export interface AddOn {
  /** e.g. "acme". Every kind it declares must start with "<id>.". */
  readonly id: string;
  readonly doc: string;
  readonly elementTypes: readonly ElementType[];
  readonly edgeTypes: readonly EdgeType[];
  readonly rules: readonly Rule[];
  /** Extra MCP tools, only when a generic tool is clearly worse. Names start with "<id>_". */
  readonly tools?: readonly ToolSpec[];
  readonly render?: RenderHints;
  /**
   * What a person can add by hand in a view, with starter props. A kind left out still gets an
   * entry when its schema accepts no props at all; one whose schema needs a value is left out
   * unless listed, because an element the schema refuses cannot be added.
   */
  readonly palette?: readonly PaletteEntry[];
  /**
   * Props this add-on puts on other add-ons' elements and edges, for a cross-cutting concern.
   * They are stored with the target's own props under "<id>:<key>" and checked against this schema.
   */
  readonly facet?: Facet;
  /** Badges and scorecards drawn over the model by a view. It sees every enabled add-on's findings. */
  readonly overlay?: (m: Model, ctx: RuleCtx, findings: readonly Finding[]) => Overlay;
  /** Hook for reading a design from code (phase 1: none). */
  readonly importers?: readonly Importer[];
  /** Hook for writing code or config from a design (phase 1: none). */
  readonly exporters?: readonly Exporter[];
}

export interface ElementType {
  readonly kind: string;
  readonly doc: string;
  /** Property schema. Unknown keys are rejected; defaults are applied when rules read props. */
  readonly props: z.ZodObject;
  /** Short keys for the compact line format, e.g. { "replication.factor": "rf" }. */
  readonly short?: Readonly<Record<string, string>>;
}

/**
 * One thing to add by hand: a kind, and the props it starts with. Starter props are the add-on's
 * opinion of a sane first value (three replicas, not one), checked against the kind's schema when
 * the registry is built, so a palette can never offer an element that would be refused.
 */
export interface PaletteEntry {
  readonly kind: string;
  /** Shown in the palette. Defaults to the kind's render label. */
  readonly label?: string;
  /** One line on when to pick it. Defaults to the kind's doc. */
  readonly hint?: string;
  readonly props?: Props;
}

/**
 * A cross-cutting add-on's props on someone else's kinds. The core only checks the namespace,
 * the target kind and the schema; what the props mean is the owning add-on's business.
 */
export interface Facet {
  readonly doc: string;
  /** Keys without the namespace. Make them optional: a facet records what someone declared. */
  readonly props: z.ZodObject;
  /** Element and edge kinds the facet may be put on. Kinds of add-ons that are not enabled are ignored. */
  readonly on: readonly string[];
}

/** Separator between an add-on id and a facet key: "acme:ttl". Kind prop keys never contain it. */
export const FACET_SEP = ":";

export const facetKey = (addon: string, key: string): string => `${addon}${FACET_SEP}${key}`;

/** "acme:ttl" -> { addon: "acme", key: "ttl" }; undefined for a kind's own prop. */
export const splitFacetKey = (k: string): { addon: string; key: string } | undefined => {
  const i = k.indexOf(FACET_SEP);
  return i > 0 && i < k.length - 1 ? { addon: k.slice(0, i), key: k.slice(i + 1) } : undefined;
};

export interface EdgeType {
  readonly kind: string;
  readonly doc: string;
  /** Kinds allowed at each end. */
  readonly from: readonly string[];
  readonly to: readonly string[];
  readonly props?: z.ZodObject;
}

export type Severity = "error" | "warn" | "info";

export interface Finding {
  readonly severity: Severity;
  /** e.g. "acme.no-owner" */
  readonly rule: string;
  /** Element and edge ids, the first one being where the finding is shown. */
  readonly subjects: readonly string[];
  readonly message: string;
  readonly fix?: string;
}

export interface RuleCtx {
  /** Props with the schema defaults applied: rules never re-implement defaults. Facet props are kept as stored. */
  props(el: Element): Props;
  /** One add-on's facet props on an element or edge, without the namespace. Empty when none. */
  facet(target: Element | Edge, addon: string): Props;
}

export interface Rule {
  readonly id: string;
  readonly doc: string;
  readonly check: (m: Model, ctx: RuleCtx) => readonly Finding[];
}

export interface ToolCtx {
  readonly workspace: Workspace;
  readonly author: string;
}

export interface ToolOutput {
  readonly text: string;
  readonly isError?: boolean;
}

/** Transport-free tool description; the MCP package adapts it to the SDK. */
export interface ToolSpec {
  readonly name: string;
  readonly description: string;
  readonly input: z.ZodRawShape;
  /** True for tools that never change the model. */
  readonly readOnly?: boolean;
  readonly run: (args: Record<string, unknown>, ctx: ToolCtx) => Promise<ToolOutput>;
}

export interface KindStyle {
  readonly shape?: "rectangle" | "ellipse" | "diamond";
  /** Background colour, e.g. "#e7f0ff". */
  readonly fill?: string;
  readonly stroke?: string;
  /** Short label shown above the name, e.g. "topic". Defaults to the kind without its namespace. */
  readonly label?: string;
}

export interface EdgeStyle {
  readonly label?: string;
  /** True when data flows from `to` to `from` (e.g. "group consumes topic"). */
  readonly reverse?: boolean;
  readonly dashed?: boolean;
}

export interface RenderHints {
  readonly kinds?: Readonly<Record<string, KindStyle>>;
  readonly edges?: Readonly<Record<string, EdgeStyle>>;
}

export interface Importer {
  readonly id: string;
  readonly doc: string;
}

export interface Exporter {
  readonly id: string;
  readonly doc: string;
}

export type Tone = "good" | "warn" | "bad" | "info";

/** A short label a view pins on an element or edge, e.g. "retry 3x exp". */
export interface Badge {
  readonly text: string;
  readonly tone: Tone;
  /** Longer explanation, shown on hover. */
  readonly title?: string;
}

export type ItemStatus = "pass" | "fail" | "n/a";

export interface ScoreItem {
  readonly label: string;
  readonly status: ItemStatus;
  /** Reference to the practice the item checks, e.g. a framework id. */
  readonly ref?: string;
  readonly detail?: string;
  /** Element and edge ids the item is about. */
  readonly subjects?: readonly string[];
}

/** A graded checklist over part of the model, e.g. one flow. */
export interface Scorecard {
  readonly id: string;
  readonly title: string;
  /** 0..1 */
  readonly score: number;
  readonly grade: string;
  /** Element and edge ids the scorecard covers, for highlighting. */
  readonly subjects: readonly string[];
  readonly items: readonly ScoreItem[];
}

export interface Overlay {
  readonly title: string;
  /** Badges by element or edge id. */
  readonly badges: Readonly<Record<string, readonly Badge[]>>;
  readonly scorecards: readonly Scorecard[];
}
