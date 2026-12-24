// reax's public answers about one Mach-O file against what the tools say of it (test/mac-tools.ts).
// The rules are Apple's headers' (mach-o/loader.h, mach-o/nlist.h) applied to the tools' numbers; how
// nm's letters map to reax's words is in symbolRow().
import { relative } from "node:path";
import { runOperation } from "../src/ops/registry.ts";
import {
  type Answer,
  type Command,
  type Entry,
  type FileFacts,
  got,
  type Header,
  holdsCode,
  holdsNothing,
  isStab,
  type Load,
  type Section,
  type Signature,
  type SliceFacts,
  unquote,
} from "../test/mac-tools.ts";
import { evenly } from "./mac-files.ts";

export const QUESTIONS = [
  "slices",
  "header",
  "commands",
  "fields",
  "signature",
  "entitlements",
  "segments",
  "sections",
  "symbols",
  "procedures",
  "links",
  "exports",
  "imports",
  "overview",
  "read.symbol name",
  "read.symbol address",
  "read.symbol label",
  "read.address",
  "refused or slow",
] as const;
export type Question = (typeof QUESTIONS)[number];

/** One question about one slice of a file. */
export interface Check {
  question: Question;
  arch: string;
  /** How many values were compared. */
  values: number;
  differences: string[];
  /** Why there is no answer to compare with. `none`: the tool is not on this machine. */
  miss?: string;
  none?: boolean;
  /** The tool that failed before another one gave the answer that was compared. */
  second?: string;
}
export interface Compared {
  path: string;
  checks: Check[];
  /** Facts for the reader that are not differences: what reax leaves out and does not say. */
  notes: string[];
}

/** Put before a difference where reax says its answer is whole and it is not. */
export const FALSE_COMPLETE = "FALSE COMPLETE";
/** Most names inventory.native lists for one call. */
const NATIVE_LIMIT = 5000;
/** How much of one slice is asked for. Every call reads the whole file again, so a program with
 * hundreds of thousands of symbols is compared as far as this time goes, and a note says how far. */
export interface Bounds {
  /** Rows of one page. */
  page: number;
  /** Time for the pages of one list. */
  listMs: number;
  /** Time for the single lookups. */
  lookupsMs: number;
  /** One answer that takes longer is a difference. */
  slowMs: number;
}
export const BOUNDS: Bounds = { page: 10_000, listMs: 12_000, lookupsMs: 10_000, slowMs: 5000 };
const LOOKUPS = 20;

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
interface Reply {
  data: Any;
  whole: boolean;
  limitations: string[];
}

/** Asks reax, and remembers what it refused and what was slow. */
class Reax {
  readonly wrong: string[] = [];
  readonly limits = new Set<string>();
  asked = 0;
  readonly #workspace: string;
  readonly #path: string;
  readonly #onAsk: ((what: string) => void) | undefined;
  readonly bounds: Bounds;
  constructor(workspace: string, path: string, bounds: Bounds, onAsk?: (what: string) => void) {
    this.bounds = bounds;
    this.#workspace = workspace;
    this.#path = relative(workspace, path);
    this.#onAsk = onAsk;
  }
  async ask(op: string, args: Record<string, unknown> = {}): Promise<Reply | null> {
    const what = `${op}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ""}`;
    this.asked++;
    this.#onAsk?.(what);
    const start = performance.now();
    try {
      // a budget no answer reaches: whole lists are compared, not what one reply can hold
      const r = await runOperation(
        op,
        { path: this.#path, ...args },
        { workspace: this.#workspace },
        { budget: 2 ** 40 },
      );
      const ms = performance.now() - start;
      const { slowMs } = this.bounds;
      if (ms > slowMs)
        this.wrong.push(`reax ${what} took ${(ms / 1000).toFixed(1)} s, the limit is ${slowMs / 1000} s`);
      if (r.coverage === "partial") for (const l of r.limitations) this.limits.add(`${op}: ${l}`);
      return { data: r.data, whole: r.coverage === "complete", limitations: r.limitations };
    } catch (e) {
      const { code, detail, message, stack } = e as Error & { code?: string; detail?: unknown };
      // an error without a code is a fault, not a refusal
      const how = code ? `${code} ${JSON.stringify(detail)}` : `${message} ${stack?.split("\n")[1]?.trim()}`;
      this.wrong.push(`reax ${what} failed: ${how}, the tools read the file`);
      return null;
    }
  }
  /** The rows of a paged operation: all, or the first ones when the time is up. */
  async rows(op: string, args: Record<string, unknown>): Promise<Rows | null> {
    const items: Any[] = [];
    const until = performance.now() + this.bounds.listMs;
    for (let offset = 0; ; ) {
      const r = await this.ask(op, { ...args, offset, limit: this.bounds.page });
      if (!r) return null;
      items.push(...r.data.items);
      const { next, total } = r.data.page;
      if (next === null || performance.now() > until) return { ...r, items, total };
      if (next <= offset) {
        this.wrong.push(`reax ${op}: the page at ${offset} says that the next one is at ${next}`);
        return { ...r, items, total };
      }
      offset = next;
    }
  }
}
/** `total`: how many rows reax says there are. */
type Rows = Reply & { items: Any[]; total: number };

const hex = (v: bigint | number) => `0x${v.toString(16)}`;
const show = (v: unknown) => (v === null || v === undefined || v === "" ? "none" : String(v));
const byName = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** reax against a tool, value by value, for the names the tool's side has. */
function values(by: string, reax: Record<string, unknown>, tool: Record<string, unknown>, what = ""): string[] {
  return Object.keys(tool)
    .filter((k) => show(reax[k]) !== show(tool[k]))
    .map((k) => `${what}${what ? " " : ""}${k}: reax ${show(reax[k])}, ${by} ${show(tool[k])}`);
}

/** Two lists that must hold the same rows. A row is its key and the rest; rows with one key are shown
 * together. `whole`: reax says its list is complete, so a row it lacks is the worst difference. */
function lists(by: string, reax: readonly string[][], tool: readonly string[][], whole: boolean): string[] {
  const text = (r: readonly string[]) => r.join(" ");
  const left = new Map<string, number>();
  for (const r of tool) left.set(text(r), (left.get(text(r)) ?? 0) + 1);
  const extra: string[][] = [];
  for (const r of reax) {
    const n = left.get(text(r)) ?? 0;
    if (n > 0) left.set(text(r), n - 1);
    else extra.push([...r]);
  }
  const lacks: string[][] = [];
  for (const r of tool) {
    const n = left.get(text(r)) ?? 0;
    if (n > 0) {
      left.set(text(r), n - 1);
      lacks.push([...r]);
    }
  }
  const keyed = new Map<string, string[][]>();
  for (const r of extra) keyed.set(r[0]!, [...(keyed.get(r[0]!) ?? []), r]);
  const out: string[] = [];
  for (const r of lacks) {
    const same = keyed.get(r[0]!)?.shift();
    if (same) out.push(`${r[0]}: reax ${same.slice(1).join(" ")}, ${by} ${r.slice(1).join(" ")}`);
    else out.push(`${whole ? `${FALSE_COMPLETE}: ` : ""}${text(r)}: reax does not list it, ${by} does`);
  }
  // the worst first: only the first few of a file are printed
  out.sort((a, b) => Number(b.startsWith(FALSE_COMPLETE)) - Number(a.startsWith(FALSE_COMPLETE)));
  for (const rest of keyed.values()) for (const r of rest) out.push(`${text(r)}: reax lists it, ${by} does not`);
  if (!out.length) {
    const at = tool.findIndex((r, i) => text(r) !== text(reax[i]!));
    if (at >= 0) out.push(`order: entry ${at} is ${text(reax[at]!)} in reax, ${text(tool[at]!)} in ${by}`);
  }
  return out;
}

// ------------------------------------------------------------------------- what a tool's words mean

/** lipo's names in reax's spelling. arm64 and arm64e are both aarch64, x86_64h is x86_64. */
export const reaxArch = (lipo: string): string => {
  if (lipo === "arm64" || lipo === "arm64e" || lipo === "arm64v8") return "aarch64";
  if (lipo === "x86_64h") return "x86_64";
  if (lipo === "i386") return "x86";
  return /^armv/.test(lipo) ? "arm" : lipo;
};

/** mach-o/loader.h: PLATFORM_MACOS is 1, and so on. */
const PLATFORMS =
  "macos ios tvos watchos bridgeos maccatalyst iossimulator tvossimulator watchossimulator driverkit visionos visionossimulator".split(
    " ",
  );
const SECTION_TYPES =
  "regular zerofill cstring_literals 4byte_literals 8byte_literals literal_pointers non_lazy_symbol_pointers lazy_symbol_pointers symbol_stubs mod_init_func_pointers mod_term_func_pointers coalesced gb_zerofill interposing 16byte_literals dtrace_dof lazy_dylib_symbol_pointers thread_local_regular thread_local_zerofill thread_local_variables thread_local_variable_pointers thread_local_init_function_pointers init_func_offsets".split(
    " ",
  );
/** Security's cs_blobs.h, by the names reax gives them. */
const SIGN_FLAGS: Record<string, number> = {
  valid: 0x1,
  adhoc: 0x2,
  "get-task-allow": 0x4,
  hard: 0x100,
  kill: 0x200,
  "check-expiration": 0x400,
  restrict: 0x800,
  enforcement: 0x1000,
  "library-validation": 0x2000,
  runtime: 0x10000,
  "linker-signed": 0x20000,
};

/** "13.0", "13.0.0" and "13" are one version; otool prints "n/a" for 0. */
const version = (v: unknown) => (show(v) === "n/a" ? "0" : show(v).replace(/(\.0)+$/, ""));

const DYLIBS = [
  "LC_LOAD_DYLIB",
  "LC_LOAD_WEAK_DYLIB",
  "LC_REEXPORT_DYLIB",
  "LC_LOAD_UPWARD_DYLIB",
  "LC_LAZY_LOAD_DYLIB",
];
const plain = (...names: string[]) => names.map((n) => [n, n] as const);
const LINKEDIT = plain("dataoff", "datasize");
const DYLIB = [
  ["name", "name"],
  ["timestamp", "time stamp"],
  ["currentVersion", "current version"],
  ["compatibilityVersion", "compatibility version"],
] as const;
const DYLD_INFO = (["rebase", "bind", "weak_bind", "lazy_bind", "export"] as const).flatMap((k) => {
  const camel = k.replace(/_b/, "B");
  return [[`${camel}Off`, `${k}_off`] as const, [`${camel}Size`, `${k}_size`] as const];
});
/** reax's name of a field and otool's label, for each command reax gives the fields of. */
const FIELDS: Record<string, readonly (readonly [string, string])[]> = {
  LC_SEGMENT: plain("segname"),
  LC_SEGMENT_64: plain("segname"),
  LC_SYMTAB: plain("symoff", "nsyms", "stroff", "strsize"),
  LC_UUID: plain("uuid"),
  LC_MAIN: plain("entryoff", "stacksize"),
  LC_SOURCE_VERSION: plain("version"),
  LC_BUILD_VERSION: plain("platform", "minos", "sdk", "ntools"),
  LC_RPATH: plain("path"),
  LC_DYLD_INFO: DYLD_INFO,
  LC_DYLD_INFO_ONLY: DYLD_INFO,
  ...Object.fromEntries([...DYLIBS, "LC_ID_DYLIB"].map((c) => [c, DYLIB])),
  ...Object.fromEntries(["LC_LOAD_DYLINKER", "LC_ID_DYLINKER", "LC_DYLD_ENVIRONMENT"].map((c) => [c, plain("name")])),
  ...Object.fromEntries(
    ["MACOSX", "IPHONEOS", "TVOS", "WATCHOS"].map((c) => [`LC_VERSION_MIN_${c}`, plain("version", "sdk")]),
  ),
  ...Object.fromEntries(
    ["LC_ENCRYPTION_INFO", "LC_ENCRYPTION_INFO_64"].map((c) => [c, plain("cryptoff", "cryptsize", "cryptid")]),
  ),
  ...Object.fromEntries(
    "LC_CODE_SIGNATURE LC_SEGMENT_SPLIT_INFO LC_FUNCTION_STARTS LC_DATA_IN_CODE LC_DYLIB_CODE_SIGN_DRS LC_LINKER_OPTIMIZATION_HINT LC_DYLD_EXPORTS_TRIE LC_DYLD_CHAINED_FIXUPS"
      .split(" ")
      .map((c) => [c, LINKEDIT]),
  ),
};
const VERSIONS = new Set(["currentVersion", "compatibilityVersion", "version", "minos", "sdk"]);

/** One command's fields as otool prints them, in reax's names and spelling. */
function fieldsOf(c: Command): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [reax, label] of FIELDS[c.cmd] ?? []) {
    const v = c.fields.get(label);
    if (v === undefined) out[reax] = `(otool prints no "${label}")`;
    else if (VERSIONS.has(reax)) out[reax] = version(v);
    else if (label === "time stamp") out[reax] = v.split(" ")[0]!;
    else if (label === "platform") out[reax] = PLATFORMS[Number(v) - 1] ?? v.toLowerCase().replaceAll("_", "");
    else out[reax] = unquote(v);
  }
  c.tools.forEach((t, i) => {
    out[`tool${i}`] = `${t.tool} ${version(t.version)}`;
  });
  return out;
}

const libraries = (l: Load) =>
  l.commands.filter((c) => DYLIBS.includes(c.cmd)).map((c) => unquote(c.fields.get("name") ?? ""));

const N_TYPE = 0x0e;
const [N_UNDF, N_ABS, N_INDR, N_PBUD, N_SECT] = [0x0, 0x2, 0xa, 0xc, 0xe];
/** nm's U: undefined, and not a common symbol, whose value is its size. */
const isUndefined = (e: Entry) => (e.type & N_TYPE) === N_PBUD || ((e.type & N_TYPE) === N_UNDF && e.value === 0n);

/**
 * What reax must say of a symbol, from its raw entry:
 * - nm's T, D, B and S (in a section): the entry's value is its address; a function when otool's
 *   flags say that the section holds instructions (nm says T only for __TEXT,__text), else an object;
 * - A (absolute): the value, kind other; I (indirect): no address, the value points to a name;
 * - U: undefined, from the library its ordinal names; C (common): not an address but a size;
 * - upper case is global, lower case local; what `nm -m` calls "weak external" is weak: the entry is
 *   external and N_WEAK_DEF or N_WEAK_REF is set.
 */
function symbolRow(e: Entry, l: Load, libs: readonly string[] | null): string[] {
  const t = e.type & N_TYPE;
  const s = t === N_SECT ? l.sections[e.sect - 1] : undefined;
  const bind = e.type & 1 ? (e.desc & 0xc0 ? "weak" : "global") : "local";
  let addr = hex(e.value);
  if (isUndefined(e)) addr = "undefined";
  else if (t === N_UNDF) addr = `common, ${e.value} bytes`;
  else if (t === N_INDR) addr = "indirect";
  const ordinal = isUndefined(e) ? e.desc >> 8 : 0;
  return [
    e.name,
    addr,
    s ? (holdsCode(s) ? "function" : "object") : "other",
    bind,
    s ? `${s.segment},${s.name}` : t === N_ABS ? "*ABS*" : "-",
    // 0, 254 and 255 are no library: this file, found at run time, the main program
    libs ? (libs[ordinal - 1] ?? "-") : "?",
  ];
}
const reaxRow = (x: Any, libs: readonly string[] | null): string[] => [
  x.name,
  x.defined ? show(x.addr) : "undefined",
  x.kind,
  x.bind,
  x.section ?? "-",
  libs ? (x.library ?? "-") : "?",
];

/** Where the code sections, the function starts and the symbols put each function. */
export interface Functions {
  /** In address order. `size` null: the file does not list every start. */
  list: { addr: bigint; size: bigint | null; names: Set<string> }[];
  sectionAt: (a: bigint) => Section | undefined;
}
export function functionsOf(l: Load, entries: readonly Entry[], starts: readonly bigint[]): Functions {
  const code = l.sections.filter((s) => holdsCode(s) && s.size > 0);
  const sectionAt = (a: bigint) => code.find((s) => a >= s.addr && a < s.addr + BigInt(s.size));
  const names = new Map<bigint, Set<string>>();
  for (const a of starts) names.set(a, new Set());
  for (const e of entries) {
    if (isStab(e) || (e.type & N_TYPE) !== N_SECT) continue;
    const s = l.sections[e.sect - 1];
    if (!s || !holdsCode(s) || !sectionAt(e.value)) continue;
    names.set(e.value, (names.get(e.value) ?? new Set()).add(e.name));
  }
  const sorted = [...names.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const list = sorted.map((addr, i) => {
    const s = sectionAt(addr);
    const next = sorted[i + 1];
    let end = s ? s.addr + BigInt(s.size) : next;
    if (end !== undefined && next !== undefined && next < end) end = next;
    return { addr, size: starts.length && end !== undefined ? end - addr : null, names: names.get(addr)! };
  });
  return { list, sectionAt };
}

/** The address LC_MAIN's offset has in memory, or the program counter of LC_UNIXTHREAD. */
function entryOf(l: Load): string | null {
  const main = l.commands.find((c) => c.cmd === "LC_MAIN");
  if (main) {
    const off = Number(main.fields.get("entryoff"));
    const s = l.segments.find((x) => x.fileSize > 0 && off >= x.offset && off < x.offset + x.fileSize);
    return s ? hex(s.addr + BigInt(off - s.offset)) : null;
  }
  const thread = l.commands.find((c) => c.cmd === "LC_UNIXTHREAD");
  const pc = thread && /\b(?:rip|eip|pc|srr0)\s+(0x[0-9a-f]+)/i.exec(thread.lines.join("\n"));
  return pc ? hex(BigInt(pc[1]!)) : null;
}

/** Entitlements as XML without what does not change them. */
const plist = (xml: string | null) =>
  (xml ?? "")
    .replace(/^\0+|\0+$/g, "")
    .replace(/<\?xml[^>]*>|<!DOCTYPE[^>]*>|<!--.*?-->/gs, "")
    .replace(/>\s+</g, "><")
    .replace(/<(\w+)\s*><\/\1>/g, "<$1/>")
    .replace(/\s+\/>/g, "/>")
    .trim();

/** Filetype words of both sides without their punctuation. */
const word = (v: unknown) =>
  show(v)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "")
    .replace(/^executable$/, "execute");

// -------------------------------------------------------------------------------- one slice, both sides

interface Sides {
  arch: string;
  /** reax's name of the slice, for the operations that take one. */
  as: string;
  facts: SliceFacts;
  checks: Check[];
  notes: string[];
  /** Both sides of the lists other questions need. */
  functions: Functions | null;
}

function check<T>(
  s: Sides,
  question: Question,
  a: Answer<T>,
  compare: (value: T, by: string) => [number, string[]],
): void {
  if (!got(a)) {
    s.checks.push({
      question,
      arch: s.arch,
      values: 0,
      differences: [],
      miss: `${a.by}: ${a.miss}`,
      none: a.none === true,
    });
    return;
  }
  const [n, differences] = compare(a.value, a.by.split(" ")[0]!);
  s.checks.push({ question, arch: s.arch, values: n, differences });
}

/** Two answers as one: a miss when either is. */
function both<A, B>(a: Answer<A>, b: Answer<B>): Answer<[A, B]> {
  if (!got(a)) return a;
  if (!got(b)) return b;
  return { by: b.by, value: [a.value, b.value] };
}

function compareMacho(s: Sides, m: Any): void {
  const { facts } = s;
  check(s, "header", facts.header, (h: Header, by) => {
    const d = values(by, m.header, { ncmds: h.ncmds, sizeofcmds: h.sizeofcmds });
    if (word(m.header.filetype) !== word(h.filetype))
      d.push(`filetype: reax ${m.header.filetype}, ${by} ${h.filetype}`);
    const [r, t] = [[...m.header.flags].sort().join(" "), [...h.flags].sort().join(" ")];
    if (r !== t) d.push(`flags: reax ${show(r)}, ${by} ${show(t)}`);
    return [4, d];
  });
  check(s, "commands", facts.load, (l: Load, by) => {
    const rows = m.loadCommands.map((c: Any) => [`#${c.index}`, c.cmd, `${c.cmdsize} bytes`]);
    const want = l.commands.map((c) => [`#${c.index}`, c.cmd, `${c.size} bytes`]);
    return [want.length, lists(by, rows, want, m.whole)];
  });
  check(s, "fields", facts.load, (l: Load, by) => {
    let n = 0;
    const d = l.commands.flatMap((c) => {
      const have = m.loadCommands[c.index];
      const want = fieldsOf(c);
      n += Object.keys(want).length;
      const fields = Object.fromEntries(
        Object.entries(have?.fields ?? {}).map(([k, v]) => [
          k,
          VERSIONS.has(k) ? version(v) : /^tool\d+$/.test(k) ? version(v) : v,
        ]),
      );
      if (!FIELDS[c.cmd] && c.fields.size > 2 && !Object.keys(fields).length)
        s.notes.push(`reax gives no fields of ${c.cmd}`);
      return values(by, fields, want, `#${c.index} ${c.cmd}`);
    });
    return [n, d];
  });
  check(s, "signature", facts.signature, (c: Signature | null, by) => {
    const sig = m.signature;
    if (!c || !sig) return [1, !c === !sig ? [] : [`signed: reax ${sig ? "yes" : "no"}, ${by} ${c ? "yes" : "no"}`]];
    // codesign shows one CodeDirectory, the one with the best hash
    const cd = sig.codeDirectories.find((x: Any) => x.hashType === c.hashType?.replace(/-trunc$/, "-truncated"));
    if (!cd && c.hashType !== undefined)
      return [1, [`hash type: reax ${show(sig.codeDirectories.map((x: Any) => x.hashType))}, ${by} ${c.hashType}`]];
    const one = cd ?? sig.codeDirectories[0];
    if (!one) return [1, [`FALSE COMPLETE: reax lists no CodeDirectory, ${by} does`]];
    const named = one.flags.reduce((n: number, f: string) => n | (SIGN_FLAGS[f] ?? 0), 0);
    const reax = {
      ...{ identifier: one.identifier, team: one.team, version: one.version, "page size": one.pageSize },
      ...{ flags: hex(named), hashes: `${one.codeSlots}+${one.specialSlots}`, certificate: sig.cms },
      // every page hash of a file that runs matches
      "pages that match": one.pagesVerified,
    };
    const tool = {
      ...{ version: `0x${c.version}`, flags: hex(c.flags), hashes: `${c.codeSlots}+${c.specialSlots}` },
      ...{ "pages that match": c.codeSlots },
      ...(c.identifier === undefined ? {} : { identifier: c.identifier }),
      ...(c.team === undefined ? {} : { team: c.team }),
      ...(c.pageSize === undefined ? {} : { "page size": c.pageSize }),
      ...(c.cms === undefined ? {} : { certificate: c.cms !== null }),
    };
    const d = values(by, reax, tool);
    for (const x of one.special) if (!x.matches) d.push(`${x.slot}: reax says its hash does not match, ${by} shows it`);
    return [Object.keys(tool).length, d];
  });
  // what codesign did not print was not compared: that is a failed tool, not an equal answer
  if (got(facts.signature))
    for (const why of facts.signature.value?.missing ?? [])
      s.checks.push({ question: "signature", arch: s.arch, values: 0, differences: [], miss: why, none: false });
  check(s, "entitlements", facts.entitlements, (xml, by) =>
    plist(m.signature?.entitlements) === plist(xml)
      ? [1, []]
      : [1, [`reax ${show(plist(m.signature?.entitlements)).slice(0, 300)}, ${by} ${show(plist(xml)).slice(0, 300)}`]],
  );
}

function compareLayout(s: Sides, g: Any): void {
  const { base } = s.facts;
  const perms = (p: number) => `${p & 1 ? "r" : "-"}${p & 2 ? "w" : "-"}${p & 4 ? "x" : "-"}`;
  const at = (offset: number, size: number) => (size ? `file ${base + offset}+${size}` : "not in the file");
  check(s, "segments", s.facts.load, (l: Load, by) => {
    const rows = g.segments.map((x: Any) => [
      ...[
        x.name,
        x.addr,
        `${x.size} bytes`,
        x.fileSize ? `file ${x.offset}+${x.fileSize}` : "not in the file",
        x.perms,
      ],
    ]);
    const want = l.segments.map((x) => [
      ...[x.name, hex(x.addr), `${x.size} bytes`, at(x.offset, x.fileSize), perms(x.prot)],
    ]);
    return [want.length, lists(by, rows, want, g.whole)];
  });
  check(s, "sections", s.facts.load, (l: Load, by) => {
    const rows = g.sections.map((x: Any) => [
      ...[`${x.segment},${x.name}`, x.addr, `${x.size} bytes`],
      ...[
        x.offset === null ? "not in the file" : `file ${x.offset}+${x.fileSize}`,
        x.kind,
        hex(x.flags * 256 + x.type),
      ],
    ]);
    const want = l.sections.map((x) => [
      ...[`${x.segment},${x.name}`, hex(x.addr), `${x.size} bytes`],
      holdsNothing(x) ? "not in the file" : `file ${base + x.offset}+${x.size}`,
      ...[SECTION_TYPES[x.flags & 0xff] ?? hex(x.flags & 0xff), hex(x.flags)],
    ]);
    return [want.length, lists(by, rows, want, g.whole)];
  });
}

/** The libraries symbols come from, by ordinal; null when the header, which says whether the ordinals
 * count, could not be read. Then no symbol's library is compared. */
const ordinals = (f: SliceFacts, l: Load): string[] | null =>
  got(f.header) ? (f.header.value.flags.includes("TWOLEVEL") ? libraries(l) : []) : null;

/** The tool's rows to compare with those reax gave, and whether reax says that its rows are all of
 * them. When the time ended the list, as many of the tool's rows; their number has to be the same in
 * any case. */
function sameLength(s: Sides, r: Rows, want: string[][], what: string): [string[][], string[], boolean] {
  if (r.items.length >= r.total) return [want, [], r.whole];
  s.notes.push(`only the first ${r.items.length} of ${r.total} ${what} were compared: the time was up`);
  const d = r.total === want.length ? [] : [`how many: reax ${r.total}, the tools ${want.length}`];
  return [want.slice(0, r.items.length), d, false];
}

async function compareSymbols(s: Sides, reax: Reax): Promise<void> {
  const { facts } = s;
  const r = await reax.rows("inventory.symbols", { arch: s.as });
  const p = await reax.rows("inventory.procedures", { arch: s.as });
  if (r)
    check(s, "symbols", both(facts.load, facts.symbols), ([l, entries], by) => {
      const libs = ordinals(facts, l);
      const want = entries.filter((e) => !isStab(e)).map((e) => symbolRow(e, l, libs));
      const stabs = entries.length - want.length;
      if (stabs) {
        const said = r.limitations.some((x) => /debug|stab/i.test(x)) ? "says so" : "does not say so";
        s.notes.push(`reax leaves out the debugger entries (stabs) nm -a lists, and ${said}`);
      }
      const [some, d, whole] = sameLength(s, r, want, "symbols");
      const rows = r.items.map((x: Any) => reaxRow(x, libs));
      return [some.length, [...d, ...lists(by, rows, some, whole)]];
    });
  if (p)
    check(s, "procedures", both(both(facts.load, facts.symbols), facts.starts), ([[l, entries], starts], by) => {
      const f = functionsOf(l, entries, starts);
      s.functions = f;
      const want = f.list.map((x) => [hex(x.addr), x.size === null ? "size not known" : `${x.size} bytes`]);
      const rows = p.items.map((x: Any) => [x.addr, x.size === null ? "size not known" : `${x.size} bytes`]);
      const [some, counted, whole] = sameLength(s, p, want, "procedures");
      const d = [...counted, ...lists(by, rows, some, whole)];
      const names = new Map(f.list.map((x) => [hex(x.addr), x.names]));
      for (const x of p.items) {
        const n = names.get(x.addr);
        if (n && (x.name === null ? n.size > 0 : !n.has(x.name)))
          d.push(`${x.addr}: reax names it ${show(x.name)}, nm ${show([...n].join(" or "))}`);
      }
      return [some.length, d];
    });
}

function compareNative(s: Sides, n: Any): void {
  const { facts } = s;
  const side = (l: Any) => ({ count: l.count, complete: l.complete });
  const cut = (all: string[]) => all.sort(byName).slice(0, NATIVE_LIMIT);
  const rows = (names: string[]) => names.map((x) => [x]);
  check(s, "links", both(facts.header, facts.load), ([h, l], by) => {
    const own = l.commands.find((c) => c.cmd === "LC_ID_DYLIB");
    const d = lists(by, rows(n.links), rows(libraries(l).sort(byName)), n.linksComplete);
    d.push(
      ...values(by, n, {
        bits: h.bits,
        ownName: own ? unquote(own.fields.get("name") ?? "") : null,
        linksComplete: true,
      }),
    );
    if (word(n.kind) !== word(h.filetype)) d.push(`kind: reax ${n.kind}, ${by} ${h.filetype}`);
    return [libraries(l).length + 4, d];
  });
  check(s, "exports", both(both(facts.load, facts.symbols), facts.exports), ([[l, entries], names], by) => {
    const trie = l.commands.some((c) => /^LC_DYLD_(INFO|EXPORTS_TRIE)/.test(c.cmd));
    // without a trie (an object file) the exports are not listed, and reax has to say so
    const hidden = entries.some((e) => !isStab(e) && !isUndefined(e) && (e.type & 0x11) === 0x01);
    const complete = (trie || !hidden) && names.length <= NATIVE_LIMIT;
    const d = lists(by, rows(n.exports.names), rows(cut([...names])), n.exports.complete);
    return [names.length + 2, [...d, ...values(by, side(n.exports), { count: names.length, complete }, "the list's")]];
  });
  check(s, "imports", facts.symbols, (entries, by) => {
    const names = entries.filter((e) => !isStab(e) && e.type & 1 && isUndefined(e)).map((e) => e.name);
    const complete = names.length <= NATIVE_LIMIT;
    const d = lists(by, rows(n.imports.names), rows(cut([...names])), n.imports.complete);
    return [names.length + 2, [...d, ...values(by, side(n.imports), { count: names.length, complete }, "the list's")]];
  });
}

function compareOverview(s: Sides, o: Any): void {
  const { facts } = s;
  const parts = both(both(both(facts.header, facts.load), facts.symbols), facts.starts);
  check(s, "overview", parts, ([[[h, l], entries], starts]) => {
    const symbols = entries.filter((e) => !isStab(e));
    const f = functionsOf(l, entries, starts);
    const want = {
      ...{ entry: entryOf(l), links: libraries(l).sort(byName).join(", "), sections: l.sections.length },
      ...{ segments: l.segments.length, undefined: symbols.filter(isUndefined).length },
      ...{ defined: symbols.filter((e) => !isUndefined(e)).length, procedures: f.list.length },
      named: f.list.filter((x) => x.names.size).length,
    };
    const have = {
      ...{ entry: o.entry, links: o.links.join(", "), sections: o.sections, segments: o.segments },
      ...{ defined: o.symbols.defined, undefined: o.symbols.undefined },
      ...{ procedures: o.procedures.total, named: o.procedures.named },
    };
    const d = values("the tools", have, want);
    if (word(o.kind) !== word(h.filetype)) d.push(`kind: reax ${o.kind}, otool ${h.filetype}`);
    return [9, d];
  });
}

// ----------------------------------------------------------------------------------- single lookups

const inside = (a: bigint, x: { addr: bigint; size: number }) => a >= x.addr && a < x.addr + BigInt(x.size);

/** Why an address cannot be named after the symbol below it: a symbol says what an address is only in
 * its own section, or in the same segment before the sections (the Mach header). Null when it can. */
export function misplaced(l: Load, a: bigint, symbol: bigint): string | null {
  const place = (v: bigint) => {
    const segment = l.segments.find((x) => inside(v, x));
    const section = l.sections.find((x) => inside(v, x));
    return section ? `${section.segment},${section.name}` : segment ? `${segment.name}, in no section` : "no segment";
  };
  const [here, there] = [place(a), place(symbol)];
  if (a === symbol || (here === there && here !== "no segment")) return null;
  return `otool puts it in ${here} and that symbol in ${there}`;
}

/** Addresses to ask about: the starts, middles and ends of sections, places inside functions and
 * between symbols, the header, memory without bytes in the file, and places no segment holds. */
function addresses(l: Load, entries: readonly Entry[], f: Functions | null): bigint[] {
  const out: bigint[] = [];
  const placed = entries.filter((e) => !isStab(e) && (e.type & N_TYPE) === N_SECT);
  for (const s of evenly(
    l.sections.filter((x) => x.size > 0),
    4,
  ))
    out.push(s.addr, s.addr + BigInt(Math.floor(s.size / 2)), s.addr + BigInt(s.size) - 1n);
  for (const x of evenly(f?.list ?? [], 3)) out.push(x.addr, x.addr + (x.size ?? 5n) - 1n);
  for (const e of evenly(placed, 3)) out.push(e.value + 3n);
  const end = l.segments.map((s) => s.addr + BigInt(s.size)).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0))[0] ?? 0n;
  const text = l.segments.find((s) => s.name === "__TEXT");
  const always = [0x10n, end, end + 0x1000n, 0xfffffffffffffff0n, ...(text ? [text.addr] : [])];
  const some = evenly(
    [...new Set(out)].filter((a) => !always.includes(a)),
    LOOKUPS - always.length,
  );
  return [...new Set([...always, ...some])];
}

async function compareLookups(s: Sides, reax: Reax): Promise<void> {
  const { facts, functions } = s;
  // half of the time for names, the rest for addresses; three of each in any case
  const start = performance.now();
  const spent = (part: number) => performance.now() - start > reax.bounds.lookupsMs * part;
  const all = both(facts.load, facts.symbols);
  if (!got(all)) {
    for (const q of ["read.symbol name", "read.symbol address", "read.address"] as const)
      check(s, q, all, () => [0, []]);
    return;
  }
  const [l, entries] = all.value;
  const { base } = facts;
  const segmentAt = (a: bigint) => l.segments.find((x) => inside(a, x));
  const sectionAt = (a: bigint) => l.sections.find((x) => inside(a, x));
  const offsetAt = (a: bigint) => {
    const g = segmentAt(a);
    return g && a - g.addr < BigInt(g.fileSize) ? base + g.offset + Number(a - g.addr) : null;
  };
  const counts = { name: 0, address: 0, map: 0 };
  const d = { name: [] as string[], address: [] as string[], label: [] as string[], map: [] as string[] };

  const named = entries.filter((e) => !isStab(e) && e.name !== "");
  const libs = ordinals(facts, l);
  for (const { name } of evenly(named, LOOKUPS)) {
    if (counts.name >= 3 && spent(0.5)) break;
    const r = await reax.ask("read.symbol", { name, arch: s.as });
    if (!r) continue;
    counts.name++;
    const rows = entries.filter((e) => !isStab(e) && e.name === name);
    const want = rows.map((e) => {
      const row = symbolRow(e, l, libs);
      return [...row, `offset ${show(row[1]!.startsWith("0x") ? offsetAt(e.value) : null)}`];
    });
    const have = r.data.symbols.map((x: Any) => [...reaxRow(x, libs), `offset ${show(x.offset)}`]);
    if (!r.data.found) d.name.push(`${name}: reax found no such symbol, nm lists it`);
    d.name.push(...lists("nm", have, want.slice(0, 1000), r.whole));
  }

  const places = entries.filter((e) => !isStab(e) && (e.type & N_TYPE) === N_SECT && e.name !== "");
  for (const a of addresses(l, entries, functions)) {
    if (counts.address >= 3 && spent(1)) break;
    const at = hex(a);
    const seg = segmentAt(a);
    const sec = sectionAt(a);
    const to = await reax.ask("read.address", { address: at, arch: s.as });
    if (to) {
      counts.map++;
      const want = { offset: offsetAt(a), segment: seg ? seg.name : null, section: sec?.name ?? null };
      d.map.push(...values("otool", to.data, want, at));
    }
    const off = offsetAt(a);
    const back = off === null ? null : await reax.ask("read.address", { offset: off, arch: s.as });
    if (back) {
      counts.map++;
      // the first section with a byte there: sections can be empty
      const held = l.sections.find(
        (x) => !holdsNothing(x) && off! >= base + x.offset && off! < base + x.offset + x.size,
      );
      const want = { address: at, segment: seg!.name, section: held?.name ?? null };
      d.map.push(...values("otool", back.data, want, `offset ${off}`));
    }
    const r = await reax.ask("read.symbol", { address: at, arch: s.as });
    if (!r) continue;
    counts.address++;
    d.address.push(...values("otool", r.data, { offset: off }, at));
    if (functions) {
      // the last function at or below the address, when it reaches that far; when the file does not
      // list every start, the last one in the same section, and then reax has to say it is not sure
      let f = functions.list.findLast((x) => x.addr <= a);
      if (
        f &&
        (f.size === null
          ? functions.sectionAt(f.addr) !== functions.sectionAt(a) || !functions.sectionAt(a)
          : a >= f.addr + f.size)
      )
        f = undefined;
      const want = { procedure: f ? hex(f.addr) : null, delta: f ? Number(a - f.addr) : null };
      d.address.push(...values("nm", { procedure: r.data.procedure?.addr ?? null, delta: r.data.delta }, want, at));
      if (f && f.size === null && a > f.addr && !r.limitations.some((x) => /may lie past its end/.test(x)))
        d.address.push(`${at}: reax does not say that ${hex(f.addr)} may end before it, the file records no size`);
    }
    // a symbol names its own address; without a size it names a later one only in its own section
    const low = places.reduce((m, e) => (e.value <= a && e.value > m ? e.value : m), -1n);
    const near = places.find((e) => e.value === low && (low === a || (sec && l.sections[e.sect - 1] === sec)));
    const want = { symbol: near ? hex(near.value) : null, symbolDelta: near ? Number(a - near.value) : null };
    d.address.push(...values("nm", { symbol: r.data.symbol?.addr ?? null, symbolDelta: r.data.symbolDelta }, want, at));
    const wrong = near && r.data.label !== null && !r.data.procedure ? misplaced(l, a, near.value) : null;
    if (wrong) d.label.push(`${at}: reax calls it ${r.data.label}, ${wrong}`);
  }
  const push = (question: Question, n: number, differences: string[]) =>
    s.checks.push({ question, arch: s.arch, values: n, differences });
  push("read.symbol name", counts.name, d.name);
  push("read.symbol address", counts.address, d.address);
  push("read.symbol label", counts.address, d.label);
  push("read.address", counts.map, d.map);
}

// --------------------------------------------------------------------------------------------- a file

/** Asks reax everything about a file and compares it with the tools' answers. `onAsk` is told each
 * question before it is asked, so that one that never comes back has a name. */
export async function compareFile(
  file: FileFacts,
  workspace: string,
  onAsk?: (what: string) => void,
  bounds = BOUNDS,
): Promise<Compared> {
  const reax = new Reax(workspace, file.path, bounds, onAsk);
  const checks: Check[] = [];
  const notes: string[] = [];
  const macho = await reax.ask("inventory.macho");
  const segments = await reax.ask("inventory.segments");
  const native = await reax.ask("inventory.native", { limit: NATIVE_LIMIT });
  const overview = await reax.ask("inventory.overview");
  if (!got(file.slices)) {
    const { by, miss, none } = file.slices;
    checks.push({
      question: "slices",
      arch: "-",
      values: 0,
      differences: [],
      miss: `${by}: ${miss}`,
      none: none === true,
    });
  } else {
    const facts = file.slices.value;
    const want = facts.map((f) => [`${reaxArch(f.arch)}`, `at ${f.base}`]);
    const d: string[] = [];
    for (const r of [macho, segments])
      if (r)
        d.push(
          ...lists(
            "lipo",
            r.data.slices.map((x: Any) => [x.arch, `at ${x.base}`]),
            want,
            r.whole,
          ),
        );
    for (const r of [native, overview])
      if (r)
        d.push(
          ...lists(
            "lipo",
            r.data.slices.map((x: Any) => [x.arch]),
            want.map((w) => [w[0]!]),
            r.whole,
          ),
        );
    const names = facts.map((f) => reaxArch(f.arch));
    for (const [i, f] of facts.entries()) {
      const s: Sides = { arch: f.arch, as: names[i]!, facts: f, checks, notes, functions: null };
      for (const [answer, question] of [
        [f.header, "header"],
        [f.load, "commands"],
        [f.symbols, "symbols"],
        [f.starts, "procedures"],
        [f.exports, "exports"],
      ] as const)
        if (got<unknown>(answer) && answer.before !== undefined) {
          const second = `${answer.by} answered instead of ${answer.before}`;
          checks.push({ question, arch: f.arch, values: 0, differences: [], second });
        }
      const slice = (r: Reply | null) => (r?.data.slices[i] ? { ...r.data.slices[i], whole: r.whole } : null);
      const [m, g, n, o] = [slice(macho), slice(segments), slice(native), slice(overview)];
      if (m) compareMacho(s, m);
      if (g) compareLayout(s, g);
      if (n) compareNative(s, n);
      if (o) compareOverview(s, o);
      if (names.indexOf(names[i]!) < i) {
        const first = facts[names.indexOf(names[i]!)]!.arch;
        d.push(
          `${f.arch}: its symbols cannot be asked for: reax calls it ${names[i]}, and gives ${first} for that name`,
        );
        continue;
      }
      await compareSymbols(s, reax);
      await compareLookups(s, reax);
    }
    checks.push({ question: "slices", arch: facts.map((f) => f.arch).join("+"), values: facts.length, differences: d });
  }
  checks.push({ question: "refused or slow", arch: "-", values: reax.asked, differences: reax.wrong });
  notes.push(...[...reax.limits].map((x) => `reax's answer is partial: ${x}`));
  return { path: file.path, checks, notes: [...new Set(notes)] };
}
