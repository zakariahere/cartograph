import type { z } from "zod";
import type { Element, Model, Props } from "./model.ts";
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
  /** Props with the schema defaults applied: rules never re-implement defaults. */
  props(el: Element): Props;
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
  /** Layout column hint for renderers that lay out in columns (lower = further left). */
  readonly column?: number;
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
