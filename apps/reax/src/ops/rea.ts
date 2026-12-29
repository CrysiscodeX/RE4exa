// rea's tools as reax operations (src/bridge/rea.ts). Two operations instead of one per tool: the full
// list of rea's tools with their schemas takes megabytes, which no client can hold.
import { CoreError } from "@re4exa/core/errors";
import { CALL_MS, type ReaTool, reaArguments, reaPath, reaSession, saveAnswer } from "../bridge/rea.ts";
import { PLATFORMS as ALL } from "../ledger/schema.ts";
import { reaxHome } from "../pm/db.ts";
import type { Operation, OpResult } from "./types.ts";

/** An answer longer than this is written to a file and its start returned. */
const MAX_ANSWER = 512 * 1024;
const HEAD = 16 * 1024;
const FIRST = 160;

const kind = (t: ReaTool) =>
  t.annotations?.readOnlyHint ? "read" : t.annotations?.destructiveHint ? "may change or run things" : "analyse";

/** Every word must occur in the name or description; the name counts first. */
export function findTools(tools: readonly ReaTool[], query: string): ReaTool[] {
  const words = query
    .toLowerCase()
    .split(/[\s_.,-]+/)
    .filter(Boolean);
  const score = (t: ReaTool) => {
    const name = t.name.toLowerCase();
    const text = t.description.toLowerCase();
    let s = 0;
    for (const w of words) {
      if (name.includes(w)) s += 10;
      else if (text.includes(w)) s += 1;
      else return 0;
    }
    return s + 1;
  };
  return tools
    .map((t) => ({ t, s: score(t) }))
    .filter((x) => x.s > 0)
    .sort((a, b) => b.s - a.s || (a.t.name < b.t.name ? -1 : 1))
    .map((x) => x.t);
}

const first = (s: string) => {
  const end = s.search(/\.\s/);
  const one = end > 0 ? s.slice(0, end + 1) : s;
  return one.length > FIRST ? `${one.slice(0, FIRST)}...` : one;
};

export const reaTools: Operation = {
  tool: "analyze",
  name: "rea.tools",
  summary:
    "Find the tool for deeper work in rea's set: decompiling and disassembly, call graphs, apps and archives, Android, .NET, JavaScript and Electron, SQLite, firmware, comparison, runtime. Search by words, or pass name for one tool's arguments; run it with rea.call.",
  input: {
    type: "object",
    properties: {
      query: { type: "string", maxLength: 200, description: "Words the tool's name or description must hold" },
      name: { type: "string", maxLength: 100, description: "One tool: its full description and arguments" },
      offset: { type: "integer", minimum: 0, default: 0 },
      limit: { type: "integer", minimum: 1, maximum: 300, default: 40 },
    },
    additionalProperties: false,
  },
  effect: "read",
  cost: "cheap",
  untrusted: false,
  platforms: [...ALL],
  examples: [
    {
      title: "Find the SQLite reader",
      workspace: "fixtures",
      args: { query: "sqlite database" },
      expect: { items: [{ name: "inspect_sqlite_database" }] },
    },
  ],
  covers: [],
  async run(ctx, args): Promise<OpResult> {
    const s = reaSession(ctx.workspace, ctx.home);
    const tools = await s.tools;
    if (args.name !== undefined) {
      const t = tools.find((x) => x.name === args.name);
      if (!t) throw noTool(tools, String(args.name));
      const data = { name: t.name, kind: kind(t), description: t.description, input: t.inputSchema };
      return { data, text: `${t.name}: ${t.description}`, coverage: "complete", limitations: [] };
    }
    const hits = findTools(tools, String(args.query ?? ""));
    const offset = args.offset as number;
    const items = hits
      .slice(offset, offset + (args.limit as number))
      .map((t) => ({ name: t.name, kind: kind(t), summary: first(t.description) }));
    const end = offset + items.length;
    return {
      data: {
        engine: { id: "rea", version: s.version },
        items,
        page: { offset, total: hits.length, next: end < hits.length ? end : null },
      },
      text: items.map((i) => `${i.name}: ${i.summary}`).join("\n"),
      coverage: "complete",
      limitations: [],
    };
  },
};

function noTool(tools: readonly ReaTool[], name: string): CoreError {
  const near = findTools(tools, name.replaceAll("_", " ")).slice(0, 5);
  return new CoreError("bad_request", {
    field: "tool",
    why: `the name of a rea tool (find one with rea.tools)${near.length ? `; near: ${near.map((t) => t.name).join(", ")}` : ""}`,
  });
}

interface ReaAnswer {
  content?: { type: string; text?: string }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** rea's structured answer, or its text (parsed when it is JSON). */
function answer(r: ReaAnswer): unknown {
  if (r.structuredContent !== undefined) return r.structuredContent;
  const text = (r.content ?? []).map((c) => c.text ?? `[${c.type}]`).join("\n");
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

export const reaCall: Operation = {
  tool: "analyze",
  name: "rea.call",
  summary:
    "Run one of rea's tools (see rea.tools). Tools without a path argument work on the opened target: name it in open. Some rea tools run programs, reach devices or the network, or change files. reax does not check rea's answers.",
  input: {
    type: "object",
    properties: {
      tool: { type: "string", maxLength: 100, description: "The tool's name, from rea.tools" },
      arguments: { type: "object", description: "Its arguments; paths are relative to the workspace" },
      open: {
        type: "string",
        maxLength: 4096,
        description: "File to open first (it stays open; name it again when several calls run at once)",
      },
      timeout_ms: { type: "integer", minimum: 1000, maximum: 1_800_000, default: CALL_MS },
    },
    required: ["tool"],
    additionalProperties: false,
  },
  effect: "exec",
  cost: "deep",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "Read a program's build notes with rea",
      workspace: "fixtures",
      args: { tool: "inspect_elf_notes", arguments: { path: "hello-x86_64-linux-gnu.2.28-g" } },
      expect: { engine: { id: "rea" }, tool: "inspect_elf_notes" },
    },
  ],
  covers: [],
  async run(ctx, args): Promise<OpResult> {
    const home = reaxHome(ctx.home);
    const s = reaSession(ctx.workspace, ctx.home);
    const tools = await s.tools;
    const name = String(args.tool);
    if (!tools.some((t) => t.name === name)) throw noTool(tools, name);
    const ms = args.timeout_ms as number;
    const call = async (tool: string, given: Record<string, unknown>) => {
      const r = (await s.request("tools/call", { name: tool, arguments: given }, ms, ctx.signal)) as ReaAnswer;
      const a = answer(r);
      if (r.isError)
        throw new CoreError("rea_failed", {
          engine: "rea",
          tool,
          why: (typeof a === "string" ? a : JSON.stringify(a)).slice(0, 4000),
        });
      return a;
    };
    const given = reaArguments(ctx.workspace, home, (args.arguments ?? {}) as Record<string, unknown>);
    const target = args.open === undefined ? null : reaPath(ctx.workspace, home, String(args.open));
    const a = await s.inTurn(async () => {
      if (target) await call("open_binary", { path: target });
      return call(name, given);
    });
    const limitations = ["this is rea's answer: reax has not checked it; rea states its own limits inside it"];
    const text = JSON.stringify(a);
    let result = a;
    if (text.length > MAX_ANSWER) {
      const file = saveAnswer(home, name, text);
      result = { head: text.slice(0, HEAD), characters: text.length, file };
      limitations.push(`the answer is ${text.length} characters long: only its start is here, all of it is in ${file}`);
    }
    return {
      data: { engine: { id: "rea", version: s.version }, tool: name, result },
      text: (typeof a === "string" ? a : text).slice(0, 8000),
      coverage: "partial",
      limitations,
    };
  },
};
