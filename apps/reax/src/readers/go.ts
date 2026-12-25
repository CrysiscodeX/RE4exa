// Go binaries: the build information the toolchain embeds (.go.buildinfo: Go version, main
// module, dependencies with replacements and sums, build settings) and the pclntab function
// table, which keeps every function's name and entry even when the symbol table is stripped
// (-ldflags=-s). From Go 1.18 on an entry is an offset from the start of the program's code, which
// the runtime's module data gives. Checked against Go's own debug/buildinfo and debug/gosym
// (scripts/oracle-go) and the symbol table go tool nm reads (bench/oracle/go.json).
import { fatSlices, type LayoutSlice, offsetFinder, type Region, rangeFinder } from "./layout.ts";
import { NAME_CAP, Names } from "./limits.ts";

export interface GoModule {
  path: string;
  version: string;
  sum: string | null;
  replace: { path: string; version: string; sum: string | null } | null;
}

export interface GoBuildInfo {
  /** Null when the text in its place is no Go version: obfuscators change it. */
  goVersion: string | null;
  path: string | null;
  main: GoModule | null;
  deps: GoModule[];
  settings: { key: string; value: string }[];
}

/** The build information of another Go program that the file carries, as data or after its own end. Only records of
 * Go 1.18 and later: those of Go 1.13 to 1.17 hold pointers, which mean nothing outside their own program, so they are
 * not listed. */
export interface GoCarried {
  /** The file offset of its record. */
  offset: number;
  goVersion: string;
  /** Null when the record gives none. */
  path: string | null;
}

export interface GoFunc {
  name: string;
  /** The address of its first instruction, or null when the file does not tell it. */
  entry: string | null;
}

const MAGIC = Buffer.from("\xff Go buildinf:", "latin1");

/** The varint at `o` and how many bytes it takes, or null when it does not end in 10 bytes or in the file. */
function uvarint(b: Uint8Array, o: number): { v: number; n: number } | null {
  let v = 0;
  for (let i = 0; i < 10 && o + i < b.length; i++) {
    const x = b[o + i]!;
    v += (x & 0x7f) * 2 ** (7 * i);
    if ((x & 0x80) === 0) return { v, n: i + 1 };
  }
  return null;
}

function parseModinfo(text: string): Omit<GoBuildInfo, "goVersion"> {
  const out: Omit<GoBuildInfo, "goVersion"> = { path: null, main: null, deps: [], settings: [] };
  let last: GoModule | null = null;
  for (const line of text.split("\n")) {
    const f = line.split("\t");
    const mod = (): GoModule => ({ path: f[1] ?? "", version: f[2] ?? "", sum: f[3] || null, replace: null });
    if (f[0] === "path") out.path = f[1] ?? null;
    else if (f[0] === "mod") {
      out.main = mod();
      last = out.main;
    } else if (f[0] === "dep") {
      last = mod();
      out.deps.push(last);
    } else if (f[0] === "=>" && last) last.replace = { path: f[1] ?? "", version: f[2] ?? "", sum: f[3] || null };
    else if (f[0] === "build" && f[1]) {
      const eq = f[1].indexOf("=");
      // a value with spaces or quotes is quoted, as strconv.Quote writes it
      let value = eq >= 0 ? f[1].slice(eq + 1) : "";
      if (value.startsWith('"')) {
        try {
          value = JSON.parse(value) as string;
        } catch {
          // keep it as written
        }
      }
      out.settings.push({ key: eq >= 0 ? f[1].slice(0, eq) : f[1], value });
    }
  }
  return out;
}

/** Longest module text read, in bytes. */
const MODINFO_CAP = 1024 * 1024;

/** Most records of other programs listed. */
export const MAX_CARRIED = 20;

/** The sections named after the program's build information, in ELF and in Mach-O. */
const BUILDINFO_NAMES = [".go.buildinfo", "__go_buildinfo"];
/** A part of the file, up to `end`. */
interface Span {
  start: number;
  end: number;
}
/** The part of the file a slice takes: all of it, but in a universal binary. */
function extent(b: Uint8Array, s: LayoutSlice | null): Span {
  const magic = b.length < 4 ? 0 : new DataView(b.buffer, b.byteOffset, 4).getUint32(0, false);
  const fat = s && (magic === 0xcafebabe || magic === 0xcafebabf) && fatSlices(b).find((x) => x.offset === s.base);
  return fat ? { start: fat.offset, end: Math.min(b.length, fat.offset + fat.size) } : { start: 0, end: b.length };
}

/** The sections named after the build information, and those of them that have bytes in the file. */
function buildInfoSections(s: LayoutSlice, length: number): { named: Region[]; here: (Region & { offset: number })[] } {
  const named = s.sections.filter((x) => BUILDINFO_NAMES.includes(x.name));
  const has = (x: Region): x is Region & { offset: number } => x.offset !== null && x.fileSize > 0 && x.offset < length;
  return { named, here: named.filter(has) };
}

/** These parts in file order, those that overlap or touch made one, so that no byte is searched twice. */
function joined(parts: readonly Span[]): Span[] {
  const out: Span[] = [];
  for (const { start, end } of [...parts].sort((x, y) => x.start - y.start)) {
    const last = out.at(-1);
    if (last && start <= last.end) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

/** Where Go's linker puts the program's own record: in the section named after it or, without one that has bytes, in what
 * is loaded and writable. Data that a program embeds may hold the records of other programs. Where the file lists nothing
 * that is loaded, a record anywhere is taken for its own. */
function ownPlace(s: LayoutSlice | null, all: Span): Span[] {
  const here = s ? buildInfoSections(s, all.end).here : [];
  if (here.length) return joined(here.map((x) => ({ start: x.offset, end: x.offset + x.fileSize })));
  const loaded = s ? loadedRegions(s) : [];
  return loaded.length ? joined(loaded.filter((x) => x.writable)) : [all];
}

/** A build information record that starts at `at`. */
interface InfoRecord {
  at: number;
  goVersion: string | null;
  /** Its module text, or null when the address of that is not in the file. */
  text: { at: number; length: number } | null;
}

/** The program's build information, null when it has none (not a Go program, or Go before 1.13): the first record in its
 * own place, also when it names no Go version, as Go's own reader has it. Any other that names a version is of a program
 * the file carries: `carried` has the first MAX_CARRIED of them in file order, and `more` says there are others.
 * With `others` false only the program's own place is searched. `unread` gets a note when a text is cut. */
export function goRecords(
  file: Uint8Array,
  s: LayoutSlice | null,
  unread: string[] = [],
  others = true,
): { own: GoBuildInfo | null; carried: GoCarried[]; more: boolean } {
  const all = extent(file, s);
  const b = file.subarray(0, all.end);
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // a file can hold any number of false headers: what each names is decoded only once the lengths
  // after it read and it starts as a Go version does
  const versionAt = (o: number, length: number): string | null => {
    if (length > NAME_CAP || !/^(go|devel)/.test(buf.toString("latin1", o, o + Math.min(length, 5)))) return null;
    return buf.toString("utf8", o, o + length);
  };
  let offsetOf: ((addr: bigint) => number | null) | null = null;
  /** The record whose header is at `at`, or null when there is none. One that holds pointers is read only as the
   * program's own. */
  const infoAt = (at: number, own: boolean): InfoRecord | null => {
    const ptrSize = b[at + 14]!;
    const flags = b[at + 15]!;
    if (flags & 2) {
      // Go 1.18+: the version and the module text follow inline, each with a varint length
      const v = uvarint(b, at + 32);
      const vs = v && at + 32 + v.n;
      const m = v && uvarint(b, vs! + v.v);
      if (!m) return null;
      const text = { at: vs! + v.v + m.n, length: m.v };
      const goVersion = versionAt(vs!, v.v);
      // the first 14 bytes are not enough, as a program that looks for them holds them too: the
      // pointer size and Go's flags follow, then a version or at least a module text that is in the file
      const whole = (ptrSize === 4 || ptrSize === 8) && flags < 4 && (v.v > 0 || text.at + text.length <= b.length);
      return goVersion || whole ? { at, goVersion, text } : null;
    }
    // Go 1.13-1.17: pointers to two Go string headers (data pointer, length)
    if (!own || !s || (ptrSize !== 4 && ptrSize !== 8)) return null;
    const big = (flags & 1) !== 0;
    const ptr = (o: number) => (ptrSize === 8 ? d.getBigUint64(o, !big) : BigInt(d.getUint32(o, !big)));
    offsetOf ??= offsetFinder(s);
    /** Where a string lies; null when its address is not in the file, undefined when its header is cut. */
    const str = (hdrAddr: bigint): { at: number; length: number } | null | undefined => {
      const ho = offsetOf!(hdrAddr);
      if (ho === null) return null;
      if (ho + 2 * ptrSize > b.length) return undefined;
      const data = offsetOf!(ptr(ho));
      return data === null ? null : { at: data, length: Number(ptr(ho + ptrSize)) };
    };
    const v = str(ptr(at + 16));
    const m = str(ptr(at + 16 + ptrSize));
    if (!v || m === undefined) return null;
    const goVersion = versionAt(v.at, v.length);
    return goVersion || v.at + v.length <= b.length ? { at, goVersion, text: m } : null;
  };

  const place = ownPlace(s, all);
  let own: InfoRecord | null = null;
  const found: InfoRecord[] = [];
  let i = 0;
  search: for (const { start, end } of others ? [all] : place) {
    // a header starts in this part, and may end after it
    const part = buf.subarray(0, end + MAGIC.length - 1);
    for (let at = part.indexOf(MAGIC, start); at >= 0 && at + 32 <= b.length; at = part.indexOf(MAGIC, at + 1)) {
      while (i < place.length && place[i]!.end <= at) i++;
      const mine: boolean = !own && i < place.length && place[i]!.start <= at;
      // once the list is full, only a record that would be the program's own is decoded: a file can hold any number
      const r: InfoRecord | null = mine || found.length <= MAX_CARRIED ? infoAt(at, mine) : null;
      if (!r) continue;
      if (mine) own = r;
      else if (r.goVersion) found.push(r);
      if (own && (!others || found.length > MAX_CARRIED)) break search;
    }
  }

  const module = (o: number, length: number) => {
    const n = Math.min(length, MODINFO_CAP, Math.max(0, b.length - o));
    if (n < length) unread.push(`the module information is ${length} bytes; the first ${n} were read`);
    const text = new TextDecoder().decode(b.subarray(o, o + n));
    // the text is wrapped in 16-byte sentinels
    return parseModinfo(text.length >= 33 && text[text.length - 17] === "\n" ? text.slice(16, -16) : text);
  };
  const names = new Names(b);
  /** The path in a module text: it is in the first line, with or without a sentinel before it. */
  const pathIn = (r: InfoRecord): string | null => {
    const { at, length } = r.text!;
    const stop = Math.min(at + length, b.length);
    const o = [at + 16, at].find((x) => x + 5 <= stop && buf.toString("latin1", x, x + 5) === "path\t");
    const line = o === undefined ? null : b.subarray(o + 5, Math.min(stop, o + 6 + NAME_CAP));
    const n = line ? line.findIndex((x) => x === 9 || x === 10) : -1;
    // the end of the line was not seen, or nothing where the line can start
    if (at + length > stop && (line ? n < 0 : stop - at < 21))
      unread.push(`the build information record at file offset ${r.at} is cut: its path is not whole`);
    return o === undefined ? null : names.slice(o + 5, n < 0 ? stop - o - 5 : n);
  };
  const carried = found.slice(0, MAX_CARRIED).map((r) => ({ offset: r.at, goVersion: r.goVersion!, path: pathIn(r) }));
  unread.push(...names.notes());
  return {
    own: own && { goVersion: own.goVersion, ...(own.text ? module(own.text.at, own.text.length) : parseModinfo("")) },
    carried,
    more: found.length > MAX_CARRIED,
  };
}

/** The program's own build information, as goRecords gives it. */
export const goBuildInfo = (b: Uint8Array, s: LayoutSlice | null, unread: string[] = []): GoBuildInfo | null =>
  goRecords(b, s, unread, false).own;

/** What tells a Go program by the names of its sections: `named` when one is named after its function table or its
 * build information, with or without bytes in the file; `empty` is the name of the second when none of that name has any. */
export function goSections(b: Uint8Array, s: LayoutSlice): { named: boolean; empty: string | null } {
  const { named, here } = buildInfoSections(s, extent(b, s).end);
  return {
    named: named.length > 0 || pclntabSection(s) !== undefined,
    empty: here.length ? null : (named[0]?.name ?? null),
  };
}

/** Go's function table: its header, and where it lies. */
interface Pclntab {
  /** Its file offset. */
  at: number;
  /** The address it is loaded at, or null when no loaded part of the file holds it. */
  addr: bigint | null;
  version: string;
  le: boolean;
  ptrSize: number;
  nfunc: number;
  /** Its parts, as offsets from `at`: function names, compilation units, files, pc tables, functions. */
  parts: number[];
  /** True from Go 1.18 on: entries are 32-bit offsets from the start of the code, not addresses. */
  offsets: boolean;
  /** The start of the code as the header gives it: 0 from Go 1.26 on, or where a relocation holds it. */
  textStart: bigint;
}

/** Turns what the table stores for a function into its address. */
type Address = (stored: bigint) => bigint;
/** How a pointer is stored: the bits that hold it, and what to add to them. */
interface PointerForm {
  mask: bigint;
  base: bigint;
}

const PCLNTAB_VERSIONS = new Map([
  [0xfffffff1, "1.20+"],
  [0xfffffff0, "1.18-1.19"],
  [0xfffffffa, "1.16-1.17"],
]);
/** The second is its name in position-independent files up to Go 1.25. */
const PCLNTAB_NAMES = [".gopclntab", ".data.rel.ro.gopclntab", "__gopclntab"];
/** The section named after the function table: one with bytes in the file, or one without (a file that
 * holds only the debug information lists it so). */
function pclntabSection(s: LayoutSlice): Region | undefined {
  const named = s.sections.filter((x) => PCLNTAB_NAMES.includes(x.name));
  return named.find((x) => x.offset !== null) ?? named[0];
}
/** True for an object file, which is not linked yet: ELF's ET_REL, or MH_OBJECT in the 64-bit
 * little-endian Mach-O that Go 1.16 and later write. */
function isObject(d: DataView, base: number): boolean {
  if (base + 18 > d.byteLength) return false;
  const magic = d.getUint32(base, false);
  if (magic === 0x7f454c46) return d.getUint16(base + 16, d.getUint8(base + 5) !== 2) === 1;
  return magic === 0xcffaedfe && d.getUint32(base + 12, true) === 1;
}
const MAX_FUNCS = 4_000_000;
/** Most pclntab headers tried, in a file that does not name the section. */
const MAX_TABLES = 4096;
/** Most words that point at a pclntab and are tried as the start of module data. */
const MAX_RECORDS = 10_000;

const wordAt = (d: DataView, o: number, size: number, le: boolean) =>
  size === 8 ? d.getBigUint64(o, le) : BigInt(d.getUint32(o, le));

/** The pclntab whose header is at `at`, or null when there is none of Go 1.16 or later. */
function pclntabAt(d: DataView, at: number): Pclntab | null {
  if (at + 8 > d.byteLength) return null;
  const le = PCLNTAB_VERSIONS.has(d.getUint32(at, true));
  const version = PCLNTAB_VERSIONS.get(d.getUint32(at, le));
  const ptrSize = d.getUint8(at + 7);
  if (version === undefined || d.getUint16(at + 4) !== 0 || ![1, 2, 4].includes(d.getUint8(at + 6))) return null;
  if (ptrSize !== 4 && ptrSize !== 8) return null;
  // 1.18+: nfunc, nfiles, textStart, then the five parts; 1.16-1.17: the same without textStart
  const offsets = version !== "1.16-1.17";
  const first = offsets ? 3 : 2;
  if (at + 8 + (first + 5) * ptrSize > d.byteLength) return null;
  const word = (i: number) => wordAt(d, at + 8 + i * ptrSize, ptrSize, le);
  const nfunc = Number(word(0));
  const parts = [0, 1, 2, 3, 4].map((i) => Number(word(first + i)));
  if (nfunc > MAX_FUNCS || parts.some((p) => at + p >= d.byteLength)) return null;
  return { at, addr: null, version, le, ptrSize, nfunc, parts, offsets, textStart: offsets ? word(2) : 0n };
}

/** What the table stores for function `i` (for i = nfunc, the end of the last), or null past the end of the file. */
function storedEntry(d: DataView, t: Pclntab, i: number): bigint | null {
  const size = t.offsets ? 4 : t.ptrSize;
  const o = t.at + t.parts[4]! + i * 2 * size;
  return o + size <= d.byteLength ? wordAt(d, o, size, t.le) : null;
}

/** The regions of the file that are loaded, by file offset, each with its address. */
function loadedRegions(s: LayoutSlice): { start: number; end: number; addr: bigint; writable: boolean }[] {
  const regions = s.segments.length
    ? s.segments.filter((g) => g.kind === "PT_LOAD" || g.kind.startsWith("LC_SEGMENT"))
    : s.sections;
  return regions.flatMap((g) =>
    g.offset !== null && g.addr && g.perms !== null && g.fileSize > 0
      ? [{ start: g.offset, end: g.offset + g.fileSize, addr: BigInt(g.addr), writable: g.perms[1] === "w" }]
      : [],
  );
}

/** Where the function table and the module data are looked for, which are both loaded: from the first loaded byte in the
 * file to the last. A file, or a slice of one, whose tables list nothing is searched whole. */
function searched(b: Uint8Array, s: LayoutSlice, loaded = loadedRegions(s)): { from: number; to: number } {
  const all = extent(b, s);
  const first = loaded.reduce((a, r) => Math.min(a, r.start), loaded.length ? b.length : all.start);
  const to = loaded.length ? loaded.reduce((a, r) => Math.max(a, Math.min(r.end, b.length)), 0) : all.end;
  return { from: first - (first % 8), to };
}

/** The file offset of the first function table of Go 1.2 to 1.15 in the loaded part of the file, or null. It starts with
 * its magic in either byte order, two zeros, the size of the shortest instruction and that of a pointer. The number of
 * functions follows, then an address and an offset for each, and the address where the last one ends. */
export function oldTable(b: Uint8Array, s: LayoutSlice): number | null {
  const { from, to } = searched(b, s);
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const isTable = (at: number, le: boolean) => {
    if (at + 8 > b.length || d.getUint32(at, le) !== 0xfffffffb || d.getUint16(at + 4) !== 0) return false;
    const size = b[at + 7]!;
    if (![1, 2, 4].includes(b[at + 6]!) || (size !== 4 && size !== 8) || at + 8 + 4 * size > b.length) return false;
    const word = (i: number) => wordAt(d, at + 8 + i * size, size, le);
    const n = Number(word(0));
    return n > 0 && n <= MAX_FUNCS && at + 8 + (2 * n + 2) * size <= b.length && word(1) < word(3);
  };
  // the search starts at the byte 0xfb, which is rare: one that started at 0xff took more than twice as long
  const part = Buffer.from(b.buffer, b.byteOffset, Math.min(b.length, to + 5));
  const first = (bytes: number[], back: number, le: boolean, end: number) => {
    const magic = Buffer.from(bytes);
    for (let o = part.indexOf(magic, from); o >= 0 && o - back < end; o = part.indexOf(magic, o + 1))
      if (o - back >= from && isTable(o - back, le)) return o - back;
    return null;
  };
  const little = first([0xfb, 0xff, 0xff, 0xff, 0, 0], 0, true, to);
  return first([0xfb, 0, 0], 3, false, little ?? to) ?? little;
}

/** The addresses that hold code: the executable sections, or the executable segments of a file that
 * lists no such section. Mach-O sections have their segment's permissions, so there the attributes
 * that mark instructions decide (S_ATTR_PURE_INSTRUCTIONS, S_ATTR_SOME_INSTRUCTIONS). */
function codeRanges(s: LayoutSlice): { start: bigint; end: bigint }[] {
  const runs = (r: Region) => r.addr !== null && r.size > 0 && r.perms?.[2] === "x";
  const sections = s.sections.filter((r) => runs(r) && (r.segment === null || (r.flags & 0x80_0004) !== 0));
  return (sections.length ? sections : s.segments.filter(runs)).map((r) => {
    const start = BigInt(r.addr!);
    return { start, end: start + BigInt(r.size) };
  });
}

/** The forms a pointer may have in this file. In Mach-O it may be a chained fixup: the target in the
 * low bits, as an address or as an offset from the image's own, with dyld's bits above it. */
function pointerForms(s: LayoutSlice): PointerForm[] {
  if (s.segments[0]?.kind !== "LC_SEGMENT_64") return [{ mask: (1n << 64n) - 1n, base: 0n }];
  // the target has 36 bits, or up to 43 in arm64e's formats
  const mask = (1n << 43n) - 1n;
  const image = BigInt(s.segments.find((g) => g.offset === s.base && g.fileSize > 0)?.addr ?? 0);
  return [{ mask, base: 0n }, ...(image ? [{ mask, base: image }] : [])];
}

/** Which of these tables is the program's, and where its functions are, from the module data that
 * points at it (runtime.moduledata, whose first 24 words mean the same from Go 1.16 to 1.27). The
 * record may be anywhere in the data, so every aligned word in [from, to) is looked at. When no
 * table has one, `why` says what was found instead. */
function moduleData(
  d: DataView,
  s: LayoutSlice,
  tables: readonly Pclntab[],
  from: number,
  to: number,
): { table: Pclntab; address: Address } | { why: string } {
  const forms = pointerForms(s);
  let offsetOf: ((addr: bigint) => number | null) | null = null;
  let found: { table: Pclntab; address: Address; id: string } | null = null;
  let tried = 0;
  for (const size of [8, 4])
    for (const le of [true, false]) {
      // the table a stored word may point at, by the word's low 32 bits; `seen` rules most words out
      const byWord = new Map<number, Pclntab>();
      const seen = new Uint8Array(65_536);
      for (const t of tables)
        if (t.ptrSize === size && t.le === le && t.addr !== null)
          for (const f of forms) {
            const w = Number(BigInt.asUintN(32, t.addr - f.base));
            if (!byWord.has(w)) byWord.set(w, t);
            seen[w & 0xffff] = 1;
          }
      if (byWord.size === 0) continue;
      const low = size === 8 && !le ? 4 : 0;
      for (let o = from; o + 24 * size <= to; o += size) {
        const w = d.getUint32(o + low, le);
        if (seen[w & 0xffff] === 0) continue;
        const table = byWord.get(w);
        if (!table) continue;
        if (++tried > MAX_RECORDS) return { why: `more than ${MAX_RECORDS} words of the file point at the pclntab` };
        offsetOf ??= offsetFinder(s);
        for (const f of forms) {
          const m = recordAt(d, o, table, f, offsetOf);
          if (!m) continue;
          if (found && found.id !== m.id)
            return { why: "module data records that agree with the pclntab contradict each other" };
          found ??= { table, ...m };
        }
      }
    }
  return found ?? { why: "no module data that agrees with the pclntab was found" };
}

/** The addresses that the module data at `o` gives, if all it says of the table is so: where its
 * header and parts are, how many entries it has, and the first and the last address it covers. */
function recordAt(
  d: DataView,
  o: number,
  t: Pclntab,
  f: PointerForm,
  offsetOf: (addr: bigint) => number | null,
): { address: Address; id: string } | null {
  const word = (i: number) => wordAt(d, o + i * t.ptrSize, t.ptrSize, t.le);
  const pointer = (stored: bigint) => (stored & f.mask) + f.base;
  // word 0 is the header; words 1, 4, 7, 10 and 13 its parts, and 16 the functions again
  if (pointer(word(0)) !== t.addr) return null;
  for (const [i, p] of [...t.parts, t.parts[4]!].entries())
    if (pointer(word(1 + 3 * i)) !== t.addr + BigInt(p)) return null;
  const first = storedEntry(d, t, 0);
  const last = storedEntry(d, t, t.nfunc);
  if (word(17) !== BigInt(t.nfunc + 1) || first === null || last === null) return null;
  // words 20 to 22: the first function's address, the end of the last one, the start of the code
  const agrees = (address: Address) => pointer(word(20)) === address(first) && pointer(word(21)) === address(last);
  if (!t.offsets) return agrees(pointer) ? { address: pointer, id: `${t.at} ${f.base}` } : null;
  const text = pointer(word(22));
  const pieces = codePieces(d, o, t, text, pointer, offsetOf);
  const address = (stored: bigint) => {
    const p = pieces.find((x) => stored >= x.from && stored < x.to);
    return p ? p.addr + stored - p.from : text + stored;
  };
  return agrees(address) ? { address, id: `${t.at} ${text}` } : null;
}

/** The pieces the code is in, when it is in several: Go splits large programs for some platforms
 * (32-bit ARM, PPC64, Apple's arm64), and the system's linker may move the pieces apart. The module
 * data lists each piece's offsets and address, after word 24 at a place that differs between Go versions. */
function codePieces(
  d: DataView,
  o: number,
  t: Pclntab,
  text: bigint,
  pointer: (stored: bigint) => bigint,
  offsetOf: (addr: bigint) => number | null,
): { from: bigint; to: bigint; addr: bigint }[] {
  const word = (at: number, i: number) => wordAt(d, at + i * t.ptrSize, t.ptrSize, t.le);
  for (let i = 24; i < 64 && o + (i + 3) * t.ptrSize <= d.byteLength; i++) {
    const n = Number(word(o, i + 1));
    if (n < 2 || n > 32 || word(o, i + 2) !== word(o, i + 1)) continue;
    const at = offsetOf(pointer(word(o, i)));
    if (at === null || at + n * 3 * t.ptrSize > d.byteLength) continue;
    const pieces = Array.from({ length: n }, (_, k) => ({
      from: word(at, 3 * k),
      to: word(at, 3 * k + 1),
      addr: pointer(word(at, 3 * k + 2)),
    }));
    if (pieces[0]!.from !== 0n || pieces[0]!.addr !== text) continue;
    if (pieces.some((p, k) => p.to < p.from || (k > 0 && p.from < pieces[k - 1]!.to))) continue;
    // the end of the last function is the end of the last piece, which belongs to it
    pieces[n - 1]!.to++;
    return pieces;
  }
  return [];
}

/** The relocation type that stands for "the load address plus the addend", by ELF machine. */
const RELATIVE = new Map([
  [21, 22], // PPC64
  [22, 12], // S390
  [62, 8], // X86_64
  [183, 1027], // AARCH64
  [243, 3], // RISCV
  [258, 3], // LOONGARCH
]);

/** A copy of a 64-bit ELF file with those relocations applied, for the addresses it was linked at, or
 * null when it has none. A linker may leave the words they are for 0 (lld does). */
function relocated(b: Uint8Array, s: LayoutSlice): Uint8Array | null {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  if (b.length < 64 || d.getUint32(0, false) !== 0x7f454c46 || b[4] !== 2) return null;
  const le = b[5] !== 2;
  const type = RELATIVE.get(d.getUint16(18, le));
  const dynamic = s.segments.find((g) => g.kind === "PT_DYNAMIC" && g.offset !== null);
  if (type === undefined || !dynamic) return null;
  // DT_RELA (7) is the address of the relocations, DT_RELASZ (8) their size in bytes
  let table: bigint | null = null;
  let bytes = 0;
  for (let o = dynamic.offset!; o + 16 <= Math.min(b.length, dynamic.offset! + dynamic.fileSize); o += 16) {
    const tag = d.getBigUint64(o, le);
    if (tag === 0n) break;
    if (tag === 7n) table = d.getBigUint64(o + 8, le);
    if (tag === 8n) bytes = Number(d.getBigUint64(o + 8, le));
  }
  const offsetOf = offsetFinder(s);
  const start = table === null ? null : offsetOf(table);
  if (start === null || bytes < 24) return null;
  const copy = new Uint8Array(b);
  const out = new DataView(copy.buffer);
  for (let o = start; o + 24 <= Math.min(b.length, start + bytes); o += 24) {
    if (d.getBigUint64(o + 8, le) !== BigInt(type)) continue;
    const at = offsetOf(d.getBigUint64(o, le));
    if (at !== null && at + 8 <= copy.length) out.setBigUint64(at, d.getBigUint64(o + 16, le), le);
  }
  return copy;
}

interface Located {
  d: DataView;
  /** The program's function table, or the first in the file when no module data tells which it is. */
  table: Pclntab;
  /** How many were found. */
  tables: number;
  address: Address | null;
  /** Why there is no `address`. */
  why: string;
  /** False for an object file: nothing in it tells where its functions will be. */
  linked: boolean;
}

/** The program's function table and where its functions are, or null when no table can be read. */
function locate(b: Uint8Array, s: LayoutSlice): Located | null {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const loaded = loadedRegions(s);
  const { from, to } = searched(b, s, loaded);
  const found: Pclntab[] = [];
  let tables = 0;
  const add = (at: number) => {
    const t = pclntabAt(d, at);
    if (t && ++tables <= MAX_TABLES) found.push(t);
  };
  const named = pclntabSection(s)?.offset ?? null;
  if (named !== null) add(named);
  else
    for (let o = from; o + 8 <= to; o += 4) {
      const m = d.getUint32(o, true);
      // the magic in either byte order: ff ff ff at one end
      if (m >= 0xfffffff0 || (m & 0xffffff) === 0xffffff) add(o);
    }
  if (found.length === 0) return null;
  if (isObject(d, s.base)) {
    const why = "this is an object file, which is not linked yet";
    return { d, table: found[0]!, tables, address: null, why, linked: false };
  }
  const regionAt = rangeFinder(loaded);
  for (const t of found) {
    const r = regionAt(t.at);
    t.addr = r && r.addr + BigInt(t.at - r.start);
  }
  const m = moduleData(d, s, found, from, to);
  return "why" in m
    ? { d, table: found[0]!, tables, address: null, why: m.why, linked: true }
    : { d, table: m.table, tables, address: m.address, why: "", linked: true };
}

/** What `locate` gives, for a file in which only its relocations tell what the module data points at too. */
function located(b: Uint8Array, s: LayoutSlice): Located | null {
  const at = locate(b, s);
  const copy = at?.linked && !at.address ? relocated(b, s) : null;
  return (copy && locate(copy, s)) ?? at;
}

/** Every function in the pclntab (Go 1.16+), in table order. `unread` says what could not be read,
 * and when the addresses could not be found or confirmed. `version` is null when a section is named
 * after the table and holds none that can be read; the result is null when there is no such section
 * either. `at` is the table's file offset, null when none was read, and `confirmed` is true when module
 * data points at the table. */
export function goFunctions(
  b: Uint8Array,
  s: LayoutSlice,
): { funcs: GoFunc[]; version: string | null; unread: string[]; at: number | null; confirmed: boolean } | null {
  const at = located(b, s);
  if (!at) {
    const name = pclntabSection(s)?.name;
    if (name === undefined) return null;
    const why = `the section ${name} could not be read as a function table of Go 1.16 or later: its functions are not listed`;
    return { funcs: [], version: null, unread: [why], at: null, confirmed: false };
  }
  const { d, table: t, tables, why, linked } = at;
  let { address } = at;
  const confirmed = address !== null;
  const unread: string[] = [];
  if (!address && tables > 1) {
    const tried = tables > MAX_TABLES ? ` (the first ${MAX_TABLES} were tried)` : "";
    unread.push(
      `${tables} Go function tables were found, and which one is the program's is not known${tried}: the first is listed`,
    );
  }
  const codeAt = rangeFinder(codeRanges(s));
  if (!address && linked && !t.offsets) {
    address = (stored) => stored;
    unread.push(`${why}: the addresses are the ones the table itself holds`);
  } else if (!address && linked && t.textStart !== 0n && codeAt(t.textStart)) {
    address = (stored) => t.textStart + stored;
    unread.push(`${why}: the addresses rest on the start of the code that the pclntab's own header gives`);
  } else if (!address)
    unread.push(`the start of the code was not found (${why}): the functions are listed without addresses`);

  const funcs: GoFunc[] = [];
  const names = new Names(b);
  const functab = t.at + t.parts[4]!;
  const nameStart = t.at + t.parts[0]!;
  // the name table ends where the next part starts
  const nameEnd = t.parts.reduce((a, p) => (p > t.parts[0]! ? Math.min(a, t.at + p) : a), b.length);
  const size = t.offsets ? 4 : t.ptrSize;
  let outside = 0;
  let differ = 0;
  let noRecord = 0;
  let noName = 0;
  for (let i = 0; i < t.nfunc; i++) {
    const e = functab + i * 2 * size;
    if (e + 2 * size > b.length) {
      unread.push(`${t.nfunc - i} functions of the pclntab lie past the end of the file`);
      break;
    }
    const stored = wordAt(d, e, size, t.le);
    let entry = address?.(stored) ?? null;
    // the function's record starts with its entry, as large as in the table; the offset of its name follows
    const record = functab + Number(wordAt(d, e + size, size, t.le)) + size;
    let name = "";
    if (record + 4 > b.length) noRecord++;
    else {
      const again = wordAt(d, record - size, size, t.le);
      // Go 1.16 and 1.17 store pointers: two forms of one address are not a difference
      if (entry !== null && again !== stored && address!(again) !== entry) {
        entry = null;
        differ++;
      }
      const o = nameStart + d.getInt32(record, t.le);
      if (o < nameStart || o >= nameEnd) noName++;
      // names are UTF-8 (Go writes "·" in some generated names)
      else name = names.at(o, nameEnd);
    }
    if (entry !== null && !codeAt(entry)) outside++;
    funcs.push({ name, entry: entry === null ? null : `0x${entry.toString(16)}` });
  }
  if (outside) unread.push(`${outside} functions have addresses outside the parts of the file marked executable`);
  if (differ)
    unread.push(`${differ} functions have no address: their entries in the table and in their own records differ`);
  if (noRecord) unread.push(`${noRecord} functions have no name: their records lie past the end of the file`);
  if (noName) unread.push(`${noName} functions have no name: their name offsets lie outside the pclntab's name table`);
  return { funcs, version: t.version, unread: [...unread, ...names.notes()], at: t.at, confirmed };
}

/** True when a file holds a function table of Go 1.16 or later that its own module data points at: what goFunctions calls
 * `confirmed`, without reading a name. */
export function ownTable(b: Uint8Array, s: LayoutSlice): boolean {
  const { from, to } = searched(b, s);
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // most files hold no table: that is found out first, in one pass that stops at the words a table starts with, in
  // either byte order, and not at every word of a file filled with 0xff
  const starts = (o: number) => {
    const m = d.getUint32(o, true);
    if (m < 0xf0ffffff) return false;
    const known = m === 0xfffffff1 || m === 0xfffffff0 || m === 0xfffffffa;
    return (known || m === 0xf1ffffff || m === 0xf0ffffff || m === 0xfaffffff) && pclntabAt(d, o) !== null;
  };
  for (let o = from; o + 8 <= to; o += 4) if (starts(o)) return (located(b, s)?.address ?? null) !== null;
  return false;
}
