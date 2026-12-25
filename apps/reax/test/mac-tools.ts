// The independent side of scripts/mac-survey.ts: what lipo, otool, nm, dyld_info, objdump and
// codesign say about a Mach-O file, as plain values. Every number and name comes from a tool's
// output, none from reax. A tool that is missing, that fails, or whose output its parser cannot read
// gives a `miss` that says why and shows the first lines of the output; it is never taken as "nothing".
// When another tool then answers, its answer still carries what the first one failed with (`before`).
// Off a Mac the same parsers read llvm-lipo, llvm-nm and llvm-objdump (LLVM 18's llvm-otool ignores
// -arch and shows another slice, so it is not used); dyld_info and codesign exist only on a Mac, and
// off it their answers are "no tool".
import { accessSync, closeSync, constants, openSync, readSync } from "node:fs";
import { delimiter, join } from "node:path";
import { runProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import { BIND_TABLES, type Bound, boundRows } from "../scripts/oracle-binds.ts";

const CALL_MS = 120_000;
const OUTPUT_CAP = 1 << 28;
/** Lines and characters of a tool's output shown when it cannot be read. */
const SHOWN_LINES = 12;
const SHOWN_CHARS = 1500;
/** Files given to one call of a tool that takes several. */
const PER_CALL = 16;

export interface Tools {
  lipo: string | null;
  otool: string | null;
  nm: string | null;
  objdump: string | null;
  dyldInfo: string | null;
  codesign: string | null;
  /** What `xcode-select -p` printed; null without developer tools, and off a Mac. */
  developer: string | null;
  env: NodeJS.ProcessEnv;
  /** Called with every command and its output, when set. */
  trace?: (argv: readonly string[], output: string) => void;
}

/** A tool's answer: its value, or why there is none. `none`: the tool is not on this machine. */
export type Answer<T> = Given<T> | { by: string; miss: string; none?: boolean };
/** `before`: the tool that was asked first, and why its answer could not be used. */
interface Given<T> {
  by: string;
  value: T;
  before?: string;
}
export const got = <T>(a: Answer<T>): a is Given<T> => "value" in a;

/** The output is not what the parser knows. */
export class Unreadable extends Error {
  constructor(what: string, text: string) {
    const lines = text.split("\n");
    const more = lines.length > SHOWN_LINES ? `\n    | ... ${lines.length} lines in all` : "";
    const head = lines.slice(0, SHOWN_LINES).join("\n    | ").slice(0, SHOWN_CHARS);
    super(`${what}. The output starts:\n    | ${head}${more}`);
  }
}

export interface Ran {
  stdout: string;
  stderr: string;
  code: number | null;
  /** Why the output cannot be used whatever it says; null for a call that ended by itself. */
  broken: string | null;
}

export async function run(tools: Pick<Tools, "env" | "trace">, argv: readonly string[], cwd?: string): Promise<Ran> {
  try {
    const r = await runProcess({
      program: argv[0]!,
      args: argv.slice(1),
      cwd: cwd ?? tools.env.TMPDIR,
      env: tools.env,
      input: "",
      timeoutMs: CALL_MS,
      maxOutputBytes: OUTPUT_CAP,
      killOnOutputLimit: true,
      detached: true,
      terminationBarrier: true,
    });
    const broken = r.timedOut
      ? `no answer in ${CALL_MS / 1000} s`
      : r.outputTruncated
        ? `the output is over ${OUTPUT_CAP} bytes`
        : null;
    tools.trace?.(argv, `${r.stdout}${r.stderr ? `\n[stderr]\n${r.stderr}` : ""}\n[exit ${r.code ?? r.signal}]`);
    return { stdout: r.stdout, stderr: r.stderr, code: r.code, broken };
  } catch (e) {
    return { stdout: "", stderr: "", code: null, broken: `could not be started: ${(e as Error).message}` };
  }
}

/** The tools of this machine. `temp`: the only folder they are given to write in. On a Mac, Apple's
 * developer tools are looked for only after `xcode-select -p` succeeded: without them the names in
 * /usr/bin are stubs that open a window. */
export async function findTools(temp: string): Promise<Tools> {
  const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: temp, TMPDIR: temp, LC_ALL: "C", TZ: "UTC" };
  if (process.platform !== "darwin") {
    const on = (name: string) => {
      for (const dir of (process.env.PATH ?? "").split(delimiter))
        for (const p of [join(dir, `${name}-18`), join(dir, name)])
          try {
            accessSync(p, constants.X_OK);
            return p;
          } catch {}
      return null;
    };
    const [lipo, nm, objdump] = [on("llvm-lipo"), on("llvm-nm"), on("llvm-objdump")];
    return { lipo, otool: null, nm, objdump, dyldInfo: null, codesign: null, developer: null, env };
  }
  if (process.env.DEVELOPER_DIR) env.DEVELOPER_DIR = process.env.DEVELOPER_DIR;
  // part of macOS itself, not a developer tool
  const codesign = "/usr/bin/codesign";
  const none = { lipo: null, otool: null, nm: null, objdump: null, dyldInfo: null };
  const dev = await run({ env }, ["/usr/bin/xcode-select", "-p"]);
  if (dev.code !== 0 || !dev.stdout.startsWith("/")) return { ...none, codesign, developer: null, env };
  const find = async (name: string) => {
    const r = await run({ env }, ["/usr/bin/xcrun", "-f", name]);
    return r.code === 0 && r.stdout.startsWith("/") ? r.stdout.trim() : null;
  };
  return {
    lipo: await find("lipo"),
    otool: await find("otool"),
    nm: await find("nm"),
    objdump: await find("objdump"),
    dyldInfo: await find("dyld_info"),
    codesign,
    developer: dev.stdout.trim(),
    env,
  };
}

// ------------------------------------------------------------------------------------ otool, lipo

export interface Command {
  index: number;
  cmd: string;
  size: number;
  /** Each label otool prints, with the first value it has in this command (not its sections'). */
  fields: Map<string, string>;
  /** LC_BUILD_VERSION: tool number and version. */
  tools: { tool: string; version: string }[];
  lines: string[];
}
export interface Segment {
  name: string;
  addr: bigint;
  size: number;
  /** From the start of the slice. */
  offset: number;
  fileSize: number;
  /** Bits: 1 read, 2 write, 4 execute. */
  prot: number;
}
export interface Section {
  segment: string;
  name: string;
  addr: bigint;
  size: number;
  offset: number;
  /** As in the file: the section's type is the low byte. */
  flags: number;
}
export interface Load {
  commands: Command[];
  segments: Segment[];
  sections: Section[];
}

/** S_ATTR_PURE_INSTRUCTIONS or S_ATTR_SOME_INSTRUCTIONS: the section holds code. */
export const holdsCode = (s: Section) => (s.flags & 0x80000400) !== 0;
/** S_ZEROFILL, S_GB_ZEROFILL or S_THREAD_LOCAL_ZEROFILL: the section has no bytes in the file. */
export const holdsNothing = (s: Section) => [1, 12, 18].includes(s.flags & 0xff);

const LABEL = /^\s*(time stamp|current version|compatibility version|\S+)(?:\s+(.*?))?\s*$/;

/** `otool -l`: every load command, and the segments and sections in them. */
export function parseLoad(text: string): Load {
  const commands: Command[] = [];
  const blocks: { of: Command; fields: Map<string, string> }[] = [];
  let now: Command | undefined;
  let into: Map<string, string> | undefined;
  for (const line of text.split("\n")) {
    const start = /^Load command (\d+)\s*$/.exec(line);
    if (start) {
      if (Number(start[1]) !== commands.length)
        throw new Unreadable(`otool -l: load command ${start[1]} follows ${commands.length - 1}`, text);
      into = new Map();
      now = { index: commands.length, cmd: "", size: 0, fields: into, tools: [], lines: [] };
      commands.push(now);
      continue;
    }
    if (!now || !into) continue; // the file's name and the Mach header
    now.lines.push(line);
    if (/^Section\s*$/.test(line)) {
      into = new Map();
      blocks.push({ of: now, fields: into });
      continue;
    }
    const m = LABEL.exec(line);
    if (!m) continue;
    const [, label = "", value = ""] = m;
    if (now.cmd === "LC_BUILD_VERSION" && label === "tool") now.tools.push({ tool: value, version: "" });
    else if (now.cmd === "LC_BUILD_VERSION" && label === "version" && now.tools.length)
      now.tools.at(-1)!.version = value;
    else if (!into.has(label)) into.set(label, value);
    if (label === "cmd" && !now.cmd) {
      // a command the tool has no name for: ?(0x00000035) Unknown load command
      const unknown = /^\?\(0x0*([0-9a-f]+)\)/i.exec(value);
      now.cmd = unknown ? `0x${unknown[1]!.toLowerCase()}` : value;
    }
    if (label === "cmdsize") now.size = Number.parseInt(value, 10);
  }
  if (!commands.length) throw new Unreadable("otool -l lists no load command", text);
  const field = (f: Map<string, string>, label: string, c: Command) => {
    const v = f.get(label);
    if (v === undefined) throw new Unreadable(`otool -l: ${c.cmd || "a command"} has no ${label}`, c.lines.join("\n"));
    return v;
  };
  const integer = (f: Map<string, string>, label: string, c: Command) => {
    const m = /^(0x[0-9a-f]+|\d+)\b/i.exec(field(f, label, c));
    if (!m) throw new Unreadable(`otool -l: ${label} of ${c.cmd} is not a number`, c.lines.join("\n"));
    return BigInt(m[1]!);
  };
  const segments: Segment[] = [];
  for (const c of commands) {
    if (!/^(LC_\w+|0x[0-9a-f]+)$/.test(c.cmd) || !(c.size >= 8))
      throw new Unreadable(`otool -l: load command ${c.index} has no name or size`, c.lines.join("\n"));
    if (c.cmd !== "LC_SEGMENT" && c.cmd !== "LC_SEGMENT_64") continue;
    const perms = field(c.fields, "initprot", c);
    const letters = /^([r-])([w-])([x-])$/.exec(perms);
    segments.push({
      name: field(c.fields, "segname", c),
      addr: integer(c.fields, "vmaddr", c),
      size: Number(integer(c.fields, "vmsize", c)),
      offset: Number(integer(c.fields, "fileoff", c)),
      fileSize: Number(integer(c.fields, "filesize", c)),
      prot: letters
        ? (letters[1] === "r" ? 1 : 0) | (letters[2] === "w" ? 2 : 0) | (letters[3] === "x" ? 4 : 0)
        : Number(integer(c.fields, "initprot", c)),
    });
    const listed = blocks.filter((b) => b.of === c).length;
    if (listed !== Number(integer(c.fields, "nsects", c)))
      throw new Unreadable(`otool -l: ${listed} sections listed, nsects says otherwise`, c.lines.join("\n"));
  }
  const sections = blocks.map(({ of, fields }) => ({
    segment: field(fields, "segname", of),
    name: field(fields, "sectname", of),
    addr: integer(fields, "addr", of),
    size: Number(integer(fields, "size", of)),
    offset: Number(integer(fields, "offset", of)),
    flags: Number(integer(fields, "flags", of)),
  }));
  return { commands, segments, sections };
}

/** A name or path otool prints: "/usr/lib/dyld (offset 12)". */
export const unquote = (v: string) => v.replace(/ \(offset \d+\)$/, "");

export interface Header {
  /** The slice shown: "ARM64 E", "X86_64 ALL". */
  cpu: string;
  filetype: string;
  ncmds: number;
  sizeofcmds: number;
  flags: string[];
  bits: number;
}

/** `otool -hv`: the Mach header with its flags as words. */
export function parseHeader(text: string): Header {
  const line = text.split("\n").find((l) => /^\s*MH_(MAGIC|CIGAM)/.test(l));
  const m =
    line && /^\s*MH_(?:MAGIC|CIGAM)(_64)?\s+(\S+\s+\S+)\s.*?\s([A-Z_]+)\s+(\d+)\s+(\d+)(?:\s+(.*?))?\s*$/.exec(line);
  if (!m) throw new Unreadable("otool -hv: no line with the header's fields", text);
  return {
    cpu: m[2]!.replace(/\s+/, " "),
    filetype: m[3]!,
    ncmds: Number(m[4]),
    sizeofcmds: Number(m[5]),
    // LLVM writes some with their MH_, and no flags at all as 0x00000000
    flags: (m[6] ?? "").split(/\s+/).flatMap((x) => (/^(0x0+)?$/.test(x) ? [] : [x.replace(/^MH_/, "")])),
    bits: m[1] ? 64 : 32,
  };
}

/** `lipo -archs`: the slices, in the file's order. */
export function parseArchs(text: string): string[] {
  const lines = text.split("\n").filter((l) => l.trim());
  if (lines.length !== 1 || !/^\s*\w+(\s+\w+)*\s*$/.test(lines[0]!))
    throw new Unreadable("lipo -archs: not one line of architectures", text);
  return lines[0]!.trim().split(/\s+/);
}

/** `otool -f`: where each slice of a universal file starts; null for a file with one architecture. */
export function parseFat(text: string): { offset: number; size: number }[] | null {
  if (!/^Fat headers\s*$/m.test(text)) return null;
  const all = (label: string) => [...text.matchAll(new RegExp(`^\\s*${label} (\\d+)\\s*$`, "gm"))].map((m) => +m[1]!);
  const [n, offsets, sizes] = [all("nfat_arch")[0], all("offset"), all("size")];
  if (!n || offsets.length !== n || sizes.length !== n)
    throw new Unreadable(`otool -f: ${offsets.length} offsets and ${sizes.length} sizes for ${n} slices`, text);
  return offsets.map((offset, i) => ({ offset, size: sizes[i]! }));
}

// ---------------------------------------------------------------------- nm, dyld_info and objdump

/** One entry of the symbol table, as `nm -x` prints it. */
export interface Entry {
  value: bigint;
  type: number;
  /** 1 for the first section; 0 for none. */
  sect: number;
  desc: number;
  name: string;
}
/** A debugger entry (n_type & N_STAB). */
export const isStab = (e: Entry) => (e.type & 0xe0) !== 0;

/** `nm -a -p -x`: every entry of the symbol table, in its order. */
export function parseSymbols(text: string): Entry[] {
  const out: Entry[] = [];
  for (const line of text.split("\n")) {
    const m = /^([0-9a-f]{8}|[0-9a-f]{16}) ([0-9a-f]{2}) ([0-9a-f]{2}) ([0-9a-f]{4}) [0-9a-f]{8}(?: (.*))?$/i.exec(
      line,
    );
    if (m) {
      const [type, sect, desc] = [m[2]!, m[3]!, m[4]!].map((x) => Number.parseInt(x, 16)) as [number, number, number];
      let name = m[5] ?? "";
      // N_INDR: the name of the symbol it stands for follows
      if ((type & 0xe0) === 0 && (type & 0x0e) === 0x0a) name = name.replace(/ \(indirect for .*\)$/, "");
      out.push({ value: BigInt(`0x${m[1]}`), type, sect, desc, name });
    } else if (line.trim() && !/(:|no symbols)\s*$/.test(line))
      throw new Unreadable(`nm: a line that is not a symbol: ${JSON.stringify(line.slice(0, 200))}`, text);
  }
  return out;
}

/** The addresses `dyld_info -function_starts` or `objdump --function-starts=addrs` lists. */
export function parseStarts(text: string): bigint[] {
  const out: bigint[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:0x([0-9a-f]+)|([0-9a-f]{8}|[0-9a-f]{16}))(?:\s+.*)?$/i.exec(line);
    if (m) out.push(BigInt(`0x${m[1] ?? m[2]}`));
    else if (line.trim() && !/:\s*$/.test(line) && !/^\s*no function starts/i.test(line))
      throw new Unreadable(`function starts: a line without an address: ${JSON.stringify(line.slice(0, 200))}`, text);
  }
  return out;
}

/** The names `dyld_info -exports` or `objdump --exports-trie` lists. */
export function parseExports(text: string): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s*(?:0x[0-9a-f]+|\[re-?export\])\s+(.+?)\s*$/i.exec(line);
    if (m) out.push(m[1]!.replace(/ \((?:\S+ )?from [^()]*\)$/, "").replace(/ \[[^\]]*\]$/, ""));
    else if (
      line.trim() &&
      !/:\s*$/.test(line) &&
      !/^\s*offset\s+symbol\s*$/.test(line) &&
      !/^\s*no export/i.test(line)
    )
      throw new Unreadable(`exports: a line that is not an export: ${JSON.stringify(line.slice(0, 200))}`, text);
  }
  return out;
}

/** Where dyld_info says a name is bound from when that is no library, in LLVM's words. */
const PLACES = /^<?(this-image|main-executable|flat-namespace|weak)(?:-def)?(?:-coalesce)?>?$/;

/** What `dyld_info -imports` lists, or objdump with BIND_TABLES: each name with the library it is bound from. */
export function parseBinds(text: string): Bound[] {
  if (!/^\s*-imports:\s*$/m.test(text)) {
    try {
      return boundRows(text);
    } catch (e) {
      throw new Unreadable((e as Error).message, text);
    }
  }
  const out: Bound[] = [];
  for (const line of text.split("\n")) {
    const m = /^\s+0x[0-9a-f]+\s+(\S+?)(?:\+0x[0-9a-f]+)?(?:\s+\[weak[-_ ]import\])?\s+\(from ([^()]+)\)\s*$/i.exec(
      line,
    );
    const from = m && (PLACES.exec(m[2]!)?.[1] ?? m[2]!);
    if (from && !from.startsWith("<")) out.push({ from, name: m[1]! });
    else if (line.trim() && !/:\s*$/.test(line))
      throw new Unreadable(`imports: a line that is not an import: ${JSON.stringify(line.slice(0, 200))}`, text);
  }
  return out;
}

/** The names the loader binds; none when otool shows no table that could have them. */
function bindsOf(load: Answer<Load>, binds: Answer<Bound[]>): Answer<Bound[]> {
  if (!got(load)) return binds;
  const sizes = ["bind_size", "weak_bind_size", "lazy_bind_size"].map((label) =>
    sizeIn(load.value, ["LC_DYLD_INFO", "LC_DYLD_INFO_ONLY"], label),
  );
  if (sizes.some((n) => n > 0) || sizeIn(load.value, ["LC_DYLD_CHAINED_FIXUPS"], "datasize") > 0) return binds;
  if (got(binds) && binds.value.length)
    return { by: binds.by, miss: `${binds.value.length} imports listed, but there is no table of them` };
  return { by: load.by, value: [] };
}

// ---------------------------------------------------------------------------------------- codesign

export interface Signature {
  /** Hex, as codesign prints it: 20400. */
  version: string;
  flags: number;
  codeSlots: number;
  specialSlots: number;
  /** The lines below, each absent when codesign did not print it. */
  identifier?: string;
  format?: string;
  hashType?: string;
  hashSize?: number;
  /** Bytes; 0 for one hash over everything. */
  pageSize?: number;
  team?: string | null;
  /** Bytes of the certificate signature; null when signed ad hoc. */
  cms?: number | null;
  cdhash?: string;
  runtime?: string;
  /** The lines every signature has that were not found, and the output they were looked for in. */
  missing: string[];
}

/** `codesign -d --verbose=4`, which writes to stderr; null for a file without a signature. A line it
 * does not know is skipped; one that every signature has and that is not there is in `missing`. */
export function parseSignature(text: string): Signature | null {
  if (/code object is not signed at all/.test(text)) return null;
  const cd = /^CodeDirectory v=([0-9a-f]+) .*?flags=0x([0-9a-f]+)\S* .*?hashes=(\d+)\+(\d+)/m.exec(text);
  if (!cd) throw new Unreadable("codesign: no CodeDirectory line that can be read", text);
  const missing: string[] = [];
  const line = (label: string, value: string) => new RegExp(`^${label}=${value}\\s*$`, "m").exec(text);
  const need = (label: string, value: string) => {
    const m = line(label, value);
    if (!m) missing.push(new Unreadable(`codesign: no ${label} line that can be read`, text).message);
    return m;
  };
  const out: Signature = {
    version: cd[1]!,
    flags: Number.parseInt(cd[2]!, 16),
    codeSlots: Number(cd[3]),
    specialSlots: Number(cd[4]),
    missing,
  };
  const identifier = need("Identifier", "(.*?)");
  if (identifier) out.identifier = identifier[1]!;
  const format = need("Format", "(.+?)");
  if (format) out.format = format[1]!;
  const hash = need("Hash type", "(\\S+) size=(\\d+).*?");
  if (hash) Object.assign(out, { hashType: hash[1], hashSize: Number(hash[2]) });
  const page = need("Page size", "(\\d+|none)");
  if (page) out.pageSize = page[1] === "none" ? 0 : Number(page[1]);
  const team = need("TeamIdentifier", "(.+?)");
  if (team) out.team = team[1] === "not set" ? null : team[1]!;
  const cms = line("Signature size", "(\\d+)");
  if (cms) out.cms = Number(cms[1]);
  else if (need("Signature", "adhoc")) out.cms = null;
  const [cdhash, runtime] = [line("CDHash", "(\\w+)"), line("Runtime Version", "(\\S+)")];
  if (cdhash) out.cdhash = cdhash[1]!;
  if (runtime) out.runtime = runtime[1]!;
  return out;
}

// --------------------------------------------------------------------------- asking about the files

export interface SliceFacts {
  /** As lipo names it. */
  arch: string;
  /** Where the slice starts in the file. */
  base: number;
  header: Answer<Header>;
  load: Answer<Load>;
  symbols: Answer<Entry[]>;
  /** Virtual addresses. */
  starts: Answer<bigint[]>;
  exports: Answer<string[]>;
  /** What the loader binds, by dyld_info or objdump. */
  binds: Answer<Bound[]>;
  signature: Answer<Signature | null>;
  /** The XML; "" when there are none. */
  entitlements: Answer<string>;
}
export interface FileFacts {
  path: string;
  slices: Answer<SliceFacts[]>;
}

const missing = (by: string): { by: string; miss: string; none: boolean } => ({ by, miss: "no tool", none: true });
const tail = (path: string) => path.split("/").at(-1)!;

/** A parser's value, or what stopped it. */
export function answer<T>(by: string, read: () => T): Answer<T> {
  try {
    return { by, value: read() };
  } catch (e) {
    return { by, miss: (e as Error).message };
  }
}

function read<T>(by: string, r: Ran, text: string, parse: (text: string) => T): Answer<T> {
  if (r.broken) return { by, miss: r.broken };
  if (r.code !== 0) return { by, miss: new Unreadable(`exit ${r.code}`, `${r.stderr}\n${r.stdout}`.trim()).message };
  return answer(by, () => parse(text));
}

/** The part of a call's output about each file: from the line that starts with the file's path and
 * ends with ":" to the next one. */
export function partsOf(text: string, files: readonly string[]): Map<string, string> {
  const out = new Map<string, string>();
  let name: string | null = null;
  let lines: string[] = [];
  const close = () => {
    if (name !== null) out.set(name, lines.join("\n"));
    lines = [];
  };
  for (const line of text.split("\n")) {
    const at = line.endsWith(":")
      ? files.find((f) => line.startsWith(f) && /^( [([][^()[\]]*[)\]])?:$/.test(line.slice(f.length)))
      : undefined;
    if (at === undefined) lines.push(line);
    else {
      close();
      name = at;
    }
  }
  close();
  return out;
}

/** One tool over several files, several to a call. When a shared call failed, or its output does not
 * name every file (nm prints no name for a universal one), each file is asked for alone. */
async function each<T>(
  tools: Tools,
  tool: string | null,
  args: readonly string[],
  files: readonly string[],
  parse: (text: string) => T,
): Promise<Map<string, Answer<T>>> {
  const by = `${tool ? tail(tool) : ""} ${args.join(" ")}`.trim();
  const out = new Map<string, Answer<T>>();
  if (!tool) {
    for (const f of files) out.set(f, missing(by));
    return out;
  }
  for (let i = 0; i < files.length; i += PER_CALL) {
    const some = files.slice(i, i + PER_CALL);
    const r = some.length > 1 ? await run(tools, [tool, ...args, ...some]) : null;
    const parts = r && r.code === 0 && !r.broken ? partsOf(r.stdout, some) : new Map<string, string>();
    for (const f of some) {
      const part = parts.size === some.length ? parts.get(f) : undefined;
      const shared = part === undefined ? null : answer(by, () => parse(part));
      if (shared && got(shared)) out.set(f, shared);
      else {
        const alone = await run(tools, [tool, ...args, f]);
        out.set(f, read(by, alone, alone.stdout, parse));
      }
    }
  }
  return out;
}

/** The first tool that gives an answer; else every tool's reason. */
async function firstOf<T>(
  files: readonly string[],
  ways: ((files: readonly string[]) => Promise<Map<string, Answer<T>>>)[],
): Promise<Map<string, Answer<T>>> {
  const out = new Map<string, Answer<T>>();
  for (const way of ways) {
    const left = files.filter((f) => !out.has(f) || !got(out.get(f)!));
    if (!left.length) break;
    for (const [f, a] of await way(left)) {
      const before = out.get(f);
      if (before && !got(before) && !got(a) && !(before.none && a.none))
        out.set(f, { by: `${before.by}, ${a.by}`, miss: `${before.miss}\n    ${a.miss}` });
      else if (before && !got(before) && !before.none && got(a))
        out.set(f, { ...a, before: `${before.by}: ${before.miss}` });
      else out.set(f, a);
    }
  }
  return out;
}

/** Whether `otool -hv` shows the slice it was asked for: lipo's arm64e is "ARM64 E". */
const shows = (cpu: string, arch: string) => {
  const [type = "", subtype = ""] = cpu.toLowerCase().split(" ");
  return arch.startsWith(type) && (type !== "arm64" || (arch === "arm64e") === (subtype === "e"));
};

const addressOf = (load: Load) => load.segments.find((s) => s.name === "__TEXT")?.addr ?? 0n;

/** The function starts as addresses. No address of a slice lies below its __TEXT, so a list that
 * does holds offsets from it. */
export function startAddresses(starts: readonly bigint[], text: bigint): bigint[] {
  return starts.length && starts.every((a) => a < text) ? starts.map((a) => a + text) : [...starts];
}

const sizeIn = (load: Load, cmds: string[], label: string) =>
  load.commands
    .filter((c) => cmds.includes(c.cmd))
    .reduce((n, c) => n + Number.parseInt(c.fields.get(label) ?? "0", 10), 0);

/** Answers that contradict what otool says of the same slice are no answers: a list that was cut
 * would otherwise pass for the whole one. */
export function crossCheck(f: SliceFacts): SliceFacts {
  const out = { ...f };
  const wrong = (by: string, why: string) => ({ by, miss: why });
  if (got(f.header) && !shows(f.header.value.cpu, f.arch))
    out.header = wrong(f.header.by, `asked for ${f.arch}, it shows ${f.header.value.cpu}`);
  if (!got(f.load)) return out;
  const load = f.load.value;
  if (got(out.header)) {
    const { ncmds, sizeofcmds } = out.header.value;
    const [n, bytes] = [load.commands.length, load.commands.reduce((sum, c) => sum + c.size, 0)];
    if (n !== ncmds || bytes !== sizeofcmds)
      out.load = wrong(f.load.by, `${n} load commands of ${bytes} bytes, the header says ${ncmds} of ${sizeofcmds}`);
  }
  const nsyms = sizeIn(load, ["LC_SYMTAB"], "nsyms");
  if (got(f.symbols) && f.symbols.value.length !== nsyms)
    out.symbols = wrong(f.symbols.by, `${f.symbols.value.length} symbols listed, LC_SYMTAB has ${nsyms}`);
  const bytes = sizeIn(load, ["LC_FUNCTION_STARTS"], "datasize");
  // without a table there are none; LLVM reads what follows an empty one
  if (bytes === 0) out.starts = { by: f.load.by, value: [] };
  else if (got(f.starts)) {
    // each start takes at least one byte of the table, which is padded to 8
    const n = f.starts.value.length;
    if (n > bytes || (n === 0 && bytes > 8))
      out.starts = wrong(f.starts.by, `${n} function starts listed, LC_FUNCTION_STARTS has ${bytes} bytes`);
    else out.starts = { ...f.starts, value: startAddresses(f.starts.value, addressOf(load)) };
  }
  const trie =
    sizeIn(load, ["LC_DYLD_INFO", "LC_DYLD_INFO_ONLY"], "export_size") +
    sizeIn(load, ["LC_DYLD_EXPORTS_TRIE"], "datasize");
  if (trie === 0)
    out.exports =
      got(f.exports) && f.exports.value.length
        ? wrong(f.exports.by, `${f.exports.value.length} exports listed, but there is no exports trie`)
        : { by: f.load.by, value: [] };
  out.binds = bindsOf(f.load, f.binds);
  return out;
}

function isUniversal(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(4);
    return readSync(fd, b, 0, 4, 0) === 4 && [0xcafebabe, 0xcafebabf].includes(b.readUInt32BE(0));
  } finally {
    closeSync(fd);
  }
}

/** Slices nothing has been asked about yet. */
export function slicesAt(archs: { by: string; value: string[] }, bases: readonly number[]): Answer<SliceFacts[]> {
  const none = missing("");
  const rest = { header: none, load: none, symbols: none, starts: none, exports: none, binds: none, signature: none };
  const value = archs.value.map((arch, i) => ({ arch, base: bases[i]!, ...rest, entitlements: none }));
  return { by: archs.by, value };
}

/** What every tool says about these files, slice by slice. */
export async function askTools(tools: Tools, files: readonly string[]): Promise<FileFacts[]> {
  const facts = await Promise.all(
    files.map(async (path): Promise<FileFacts> => {
      if (!tools.lipo || !(tools.otool ?? tools.objdump)) return { path, slices: missing("lipo -archs") };
      const l = await run(tools, [tools.lipo, "-archs", path]);
      const archs = read(`${tail(tools.lipo)} -archs`, l, l.stdout, parseArchs);
      if (!got(archs)) return { path, slices: archs };
      if (archs.value.length === 1 && !isUniversal(path)) return { path, slices: slicesAt(archs, [0]) };
      const f = tools.otool ? [tools.otool, "-f"] : [tools.objdump!, "--macho", "--non-verbose", "--universal-headers"];
      const o = await run(tools, [...f, path]);
      const fat = read(`${tail(f[0]!)} ${f.at(-1)}`, o, o.stdout, parseFat);
      if (!got(fat)) return { path, slices: fat };
      const n = fat.value?.length ?? 0;
      if (n !== archs.value.length)
        return { path, slices: { by: fat.by, miss: `${n} slices, lipo names ${archs.value.length}` } };
      return {
        path,
        slices: slicesAt(
          archs,
          fat.value!.map((x) => x.offset),
        ),
      };
    }),
  );
  const by = new Map<string, { path: string; slice: SliceFacts }[]>();
  for (const f of facts)
    if (got(f.slices))
      for (const slice of f.slices.value) by.set(slice.arch, [...(by.get(slice.arch) ?? []), { path: f.path, slice }]);
  for (const [arch, all] of by) {
    const paths = [...new Set(all.map((x) => x.path))];
    /** `tool` with these arguments, or else objdump with those. */
    const ask = <T>(tool: string | null, args: string[], objdump: string[], parse: (s: string) => T) =>
      firstOf(paths, [
        (some) => each(tools, tool, ["-arch", arch, ...args], some, parse),
        (some) => each(tools, tools.objdump, ["--macho", `--arch=${arch}`, ...objdump], some, parse),
      ]);
    const [header, load, symbols, starts, exports, binds, signature, entitlements] = await Promise.all([
      ask(tools.otool, ["-hv"], ["--private-header"], parseHeader),
      ask(tools.otool, ["-l"], ["--non-verbose", "--private-headers"], parseLoad),
      // LLVM's nm can add names from the exports trie; another nm may not know the option against it
      firstOf(paths, [
        (some) => each(tools, tools.nm, ["-arch", arch, "-a", "-p", "-x", "--no-dyldinfo"], some, parseSymbols),
        (some) => each(tools, tools.nm, ["-arch", arch, "-a", "-p", "-x"], some, parseSymbols),
      ]),
      ask(tools.dyldInfo, ["-function_starts"], ["--function-starts=addrs"], parseStarts),
      ask(tools.dyldInfo, ["-exports"], ["--exports-trie"], parseExports),
      ask(tools.dyldInfo, ["-imports"], BIND_TABLES, parseBinds),
      signatures(tools, arch, paths),
      entitlementsOf(tools, arch, paths),
    ]);
    for (const { path, slice } of all) {
      const f = { header, load, symbols, starts, exports, binds, signature, entitlements };
      for (const [k, v] of Object.entries(f)) Object.assign(slice, { [k]: v.get(path) });
      Object.assign(slice, crossCheck(slice));
    }
  }
  return facts;
}

/** codesign says everything on stderr and fails for a file without a signature, so its files are
 * asked for one at a time. */
async function signatures(tools: Tools, arch: string, files: readonly string[]) {
  const out = new Map<string, Answer<Signature | null>>();
  const by = `codesign -d --verbose=4 -a ${arch}`;
  for (const f of files) {
    if (!tools.codesign) {
      out.set(f, missing(by));
      continue;
    }
    const r = await run(tools, [tools.codesign, "-d", "--verbose=4", "-a", arch, f]);
    const unsigned = r.code !== 0 && /code object is not signed at all/.test(r.stderr);
    out.set(f, unsigned ? { by, value: null } : read(by, r, r.stderr, parseSignature));
  }
  return out;
}

async function entitlementsOf(tools: Tools, arch: string, files: readonly string[]) {
  const out = new Map<string, Answer<string>>();
  const by = `codesign -d --entitlements - --xml -a ${arch}`;
  for (const f of files) {
    if (!tools.codesign) {
      out.set(f, missing(by));
      continue;
    }
    const r = await run(tools, [tools.codesign, "-d", "--entitlements", "-", "--xml", "-a", arch, f]);
    const unsigned = r.code !== 0 && /code object is not signed at all/.test(r.stderr);
    const xml = (text: string) => {
      const t = text.replaceAll("\0", "").trim();
      if (t && !t.startsWith("<")) throw new Unreadable("codesign --entitlements: not XML", text);
      return t;
    };
    out.set(f, unsigned ? { by, value: "" } : read(by, r, r.stdout, xml));
  }
  return out;
}
