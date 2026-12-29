// reax's operations that are no probes, because they do not read one file: the search in rea's tools, running
// one, and the working guides. rea runs as its own process with the person's rights, so running one of its tools
// needs approval, like assay_exec.
import type { Json } from "@re4exa/core/evidence/jcs";
import { operation, runOperation } from "reax/ops/registry";
import type { ToolContext } from "../contracts.ts";
import { isAssayError } from "../errors.ts";
import type { HandlerResult, ToolSpec } from "./tools.ts";

const TOOLS = [
  {
    name: "assay_rea_tools",
    op: "rea.tools",
    description:
      "Find a rea tool: decompiling, Android, .NET, Electron, databases, firmware. With name: its arguments.",
    effect: "read",
    costHint: "cheap",
  },
  {
    name: "assay_rea_call",
    op: "rea.call",
    description: "Run a tool found with assay_rea_tools, on the file in `open` if it takes no path. Needs approval.",
    effect: "exec",
    costHint: "heavy",
  },
  {
    name: "assay_guide_read",
    op: "guide.read",
    description: "How to approach a file: leanrea (the fastest shell command per kind of file) or rea (its own tools).",
    effect: "none",
    costHint: "cheap",
  },
] as const;

/** reax's texts name its operations; here they have other names. */
const renamed = (text: string) => TOOLS.reduce((t, x) => t.replaceAll(x.op, x.name), text);

export const REAX_TOOL_SPECS: ToolSpec[] = TOOLS.map(({ op, ...spec }) => ({
  ...spec,
  inputSchema: JSON.parse(renamed(JSON.stringify(operation(op).input))) as Json,
}));

type Handler = (ctx: ToolContext, args: Record<string, Json>) => Promise<HandlerResult>;

export function reaxHandlers(workspace: (ctx: ToolContext) => string): Record<string, Handler> {
  const handler =
    (op: string): Handler =>
    async (ctx, args) => {
      const { untrusted } = operation(op);
      const origin = `reax:${op}${typeof args.tool === "string" ? `:${args.tool}` : ""}`;
      try {
        const r = await runOperation(op, args, { workspace: workspace(ctx), signal: ctx.signal });
        const note = r.limitations.map((l) => `[reax: ${renamed(l)}]`).join("\n");
        return { text: r.text ?? JSON.stringify(r.data), untrusted, origin, ...(note ? { note } : {}) };
      } catch (e) {
        // rea's own words about a failure can quote the target
        if (!untrusted || !isAssayError(e) || !e.detail) throw e;
        return { text: renamed(JSON.stringify(e.toJSON())), untrusted, origin, isError: true };
      }
    };
  return Object.fromEntries(TOOLS.map((t) => [t.name, handler(t.op)]));
}
