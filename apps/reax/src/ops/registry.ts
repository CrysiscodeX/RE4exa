// Every operation reax has, in one list. Generators (scripts/gen.ts) and the runner read only this.
import { join } from "node:path";
import { CoreError } from "@re4exa/core/errors";
import "../errors.ts";
import { PM_FILE, reaxHome } from "../pm/db.ts";
import { readBytes, readStrings, searchBytesOp } from "./bytes.ts";
import { inventoryGo, inventoryMacho, inventoryNotes, inventoryPe, inventoryResources } from "./formats.ts";
import { guideRead } from "./guide.ts";
import { inventorySegments, readAddress, readEntropy } from "./layout.ts";
import { inventoryModel } from "./model.ts";
import { identifyFile, inventoryNative } from "./native.ts";
import type { Page } from "./page.ts";
import { searchSymbols, sessionIndex } from "./pm.ts";
import { reaCall, reaTools } from "./rea.ts";
import { inventoryRust } from "./rust.ts";
import { checkInput } from "./schema.ts";
import { inventoryOverview, inventoryProcedures, inventorySymbols, readSymbol } from "./symbols.ts";
import type { OpContext, Operation, OpResult } from "./types.ts";

export const OPERATIONS: readonly Operation[] = [
  identifyFile,
  inventoryNative,
  inventoryOverview,
  inventorySegments,
  inventorySymbols,
  inventoryProcedures,
  inventoryNotes,
  inventoryResources,
  inventoryMacho,
  inventoryPe,
  inventoryModel,
  inventoryGo,
  inventoryRust,
  readStrings,
  readBytes,
  searchBytesOp,
  readAddress,
  readSymbol,
  readEntropy,
  // session.index before search.symbols: the examples (doctests, --llms) run in this order, and
  // search.symbols' example reads what session.index's example stored
  sessionIndex,
  searchSymbols,
  reaTools,
  reaCall,
  guideRead,
];

const byName = new Map<string, Operation>();
for (const op of OPERATIONS) {
  if (byName.has(op.name)) throw new Error(`operation ${op.name} is registered twice`);
  byName.set(op.name, op);
}

export function operation(name: string): Operation {
  const op = byName.get(name);
  if (!op) throw new CoreError("operation_unknown", { operation: name });
  return op;
}

/** Most text returned for one call; the rest goes behind a handle (WP-3). Error text stays
 * under 8k characters too, below the point where clients cut it. */
export const TEXT_CAP = 8000;

/** Most bytes one result's data and limitations may take together as JSON (rea row C35: refuse
 * early, with a continuation, rather than send something a client cannot take). */
export const RESPONSE_BUDGET = 1024 * 1024;

const size = (v: unknown) => Buffer.byteLength(JSON.stringify(v) ?? "");

/** Limitations may take one part in this many of a budget. */
const LIMITATIONS_SHARE = 8;

/** Limitations over their share of the budget keep the first ones that fit and one more line that
 * counts the rest; the result is then partial. */
export function fitLimitations(r: OpResult, budget: number): OpResult {
  const share = budget / LIMITATIONS_SHARE;
  let used = 0;
  let kept = 0;
  for (const l of r.limitations) {
    used += size(l) + 1;
    if (used > share) break;
    kept++;
  }
  const left = r.limitations.length - kept;
  if (left === 0) return r;
  return {
    ...r,
    coverage: "partial",
    limitations: [...r.limitations.slice(0, kept), `limitations left out to fit the response: ${left}`],
  };
}

/** The rows of a paged result, or null when it is not paged. */
export function pageRows(r: OpResult): unknown[] | null {
  const d = r.data as { items?: unknown[]; page?: Page } | null;
  return d?.page && Array.isArray(d.items) ? d.items : null;
}

/** A paged result with only the first n rows of its page; page.next continues after them, and a
 * limitation says so, with why. All its rows: the result itself. */
export function firstRows(r: OpResult, n: number, why: string): OpResult {
  const d = r.data as { items: unknown[]; page: Page };
  if (n >= d.items.length) return r;
  const page: Page = { ...d.page, limit: n, next: d.page.offset + n };
  return {
    ...r,
    data: { ...d, items: d.items.slice(0, n), page },
    limitations: [...r.limitations, `page shortened to ${n} rows ${why}; continue at offset ${page.next}`],
  };
}

/** The largest n from 1 to max for which fits(n) holds, or 0. fits must hold for every n below one
 * it holds for. */
export function mostRows(max: number, fits: (n: number) => boolean): number {
  let lo = 0;
  let hi = max;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** A paged result over the budget keeps the longest prefix of its page that fits, and page.next
 * continues after it; any other result over the budget is refused. */
function fitPage(name: string, r: OpResult, budget: number): OpResult {
  const bytes = (x: OpResult) => size(x.data) + size(x.limitations);
  const total = bytes(r);
  if (total <= budget) return r;
  const why = `to fit the ${budget}-byte response budget`;
  const n = mostRows((pageRows(r)?.length ?? 0) - 1, (k) => bytes(firstRows(r, k, why)) <= budget);
  if (n === 0) throw new CoreError("result_too_large", { operation: name, bytes: total, budget });
  return firstRows(r, n, why);
}

/** What every result goes through before it leaves reax: the limitations within their share of the
 * response budget, the data and limitations within the budget (paged results shortened, others
 * refused) and the text within TEXT_CAP. */
export function applyBudget(name: string, r: OpResult, budget = RESPONSE_BUDGET): OpResult {
  const fitted = fitPage(name, fitLimitations(r, budget), budget);
  if (fitted.text.length <= TEXT_CAP) return fitted;
  return {
    ...fitted,
    text: `${fitted.text.slice(0, TEXT_CAP)}\n[text cut at ${TEXT_CAP} characters; the full result is in data]`,
  };
}

/** SQLite's results for a database file that the system did not let it open, read or write. */
const SQLITE_REFUSED: Readonly<Record<number, string>> = {
  8: "SQLITE_READONLY",
  10: "SQLITE_IOERR",
  13: "SQLITE_FULL",
  14: "SQLITE_CANTOPEN",
};

/** A file operation that the system refused, as io_failed; any other error as it is. The message stays
 * Node's, because core's probe engine passes on an error's message without its detail. */
function withCode(e: unknown, ctx: OpContext): unknown {
  if (!(e instanceof Error)) return e;
  const { code, syscall, path, errcode } = e as NodeJS.ErrnoException & { errcode?: number };
  if (typeof code !== "string") return e;
  const detail = { errno: code, call: syscall, ...(path === undefined ? {} : { path }) };
  if (typeof syscall === "string") return new CoreError("io_failed", detail, e.message);
  // Node gives SQLite's number for the reason, but no system call and no path
  const refused = code === "ERR_SQLITE_ERROR" ? SQLITE_REFUSED[(errcode ?? 0) & 0xff] : undefined;
  if (refused === undefined) return e;
  const db = join(reaxHome(ctx.home), PM_FILE);
  return new CoreError("io_failed", { errno: refused, call: "sqlite", path: db }, e.message);
}

/** Run a resolved operation, its input checked and the caller's signal checked before it starts. The
 * result is as the operation returned it: the caller applies the budget. */
export async function runUnbudgeted(op: Operation, args: unknown, ctx: OpContext): Promise<OpResult> {
  const checked = checkInput(op.name, op.input, args);
  ctx.signal?.throwIfAborted();
  try {
    return await op.run(ctx, checked);
  } catch (e) {
    throw withCode(e, ctx);
  }
}

/** runUnbudgeted, with the result within the budget. */
export async function runOp(
  op: Operation,
  args: unknown,
  ctx: OpContext,
  opts: { budget?: number } = {},
): Promise<OpResult & { operation: string }> {
  const r = await runUnbudgeted(op, args, ctx);
  return { ...applyBudget(op.name, r, opts.budget ?? RESPONSE_BUDGET), operation: op.name };
}

export function runOperation(
  name: string,
  args: unknown,
  ctx: OpContext,
  opts: { budget?: number } = {},
): Promise<OpResult & { operation: string }> {
  try {
    return runOp(operation(name), args, ctx, opts);
  } catch (e) {
    return Promise.reject(e);
  }
}
