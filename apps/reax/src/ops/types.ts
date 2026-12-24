// The operation registry's types. Every capability reax exposes is one Operation: the MCP tool
// list, the CLI, docs/operations.md and the ledger mapping are all generated from these records,
// so they cannot drift apart (plan §3.4).

import type { Platform } from "../ledger/schema.ts";

/** The groups operations belong to. `reax mcp` offers one tool per operation (identify.file is
 * identify_file) and marks it read-only or not from the operation's effect. */
export const TOOLS = [
  "identify",
  "inventory",
  "read",
  "extract",
  "analyze",
  "compare",
  "evidence",
  "evidence_admin",
  "unknown",
  "unknown_write",
  "verify",
  "fetch",
  "doctor",
  "session",
  "annotate",
  "observe",
] as const;
export type Tool = (typeof TOOLS)[number];

export type JsonSchema = {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: false;
  enum?: (string | number)[];
  items?: JsonSchema;
  minimum?: number;
  maximum?: number;
  maxLength?: number;
  default?: unknown;
};

export interface OpContext {
  /** Absolute workspace directory; every path argument is resolved inside it. */
  workspace: string;
  /** The reax home (state directory, holding pm.db). Internal: absent, it is $REAX_HOME, or by
   * default <home>/.reax. */
  home?: string;
  /** Internal (never in a schema, tools.json or the docs): aborted when the caller cancels the run
   * or its deadline passes (the daemon's scheduler). Operations check it at their own points;
   * cancellation in process is cooperative. */
  signal?: AbortSignal;
}

export interface OpResult {
  /** Structured result. */
  data: unknown;
  /** A compact text rendering for a model; target-derived text is marked untrusted by the caller. */
  text: string;
  /** complete: nothing truncated or unresolved within the stated scope; partial: see limitations. */
  coverage: "complete" | "partial";
  limitations: string[];
}

export interface Example {
  title: string;
  args: Record<string, unknown>;
  /** A fixture-relative workspace (apps/reax/fixtures/bin) the example runs against. */
  workspace: "fixtures" | "extra";
  /** Values the result's data must contain (a deep subset match); checked as a doctest. */
  expect: Record<string, unknown>;
}

export interface Operation {
  tool: Tool;
  /** Unique across all tools, e.g. "inventory.native". */
  name: string;
  summary: string;
  input: JsonSchema & { type: "object" };
  effect: "read" | "write" | "exec" | "network";
  cost: "cheap" | "medium" | "deep";
  /** The result carries text taken from the target (strings, names), which must reach a model
   * only inside the untrusted-content envelope. */
  untrusted: boolean;
  platforms: Platform[];
  examples: Example[];
  /** Ledger keys (parity rows) this operation is the reax side of. */
  covers: string[];
  run(ctx: OpContext, args: Record<string, unknown>): Promise<OpResult>;
}
