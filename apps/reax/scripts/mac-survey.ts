// reax's public answers about many Mach-O files, compared with what lipo, otool, nm, dyld_info,
// objdump and codesign say of the same files (test/mac-tools.ts asks them, mac-compare.ts compares).
// It is for a person to run on a Mac with Xcode or its command line tools, from apps/reax:
//   node --conditions=source scripts/mac-survey.ts [--per-group 40] [--minutes 8] [--samples] [file...]
// CI asks about a few files only (test/mac-system.test.ts). A difference this shows is a fault of reax,
// or a format of a tool, or a new form of a file, that the comparison does not know yet: look which one
// is right in Apple's headers, and correct that one.
// Without files, on a Mac, it takes an even sample of the system's programs, the developer tools,
// Homebrew, Node and node_modules, and builds some of its own with Apple's compiler (mac-files.ts).
// It prints the first differences of each question, one per line, then every kind of difference with
// the number of files that have it, then a table. It exits 1 when there was a difference, a question no
// tool could answer or a build step that failed. A line with SECOND TOOL names a tool that failed where
// another one answered; it does not change the exit code. --samples first prints what each tool says of
// one file.
// It uses no network and writes only in a temporary folder that it removes.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import { askTools, type FileFacts, findTools, type Tools } from "../test/mac-tools.ts";
import { type Check, type Compared, compareFile, FALSE_COMPLETE, QUESTIONS, type Question } from "./mac-compare.ts";
import { build, macGroups, type Picked, pick } from "./mac-files.ts";

/** Longest wait for one of reax's answers, before it counts as hanging. */
const ANSWER_MS = 120_000;
/** Files whose tools are asked together. */
const CHUNK = 8;
/** Differences printed for one question about one slice; the rest are counted. */
const PRINTED = 5;
/** Lines printed for one question in all; the kinds and the table count the rest. */
const PRINTED_IN_ALL = 150;
const LINE = 600;
/** Kinds of differences listed at the end. */
const KINDS = 100;

interface Row {
  /** Files with an answer on both sides. */
  files: Set<string>;
  different: Set<string>;
  failed: Set<string>;
  /** Files whose first tool failed and a second one answered. */
  second: Set<string>;
  none: Set<string>;
  values: number;
}

/** A difference without what changes from file to file: the numbers, and the names of symbols and
 * libraries. Files with the same fault in reax then share one line. */
export function kindOf(question: Question, difference: string): string {
  const named = /^(entitlements|symbols|procedures|exports|imports|links|read\..*)$/.test(question);
  const text = named ? difference.replace(/^(FALSE COMPLETE: )?.*?(?=: reax )/, "$1...") : difference;
  return text
    .split("\n")[0]!
    .replace(/(reax calls it|reax names it) .*?(?=, )/, "$1 ...")
    .replace(/, nm [^,]*$/, (m) => (/reax names it/.test(text) ? ", nm ..." : m))
    .replace(/otool puts it in (no segment)?.* and that symbol in .*/, (_, none) =>
      none ? "otool puts it in no segment" : "otool puts it in another section",
    )
    .replace(/(^|\s)[@/][^\s,]+/g, "$1...")
    .replace(/\b0x[0-9a-f]+\b|\b\d+\b/gi, "N")
    .slice(0, 300);
}

/** What the survey found. */
export class Tally {
  readonly rows = new Map<Question, Row>(
    QUESTIONS.map((q) => [
      q,
      { files: new Set(), different: new Set(), failed: new Set(), second: new Set(), none: new Set(), values: 0 },
    ]),
  );
  readonly notes = new Map<string, number>();
  /** Each kind of difference or failure, with the files that have it and one line as the example. */
  readonly kinds = new Map<string, { files: Set<string>; first: string }>();
  readonly #printed = new Map<Question, number>();
  falseComplete = 0;
  /** Names longer than reax keeps, compared by the start it keeps, in all files. */
  longNames = 0;
  readonly #print: (line: string) => void;
  constructor(print: (line: string) => void = () => {}) {
    this.#print = print;
  }
  add(c: Compared): void {
    for (const k of c.checks) {
      const row = this.rows.get(k.question)!;
      const line = (what: string) => {
        const text = `${c.path} ${k.arch} ${k.question}: ${what}`;
        const kind = `${k.question}: ${kindOf(k.question, what)}`;
        const same = this.kinds.get(kind) ?? { files: new Set(), first: text };
        this.kinds.set(kind, same);
        same.files.add(c.path);
        return text;
      };
      const print = (text: string) => {
        const n = (this.#printed.get(k.question) ?? 0) + 1;
        this.#printed.set(k.question, n);
        if (n <= PRINTED_IN_ALL) this.#print(text);
        if (n === PRINTED_IN_ALL) this.#print(`... more about ${k.question} is only counted, in the summary below`);
      };
      if (k.second !== undefined) {
        const text = line(`SECOND TOOL ${k.second}`);
        row.second.add(c.path);
        if (row.second.size <= SECOND_PRINTED) this.#print(text);
        continue;
      }
      if (k.miss !== undefined) {
        (k.none ? row.none : row.failed).add(c.path);
        if (!k.none) print(line(`TOOL FAILED ${k.miss}`));
        continue;
      }
      row.files.add(c.path);
      row.values += k.values;
      if (k.differences.length) row.different.add(c.path);
      k.differences.forEach((d, i) => {
        if (d.startsWith(FALSE_COMPLETE)) this.falseComplete++;
        const text = line(d);
        if (i < PRINTED) print(text.length > LINE ? `${text.slice(0, LINE)}...` : text);
      });
      const more = k.differences.length - PRINTED;
      if (more > 0) print(`${c.path} ${k.arch} ${k.question}: ... and ${more} more`);
    }
    this.longNames += c.longNames ?? 0;
    // the same fact about many files is one line: numbers and names differ
    for (const n of c.notes) {
      const text = n.replace(/\b(0x[0-9a-f]+|\d+)\b/g, "N");
      this.notes.set(text, (this.notes.get(text) ?? 0) + 1);
    }
  }
  /** Files with a difference or a failed tool, by question. */
  get bad(): number {
    return [...this.rows.values()].reduce((n, r) => n + r.different.size + r.failed.size, 0);
  }
  /** The kinds, those of the most files first. */
  summary(): string {
    const all = [...this.kinds].sort((a, b) => b[1].files.size - a[1].files.size);
    const lines = all.slice(0, KINDS).map(([kind, { files, first }]) => {
      const example = first.split("\n")[0]!;
      return `${String(files.size).padStart(5)}  ${kind}\n       e.g. ${example.slice(0, LINE)}`;
    });
    if (all.length > KINDS) lines.push(`       ... and ${all.length - KINDS} more kinds`);
    return lines.join("\n") || "    none";
  }
  table(): string {
    const head = [
      "question",
      "files compared",
      "values",
      "equal",
      "different",
      "tool failed",
      "second tool",
      "no tool",
    ];
    const body = [...this.rows].map(([q, r]) => [
      q,
      ...[
        r.files.size,
        r.values,
        r.files.size - r.different.size,
        r.different.size,
        r.failed.size,
        r.second.size,
        r.none.size,
      ].map(String),
    ]);
    const widths = head.map((h, i) => Math.max(h.length, ...body.map((b) => b[i]!.length)));
    const line = (cells: string[]) =>
      cells.map((c, i) => (i ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join("  ");
    return [head, ...body].map(line).join("\n");
  }
}

/** Files per question whose first tool failed that are printed; the table counts all of them. */
const SECOND_PRINTED = 5;

/** What the worker says: the question it asks next, the file's result, or why the comparison itself
 * (not reax, whose errors are differences) could not be made. */
type Told = { asked: string } | { done: Compared } | { failed: string };

/** One worker thread that asks reax. A crash or a hang of reax ends the thread, not the survey. */
export class Lane {
  #worker: Worker | null = null;
  readonly #workspace: string;
  readonly #script: URL;
  readonly #ms: number;
  constructor(workspace: string, script = new URL(import.meta.url), ms = ANSWER_MS) {
    this.#workspace = workspace;
    this.#script = script;
    this.#ms = ms;
  }
  async compare(file: FileFacts): Promise<Compared> {
    this.#worker ??= new Worker(this.#script, { workerData: { macSurvey: this.#workspace } });
    const w = this.#worker;
    let asked = "nothing yet";
    const none: Check = { question: "refused or slow", arch: "-", values: 0, differences: [] };
    const lost = (how: string): Compared => {
      this.#worker = null;
      const differences = [`reax ${asked}: ${how}, the tools read the file`];
      return { path: file.path, checks: [{ ...none, values: 1, differences }], notes: [] };
    };
    let timer: NodeJS.Timeout | undefined;
    let crashed: string | undefined;
    try {
      return await new Promise<Compared>((done) => {
        w.removeAllListeners();
        const wait = () => {
          clearTimeout(timer);
          timer = setTimeout(() => {
            w.removeAllListeners();
            w.on("error", () => {});
            done(lost(`no answer in ${this.#ms / 1000} s`));
            void w.terminate();
          }, this.#ms);
        };
        w.on("message", (m: Told) => {
          if ("asked" in m) {
            asked = m.asked;
            wait();
          } else if ("done" in m) done(m.done);
          else
            done({
              path: file.path,
              checks: [{ ...none, miss: `the survey's own comparison failed: ${m.failed}` }],
              notes: [],
            });
        });
        // An error comes over a port of its own, and can overtake what the thread asked before it. Node gives every
        // message that is left before "exit".
        w.on("error", (e) => {
          crashed = `crashed: ${(e as Error).message}`;
        });
        w.on("exit", (code) => done(lost(crashed ?? `the thread ended with ${code}`)));
        wait();
        w.postMessage(file);
      });
    } finally {
      clearTimeout(timer);
    }
  }
  async close(): Promise<void> {
    this.#worker?.removeAllListeners();
    await this.#worker?.terminate();
  }
}

if (!isMainThread && parentPort && typeof workerData?.macSurvey === "string") {
  const port = parentPort;
  const workspace = workerData.macSurvey as string;
  const tell = (m: Told) => port.postMessage(m);
  port.on("message", (file: FileFacts) => {
    compareFile(file, workspace, (asked) => tell({ asked })).then(
      (done) => tell({ done }),
      (e) => tell({ failed: (e as Error).stack ?? String(e) }),
    );
  });
}

/** The survey's own fault, for each of the files it was asking the tools about. */
const failedToAsk = (files: readonly string[], e: Error): FileFacts[] =>
  files.map((path) => ({ path, slices: { by: "the survey", miss: `its questions failed: ${e.stack ?? e.message}` } }));

export interface Surveyed {
  tally: Tally;
  /** Files compared, and files the time did not reach. */
  compared: number;
  notReached: string[];
}

/** Asks the tools and reax about each file until the time is used up. */
export async function survey(
  tools: Tools,
  files: readonly string[],
  opts: { minutes: number; print?: (line: string) => void; workspace?: string },
): Promise<Surveyed> {
  const tally = new Tally(opts.print);
  const until = Date.now() + opts.minutes * 60_000;
  const queue = [...files];
  const notReached: string[] = [];
  let compared = 0;
  const lanes = Math.max(1, Math.min(3, availableParallelism() - 1));
  await Promise.all(
    Array.from({ length: lanes }, async () => {
      const lane = new Lane(opts.workspace ?? "/");
      try {
        while (queue.length && Date.now() < until) {
          const some = queue.splice(0, CHUNK);
          for (const f of await askTools(tools, some).catch((e: Error) => failedToAsk(some, e))) {
            if (Date.now() >= until) {
              notReached.push(f.path);
              continue;
            }
            tally.add(await lane.compare(f));
            compared++;
          }
        }
      } finally {
        await lane.close();
      }
    }),
  );
  return { tally, compared, notReached: [...notReached, ...queue] };
}

/** The groups' files in turn, so that a survey the time cuts short has seen some of each. */
export function inTurn(groups: readonly (readonly string[])[]): string[] {
  const out = new Set<string>();
  for (let i = 0; groups.some((g) => i < g.length); i++) for (const g of groups) if (i < g.length) out.add(g[i]!);
  return [...out];
}

/** Every file of a survey on this Mac: the picked ones and the ones built here. */
export async function macFiles(tools: Tools, temp: string, most: number, nodeModules: string) {
  const picked: Picked[] = macGroups(tools, nodeModules).map((g) => pick(g, most));
  const built = await build(tools, temp);
  return { picked, built, files: inTurn([built.files, ...picked.map((p) => p.files)]) };
}

const NODE_MODULES = resolve(import.meta.dirname, "..", "..", "..", "node_modules");

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      "per-group": { type: "string", default: "40" },
      minutes: { type: "string", default: "8" },
      samples: { type: "boolean", default: false },
    },
  });
  const [most, minutes] = [Number(values["per-group"]), Number(values.minutes)];
  if (!(most >= 1) || !(minutes > 0)) throw new Error("--per-group and --minutes take a number above 0");
  const temp = mkdtempSync(join(realpathSync(tmpdir()), "reax-mac-survey-"));
  // reax's own state, and any tool's, goes there too
  Object.assign(process.env, { HOME: temp, REAX_HOME: join(temp, "reax") });
  const print = (line: string) => console.log(line);
  try {
    const start = Date.now();
    const tools = await findTools(temp);
    print(`${process.platform} ${process.arch}, Node ${process.version}`);
    for (const k of ["developer", "lipo", "otool", "nm", "objdump", "dyldInfo", "codesign"] as const)
      print(`  ${k}: ${tools[k] ?? "none"}`);
    let files = positionals.map((p) => resolve(p));
    let bad = 0;
    if (!files.length) {
      if (process.platform !== "darwin") throw new Error("name the files: only on a Mac does the survey pick them");
      const all = await macFiles(tools, temp, most, NODE_MODULES);
      files = all.files;
      for (const p of all.picked)
        print(
          `${p.group}: ${p.files.length} of ${p.found} files${Object.entries(p.passed)
            .map(([w, n]) => `; ${n} ${w}`)
            .join("")}`,
        );
      print(`built here: ${all.built.files.length} files`);
      for (const f of all.built.failed) print(`BUILD FAILED ${f}`);
      bad += all.built.failed.length;
    }
    if (values.samples && files.length) await samples(tools, files, print);
    print(`\n${files.length} files, at most ${minutes} minutes\n`);
    const r = await survey(tools, files, { minutes, print });
    print(`\nEach kind of difference, and in how many files\n${r.tally.summary()}`);
    print("\nNot differences: what reax leaves out or calls partial, and in how many files");
    for (const [n, count] of [...r.tally.notes].sort((a, b) => b[1] - a[1])) print(`  ${count}  ${n}`);
    print(`  ${r.tally.longNames} names in all are longer than reax keeps and were compared by their start`);
    print(`\n${r.tally.table()}\n`);
    print(`${r.compared} files compared, ${r.notReached.length} not reached in ${minutes} minutes`);
    print(`${r.tally.falseComplete} times reax said that an answer is complete and it was not (${FALSE_COMPLETE})`);
    print(`${((Date.now() - start) / 1000).toFixed(0)} s`);
    return r.tally.bad + bad ? 1 : 0;
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** The start of what each tool prints for the first file, so that one run shows its format. */
async function samples(tools: Tools, files: readonly string[], print: (line: string) => void): Promise<void> {
  const trace = (argv: readonly string[], output: string) => {
    const lines = output.split("\n");
    print(`$ ${argv.join(" ")}\n${lines.slice(0, 45).join("\n")}\n[${lines.length} lines]\n`);
  };
  await askTools({ ...tools, trace }, files.slice(0, 1));
}

if (import.meta.main && isMainThread) process.exitCode = await main();
