// rea's tools as reax operations (src/bridge/rea.ts). Two operations instead of one per tool: the full
// list of rea's tools with their schemas takes about 480 KB, 20 times the limit of reax's own list.
import { CoreError } from "@re4exa/core/errors";
import {
  CALL_MS,
  prepareKuna,
  type ReaTool,
  reaArguments,
  reaPath,
  reaTurn,
  saveAnswer,
  withRea,
} from "../bridge/rea.ts";
import { PLATFORMS as ALL } from "../ledger/schema.ts";
import { reaxHome } from "../pm/db.ts";
import type { Operation, OpResult } from "./types.ts";

/** An answer of more bytes than this is written to a file and its start returned. The daemon's results may
 * take 512 KiB, with what reax adds. */
const MAX_ANSWER = 384 * 1024;
const HEAD = 16 * 1024;
const FIRST = 160;

/** rea's own hint: only `readOnlyHint` promises that a tool starts and writes nothing. */
const kind = (t: ReaTool) =>
  t.annotations?.readOnlyHint
    ? "read"
    : t.annotations?.destructiveHint
      ? "may change or delete things"
      : "may write files, start programs or reach a device";

const EMPTY_WORDS = new Set("a an and any for from in of on or the to tool tools with".split(" "));
/** What people ask for, in rea's words. */
const REA_WORD: Record<string, string> = {
  net: "managed",
  dotnet: "managed",
  webassembly: "wasm",
  running: "runtime",
  ios: "apple",
};

/** The start of a word that its other forms share: decompile, decompiling and decompiler give decompil. */
const stem = (w: string) => {
  const one = w.length > 3 ? w.replace(/s$/, "") : w;
  const s = one.replace(/(ation|ion|ing|er|ed|e|y)$/, "");
  return s.length >= 5 ? s : one;
};

/** The tools that hold every word in the name or description, or with `any` at least one; the name counts first. */
export function findTools(tools: readonly ReaTool[], query: string, any = false): ReaTool[] {
  const words = query
    .toLowerCase()
    .split(/[^a-z0-9+#]+/)
    .filter((w) => w && !EMPTY_WORDS.has(w))
    .map((w) => (Object.hasOwn(REA_WORD, w) ? REA_WORD[w]! : stem(w)));
  const score = (t: ReaTool) => {
    const name = t.name.toLowerCase();
    const text = t.description.toLowerCase();
    let s = 0;
    for (const w of words) {
      if (name.includes(w)) s += 10;
      else if (text.includes(w)) s += 1;
      else if (!any) return 0;
    }
    return any ? s : s + 1;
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
    const { tools, version } = await withRea(ctx.workspace, ctx.home, async (s) => ({
      tools: await s.tools,
      version: s.version,
    }));
    if (args.name !== undefined) {
      const t = tools.find((x) => x.name === args.name);
      if (!t) throw noTool(tools, String(args.name), "name");
      const data = { name: t.name, kind: kind(t), description: t.description, input: t.inputSchema };
      const text = `${t.name}: ${t.description}\narguments: ${JSON.stringify(t.inputSchema)}`;
      return { data, text, coverage: "complete", limitations: [] };
    }
    const query = String(args.query ?? "");
    let hits = findTools(tools, query);
    const limitations: string[] = [];
    if (!hits.length) {
      hits = findTools(tools, query, true);
      limitations.push(
        hits.length
          ? "no tool has all of these words: these have at least one of them"
          : "no tool has any of these words: try others, such as decompile, disassembly, android, managed, wasm, firmware, runtime",
      );
    }
    const offset = args.offset as number;
    const items = hits
      .slice(offset, offset + (args.limit as number))
      .map((t) => ({ name: t.name, kind: kind(t), summary: first(t.description) }));
    const end = offset + items.length;
    return {
      data: {
        engine: { id: "rea", version },
        items,
        page: { offset, total: hits.length, next: end < hits.length ? end : null },
      },
      text: [
        `${hits.length} tools; these are ${items.length ? offset + 1 : 0} to ${end}${end < hits.length ? `; next offset ${end}` : ""}`,
        ...items.map((i) => `${i.name}: ${i.summary}`),
      ].join("\n"),
      coverage: limitations.length ? "partial" : "complete",
      limitations,
    };
  },
};

function noTool(tools: readonly ReaTool[], name: string, field: string): CoreError {
  const near = findTools(tools, name, true).slice(0, 5);
  return new CoreError("bad_request", {
    field,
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

/** What rea says of a call it could not do, in parts, so that a long message does not hide the rest. */
function refusal(a: unknown): Record<string, string> {
  const e = (a as { error?: { message?: unknown; remediation?: { action?: unknown }; details?: unknown } } | null)
    ?.error;
  if (typeof e?.message !== "string") return { why: (typeof a === "string" ? a : JSON.stringify(a)).slice(0, 4000) };
  return {
    why: e.message.slice(0, 2000),
    ...(e.remediation?.action ? { action: String(e.remediation.action).slice(0, 2000) } : {}),
    ...(e.details ? { details: JSON.stringify(e.details).slice(0, 2000) } : {}),
  };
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
      arguments: {
        type: "object",
        description: "Its arguments; files and folders are relative to the workspace, and must be inside it",
      },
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
    const name = String(args.tool);
    const ms = args.timeout_ms as number;
    const stopped = new Promise<never>((_, no) =>
      ctx.signal?.addEventListener("abort", () => no(ctx.signal!.reason), { once: true }),
    );
    const problem = await Promise.race([prepareKuna(home), stopped]);
    const { a, version } = await reaTurn(ctx.workspace, ctx.home, ctx.signal, async (s) => {
      const tools = await s.tools;
      const tool = tools.find((t) => t.name === name);
      if (!tool) throw noTool(tools, name, "tool");
      const call = async (tool: string, given: Record<string, unknown>) => {
        const r = (await s.request("tools/call", { name: tool, arguments: given }, ms, ctx.signal)) as ReaAnswer;
        const a = answer(r);
        if (r.isError)
          throw new CoreError("rea_failed", {
            engine: "rea",
            tool,
            ...refusal(a),
            ...(problem ? { helper_not_built: problem } : {}),
          });
        return a;
      };
      const given = reaArguments(ctx.workspace, home, tool, (args.arguments ?? {}) as Record<string, unknown>);
      if (args.open !== undefined) await call("open_binary", { path: reaPath(ctx.workspace, home, String(args.open)) });
      return { a: await call(name, given), version: s.version };
    });
    const limitations = ["this is rea's answer: reax has not checked it; rea states its own limits inside it"];
    const text = JSON.stringify(a);
    let result = a;
    if (Buffer.byteLength(text) > MAX_ANSWER) {
      const file = saveAnswer(home, name, text);
      result = { head: text.slice(0, HEAD), characters: text.length, file };
      limitations.push(`the answer is ${text.length} characters long: only its start is here, all of it is in ${file}`);
    }
    return {
      data: { engine: { id: "rea", version }, tool: name, result },
      text: typeof a === "string" ? a : text,
      coverage: "partial",
      limitations,
    };
  },
};
