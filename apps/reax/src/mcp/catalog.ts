// The MCP tool list: one tool per operation, made from the registry. tools/list (src/mcp/server.ts)
// and docs/tools.json (scripts/gen.ts) both come from toolList. Operations are not grouped into
// fewer tools because a grouped `inventory` description (the name and summary of each operation, and a
// sentence on how to call one) names no arguments and takes 4,194 characters: 98 over the 4,096
// Claude Code shows, and over the 2,048 where older clients cut.
import type { Operation } from "../ops/types.ts";

/** The most bytes the tools/list result takes as JSON: a client may load it into every
 * conversation. test/mcp.test.ts checks it. */
export const TOOL_LIST_MAX = 16_384;

export interface McpTool {
  name: string;
  description: string;
  inputSchema: Operation["input"];
  annotations?: { readOnlyHint: boolean; destructiveHint?: boolean };
}

/** Operation names hold a ".", which not every MCP client accepts in a tool name. */
export const toolName = (op: Operation): string => op.name.replaceAll(".", "_");

function annotations(effect: Operation["effect"]): McpTool["annotations"] {
  if (effect === "read") return { readOnlyHint: true };
  if (effect === "write") return { readOnlyHint: false, destructiveHint: false };
  // exec and network: MCP's defaults (not read-only, may be destructive) are the careful reading
  return undefined;
}

export function toolList(ops: readonly Operation[]): McpTool[] {
  return ops.map((op) => {
    const hints = annotations(op.effect);
    return {
      name: toolName(op),
      description: op.summary,
      inputSchema: { ...op.input, additionalProperties: false },
      ...(hints ? { annotations: hints } : {}),
    };
  });
}
