// A failed operation as text, the same for `reax op` and the MCP server.
import { failureModes, isCoreError } from "@re4exa/core/errors";
import { envelope } from "@re4exa/core/policy/taint";
import { sanitizeJson } from "../mcp/sanitize.ts";
import { oneLine, toJson, visible } from "./index.ts";

/** The most characters of an error's detail, and of its message or one string of the detail. */
const DETAIL_CHARS = 6000;
const STRING_CHARS = 1000;

/** Outside the envelope stand reax's own words: for the code, how to fix it, and `hint`; an error without a
 * code has only its reason to give. The error's message and detail can quote the target or the request, or
 * name files beside it, so they stand inside: the message on the first line, then the detail as JSON. What is
 * cut or left out says so. */
export function failureText(e: unknown, origin: string, hint?: string): string {
  const mode = isCoreError(e) ? failureModes()[e.code]! : null;
  const words = mode ? mode.message : "reax has no answer; the reason follows";
  const out = isCoreError(e) && mode ? [`${words} [${e.code}]`, `Fix: ${mode.fix}`] : [words];
  if (hint) out.push(hint);
  const inside: string[] = [];
  const message = (e instanceof Error && e.message) || String(e);
  if (message !== words) inside.push(oneLine(String(sanitizeJson(message, STRING_CHARS).value)));
  if (isCoreError(e) && e.detail) {
    const d = toJson(sanitizeJson(e.detail, STRING_CHARS).value);
    inside.push(d.length <= DETAIL_CHARS ? d : toJson({ detail_left_out: d.length }));
  }
  // the origin can be the caller's own word: `reax daemon run` takes any name
  if (inside.length) out.push(visible(envelope(inside.join("\n"), origin).text));
  return out.join("\n");
}
