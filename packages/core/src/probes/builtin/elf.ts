// elf.info: header, interpreter, dynamic section (NEEDED, SONAME, RPATH, RUNPATH) and dynamic
// symbols, read with bounds checks from the bytes alone.

import type { Json } from "../../evidence/jcs.ts";
import { type Finding, findingKey } from "../../evidence/record.ts";
import { type AssayProbe, bytesAt, fail, NATIVE_NAME_CAP, u16, u32, u64, u64parts, utf8 } from "../util.ts";

const MACHINES: Record<number, string> = {
  2: "sparc",
  3: "x86",
  8: "mips",
  20: "ppc",
  21: "ppc64",
  22: "s390",
  40: "arm",
  42: "superh",
  43: "sparcv9",
  50: "ia64",
  62: "x86-64",
  183: "aarch64",
  247: "bpf",
  258: "loongarch",
};
/** RISC-V has one machine number for both word sizes; the file's class says which it is. */
const RISCV = 243;
const TYPES: Record<number, string> = { 0: "none", 1: "rel", 2: "exec", 3: "dyn", 4: "core" };
/** A Map: the file chooses the name looked up, and an object also has "constructor" and the like. */
const SECTION_MARKERS = new Map([
  [".go.buildinfo", "go-buildinfo"],
  [".note.go.buildid", "go"],
  [".gopclntab", "go"],
  [".dep-v0", "rust-cargo-auditable"],
  [".rustc", "rust"],
]);
/** DT_AUXILIARY, DT_FILTER, DT_AUDIT and DT_DEPAUDIT: each names a library, as DT_NEEDED does. */
const OTHER_LIBRARIES = new Set([0x7ffffffd, 0x7fffffff, 0x6ffffefc, 0x6ffffefb]);

/** SHT_STRTAB. A header can name any section as its string table; only one of this type is read as one. */
const STRTAB = 3;

/** Bytes of a binary read into memory for the native parsers. */
export const NATIVE_CAP = 512 * 1024 * 1024;
/** Longest name kept from a native binary's tables, in bytes. */
export const NAME_BYTES = 4096;
/** Section headers read: the most an ELF header counts without extended numbering. */
const SECTIONS = 65_280;
/** Section names given in the result. */
const SECTION_NAMES = 128;
const SEGMENTS = 1024;
const DYNAMIC_ENTRIES = 8192;
const DYNAMIC_SYMBOLS = 1_000_000;
const OUTSIDE = "they lie outside the string table or the file, or past what is read from one file";
const NO_END = `they have no end within ${NAME_BYTES} bytes or in the string table`;

/** What a parser may still take from one file. Its records can point many times at the same bytes,
 * so names and table entries are charged each time they are read, against the file's size plus
 * 16 MiB. */
export class NativeBudget {
  names: number;
  entries: number;
  constructor(size: number) {
    this.names = size + 16 * 1024 * 1024;
    this.entries = this.names;
  }

  /** The NUL-terminated name at `o`, of at most `max` bytes; null, and nothing is decoded, once the
   * budget is spent. `cut` is true when the part given does not end at the name's NUL: the name is
   * longer, or `end` or the file ends first. */
  name(b: Uint8Array, o: number, end = b.length, max = NAME_BYTES): { text: string; cut: boolean } | null {
    const limit = Math.min(end, b.length);
    if (!Number.isSafeInteger(o) || o < 0 || o >= limit) fail("string offset out of range", { offset: o });
    if (this.names <= 0) return null;
    const stop = Math.min(limit, o + Math.min(max, this.names));
    let e = o;
    while (e < stop && b[e] !== 0) e++;
    const cut = e === limit || b[e] !== 0;
    this.names -= e - o;
    return { text: utf8(b.subarray(o, e)), cut };
  }
}

/** The lists a native file gives: the libraries it loads, and what it exports and imports. */
export type NativeList = "links" | "exports" | "imports";

/** What a parser left out, and the lists that leaves short. `notes` says what it could not read. `cuts` is
 * apart from them: a list that it counted whole, but gives only up to a limit of its own. */
export class Unread {
  readonly notes: string[];
  readonly cuts: string[] = [];
  readonly lists = new Set<NativeList>();

  constructor(notes: readonly string[] = []) {
    this.notes = [...notes];
  }

  add(note: string, ...lists: NativeList[]): void {
    this.notes.push(note);
    for (const l of lists) this.lists.add(l);
  }

  cut(note: string, list: NativeList): void {
    this.cuts.push(note);
    this.lists.add(list);
  }

  /** The result's fields: absent when no list was cut, and when every list is whole. */
  incomplete(): { cuts?: string[]; incomplete?: NativeList[] } {
    return {
      ...(this.cuts.length ? { cuts: this.cuts } : {}),
      ...(this.lists.size ? { incomplete: [...this.lists].sort() } : {}),
    };
  }
}

export interface ElfInfo {
  bits: 32 | 64;
  endian: "little" | "big";
  type: string;
  machine: string;
  entry: string;
  interpreter: string | null;
  needed: string[];
  soname: string | null;
  rpath: string | null;
  runpath: string | null;
  exports: { count: number; first: string[] };
  /** first is a preview, of 64 names in elf.info; count is all of them. */
  imports: { count: number; first: string[] };
  sections: string[];
  markers: string[];
  /** What could not be read. */
  notes: string[];
  /** The lists given only up to a limit, with how many the file has; absent when none is. */
  cuts?: string[];
  /** The lists that hold less than the file has; absent when each is whole. */
  incomplete?: NativeList[];
}

interface Sec {
  name: string;
  type: number;
  addr: number;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

interface RawSec extends Omit<Sec, "name"> {
  nameOff: number;
}

/** firstN bounds the import preview; exports are kept up to NATIVE_NAME_CAP (or firstN, if larger)
 * so the verifier can check any export against the whole table. */
export function parseElf(b: Uint8Array, firstN = 64): ElfInfo {
  const exportCap = Math.max(firstN, NATIVE_NAME_CAP);
  if (!bytesAt(b, 0, [0x7f, 0x45, 0x4c, 0x46])) fail("not an ELF file");
  const cls = b[4];
  const data = b[5];
  if (cls !== 1 && cls !== 2) fail("ELF: bad class");
  if (data !== 1 && data !== 2) fail("ELF: bad data encoding");
  const is64 = cls === 2;
  const le = data === 1;
  const word = (o: number) => (is64 ? u64(b, o, le) : u32(b, o, le));
  const unread = new Unread();
  const budget = new NativeBudget(b.length);
  const type = u16(b, 16, le);
  const machine = u16(b, 18, le);
  const entry = is64 ? u64parts(b, 24, le) : { hi: 0, lo: u32(b, 24, le) };
  const phoff = word(is64 ? 32 : 28);
  const shoff = word(is64 ? 40 : 32);
  const phentsize = u16(b, is64 ? 54 : 42, le);
  const phnum = u16(b, is64 ? 56 : 44, le);
  const shentsize = u16(b, is64 ? 58 : 46, le);
  const shnum = u16(b, is64 ? 60 : 48, le);
  const shstrndx = u16(b, is64 ? 62 : 50, le);

  // program headers
  const loads: { vaddr: number; offset: number; filesz: number }[] = [];
  let interp: string | null = null;
  let interps = 0;
  let dyn: { offset: number; size: number } | null = null;
  let dynamics = 0;
  if (phoff > 0 && phnum > 0) {
    if (phentsize < (is64 ? 56 : 32)) fail("ELF: program header entry too small");
    if (phnum > SEGMENTS)
      unread.add(
        `library names may be missing: ${phnum} program headers, of which the first ${SEGMENTS} were read`,
        "links",
      );
    for (let i = 0; i < Math.min(phnum, SEGMENTS); i++) {
      const o = phoff + i * phentsize;
      const ptype = u32(b, o, le);
      const offset = word(o + (is64 ? 8 : 4));
      const vaddr = word(o + (is64 ? 16 : 8));
      const filesz = word(o + (is64 ? 32 : 16));
      if (ptype === 1) loads.push({ vaddr, offset, filesz });
      else if (ptype === 3 && interps++ === 0) {
        const name = filesz > 0 && offset < b.length ? budget.name(b, offset, offset + filesz) : null;
        if (!name) unread.add("the interpreter's name could not be read: the file does not hold it");
        else if (name.cut) unread.add(`the interpreter's name is cut: it has no end in its first ${NAME_BYTES} bytes`);
        interp = name?.text ?? null;
      } else if (ptype === 2) {
        dynamics++;
        dyn = { offset, size: filesz };
      }
    }
  }
  // the kernel starts the first interpreter; the loader reads the last dynamic segment
  if (interps > 1) unread.add(`${interps} interpreter segments, of which only the first was read`);
  if (dynamics > 1)
    unread.add(`library names may be missing: ${dynamics} dynamic segments, of which only the last was read`, "links");

  // section headers
  const secs: Sec[] = [];
  if (shoff > 0 && shnum > 0 && shoff < b.length) {
    if (shentsize < (is64 ? 64 : 40)) fail("ELF: section header entry too small");
    if (shnum > SECTIONS)
      unread.add(
        `symbols may be missing: ${shnum} section headers, of which the first ${SECTIONS} were read`,
        "exports",
        "imports",
      );
    const raw: RawSec[] = [];
    for (let i = 0; i < Math.min(shnum, SECTIONS); i++) {
      const o = shoff + i * shentsize;
      raw.push({
        nameOff: u32(b, o, le),
        type: u32(b, o + 4, le),
        addr: word(o + (is64 ? 16 : 12)),
        offset: word(o + (is64 ? 24 : 16)),
        size: word(o + (is64 ? 32 : 20)),
        link: u32(b, o + (is64 ? 40 : 24), le),
        entsize: word(o + (is64 ? 56 : 36)),
      });
    }
    const strSec = raw[shstrndx];
    let badNames = 0;
    for (const { nameOff, ...r } of raw) {
      const held = strSec?.type === STRTAB && nameOff < strSec.size && strSec.offset + nameOff < b.length;
      const name = held ? budget.name(b, strSec.offset + nameOff, strSec.offset + strSec.size) : null;
      if (nameOff !== 0 && (!name || name.cut)) badNames++;
      secs.push({ name: name?.text ?? "", ...r });
    }
    if (badNames) unread.add(`${badNames} section names could not be read, or are cut to ${NAME_BYTES} bytes`);
  } else unread.add("no section headers: symbols are not listed", "exports", "imports");

  const vaToOff = (va: number): number => {
    for (const l of loads) if (va >= l.vaddr && va < l.vaddr + l.filesz) return l.offset + (va - l.vaddr);
    for (const s of secs)
      if (s.addr !== 0 && s.type !== 8 && va >= s.addr && va < s.addr + s.size) return s.offset + (va - s.addr);
    return -1;
  };

  // dynamic section
  const dynSec = secs.find((s) => s.type === 6);
  if (!dyn && dynSec) dyn = { offset: dynSec.offset, size: dynSec.size };
  const needed: string[] = [];
  let soname: string | null = null;
  let rpath: string | null = null;
  let runpath: string | null = null;
  // the whole dynamic section was read; the addresses it gives (DT_SYMTAB, DT_STRTAB)
  let dynWhole = true;
  let symtabVa: number | null = null;
  let strtabVa: number | null = null;
  if (dyn) {
    const esz = is64 ? 16 : 8;
    const tags: { tag: number; val: number }[] = [];
    let strsz = 0;
    let others = 0;
    const count = Math.floor(dyn.size / esz);
    let i = 0;
    for (; i < Math.min(count, DYNAMIC_ENTRIES); i++) {
      const o = dyn.offset + i * esz;
      const t = is64 ? u64parts(b, o, le) : { hi: 0, lo: u32(b, o, le) };
      const v = is64 ? u64parts(b, o + 8, le) : { hi: 0, lo: u32(b, o + 4, le) };
      if (t.hi === 0 && t.lo === 0) break;
      const val = v.hi > 0x1fffff ? -1 : v.hi * 0x100000000 + v.lo;
      if (t.hi !== 0) continue; // no such tag: the ones that name something have 32 bits
      if (t.lo === 5) strtabVa = val;
      else if (t.lo === 10) strsz = val;
      else if (t.lo === 6) symtabVa = val;
      else if (OTHER_LIBRARIES.has(t.lo)) others++;
      tags.push({ tag: t.lo, val });
    }
    if (i === DYNAMIC_ENTRIES && i < count)
      unread.add(
        `library names may be missing: ${count} dynamic section entries, of which the first ${DYNAMIC_ENTRIES} were read`,
        "links",
      );
    else if (i === count)
      unread.add(
        count
          ? `library names may be missing: the dynamic section has no end mark after its ${count} entries`
          : "library names unavailable: the dynamic section has no bytes in this file",
        "links",
      );
    dynWhole = i < Math.min(count, DYNAMIC_ENTRIES);
    let strOff = strtabVa === null ? -1 : vaToOff(strtabVa);
    const linked = dynSec && secs[dynSec.link];
    if (strOff < 0 && linked?.type === STRTAB) strOff = linked.offset;
    if (strOff < 0) unread.add("dynamic string table not mapped: library names unavailable", "links");
    const strEnd = strsz > 0 ? Math.min(strOff + strsz, b.length) : b.length;
    const libraries = { cut: 0, lost: 0 };
    const own = { cut: 0, lost: 0 };
    const str = (v: number, bad: typeof own): string | null => {
      if (strOff < 0) return null;
      const s = v >= 0 && strOff + v < strEnd ? budget.name(b, strOff + v, strEnd) : null;
      if (!s) bad.lost++;
      else if (s.cut) bad.cut++;
      return s?.text ?? null;
    };
    for (const t of tags) {
      if (t.tag === 1) {
        const s = str(t.val, libraries);
        if (s !== null) needed.push(s);
      } else if (t.tag === 14) soname = str(t.val, own);
      else if (t.tag === 15) rpath = str(t.val, own);
      else if (t.tag === 29) runpath = str(t.val, own);
    }
    if (libraries.lost)
      unread.add(`${libraries.lost} library names could not be read and are not listed: ${OUTSIDE}`, "links");
    if (libraries.cut) unread.add(`${libraries.cut} library names are cut: ${NO_END}`, "links");
    if (own.lost) unread.add(`${own.lost} of the SONAME, RPATH and RUNPATH entries could not be read: ${OUTSIDE}`);
    if (own.cut) unread.add(`${own.cut} of the SONAME, RPATH and RUNPATH entries are cut: ${NO_END}`);
    if (others)
      unread.add(
        `${others} libraries named by DT_AUXILIARY, DT_FILTER, DT_AUDIT or DT_DEPAUDIT are not listed`,
        "links",
      );
  }

  // dynamic symbols
  const exports: string[] = [];
  const imports: string[] = [];
  let nExp = 0;
  let nImp = 0;
  // even an empty table has one entry, so a header of no bytes describes none
  const dynsyms = secs.filter((s) => s.type === 11 && s.size > 0);
  const dynsym = dynsyms[0];
  const linked = dynsym && secs[dynsym.link];
  const strs = linked?.type === STRTAB ? linked : undefined;
  if (dynsyms.length > 1)
    unread.add(`${dynsyms.length} dynamic symbol tables, of which only the first was read`, "exports", "imports");
  // objcopy --only-keep-debug keeps the section's header, as a section without bytes
  if (!dynsym && secs.some((s) => s.type === 8 && s.name === ".dynsym"))
    unread.add(
      ".dynsym has no bytes in this file: dynamic symbols (exports and imports) are unavailable",
      "exports",
      "imports",
    );
  else if (!dynsym && secs.length && (symtabVa !== null || !dynWhole))
    unread.add(
      "no section header describes the dynamic symbol table: dynamic symbols (exports and imports) are unavailable",
      "exports",
      "imports",
    );
  if (dynsym && !strs)
    unread.add(
      "the dynamic symbol table names no string table: dynamic symbols (exports and imports) are unavailable",
      "exports",
      "imports",
    );
  /** Whether the `size` bytes at an address, as the segments map it, are others than those read at `from`. */
  const differs = (va: number | null, from: number, size: number): boolean => {
    if (va === null) return false;
    let done = 0;
    // segments are listed by ascending address, so one pass meets the parts of a table that lies in two
    for (const l of loads) {
      const at = va + done;
      if (done >= size || at < l.vaddr || at >= l.vaddr + l.filesz) continue;
      const o = l.offset + (at - l.vaddr);
      const n = Math.min(size - done, l.vaddr + l.filesz - at);
      if (Buffer.compare(b.subarray(o, o + n), b.subarray(from + done, from + done + n)) !== 0) return true;
      done += n;
    }
    return done ? done < size : vaToOff(va) !== from;
  };
  if (dynsym && strs) {
    const esz = is64 ? 24 : 16;
    const listed = Math.floor(dynsym.size / esz);
    const count = Math.min(listed, DYNAMIC_SYMBOLS);
    const strEnd = Math.min(strs.size, b.length - strs.offset);
    // the loader goes by the dynamic section, not by section headers. Two copies of a table are no
    // difference: llvm-strip can leave a second one
    if (differs(symtabVa, dynsym.offset, count * esz) || differs(strtabVa, strs.offset, strEnd))
      unread.add(
        "the dynamic section places the dynamic symbols or their names elsewhere than the section headers, which were read",
        "exports",
        "imports",
      );
    if (listed > count)
      unread.add(`${listed} dynamic symbols, of which the first ${count} were read`, "exports", "imports");
    let cutNames = 0;
    let noName = 0;
    for (let i = 1; i < count; i++) {
      const o = dynsym.offset + i * esz;
      const nameOff = u32(b, o, le);
      const info = b[o + (is64 ? 4 : 12)];
      const shndx = u16(b, o + (is64 ? 6 : 14), le);
      if (info === undefined) fail("ELF: symbol past end");
      const bind = info >> 4;
      if (nameOff === 0) continue; // a symbol without a name cannot be looked up
      // the loader finds only global, weak and unique symbols; any undefined one is an import
      if (shndx !== 0 && bind !== 1 && bind !== 2 && bind !== 10) continue;
      if (nameOff >= strEnd) {
        noName++;
        continue;
      }
      const kept = shndx === 0 ? imports : exports;
      if (shndx === 0) nImp++;
      else nExp++;
      if (kept.length >= (shndx === 0 ? firstN : exportCap)) continue;
      const name = budget.name(b, strs.offset + nameOff, strs.offset + strs.size);
      if (!name || name.cut) cutNames++;
      if (name) kept.push(name.text);
    }
    if (noName)
      unread.add(
        `${noName} dynamic symbols have a name outside the string table and are not listed`,
        "exports",
        "imports",
      );
    if (cutNames)
      unread.add(
        `the names of ${cutNames} dynamic symbols are cut to ${NAME_BYTES} bytes or missing`,
        "exports",
        "imports",
      );
    if (nExp > exportCap)
      unread.cut(`${nExp} exported symbols, of which only the first ${exportCap} are listed`, "exports");
    if (nImp > firstN) unread.cut(`${nImp} imported symbols, of which only the first ${firstN} are listed`, "imports");
  }
  const markers = [...new Set(secs.flatMap((s) => SECTION_MARKERS.get(s.name) ?? []))].sort();
  const typeName = type === 3 && interp ? "pie" : (TYPES[type] ?? `0x${type.toString(16)}`);
  return {
    bits: is64 ? 64 : 32,
    endian: le ? "little" : "big",
    type: typeName,
    machine: machine === RISCV ? `riscv${is64 ? 64 : 32}` : (MACHINES[machine] ?? `0x${machine.toString(16)}`),
    entry: `0x${(entry.hi * 0x100000000 + entry.lo).toString(16)}`,
    interpreter: interp,
    needed,
    soname,
    rpath,
    runpath,
    exports: { count: nExp, first: exports },
    imports: { count: nImp, first: imports },
    sections: secs.slice(0, SECTION_NAMES).map((s) => s.name),
    markers,
    notes: unread.notes,
    ...unread.incomplete(),
  };
}

/** The limitation of a file larger than a probe reads. */
export function pastCap(size: number, cap = NATIVE_CAP): string[] {
  return size > cap ? [`only the first ${cap} of the file's ${size} bytes were read`] : [];
}

export function libFindings(libs: string[]): Finding[] {
  return [...new Set(libs)]
    .sort()
    .map((lib) => ({ key: findingKey("native.lib", { lib }), class: "native.lib", label: lib }));
}

export const elfInfo: AssayProbe = {
  id: "elf.info",
  // 4: more imports than are listed is a limitation; a second copy of a table is none; riscv64 or riscv32, not riscv
  version: "4",
  predicate: "elf.info",
  summary: "ELF class, machine, type, interpreter, NEEDED libraries, RPATH/RUNPATH, dynamic symbols",
  appliesTo: (i) => i.format === "elf",
  platforms: ["linux", "darwin", "win32"],
  cost: "cheap",
  confidence: "observed",
  sweep: ["each"],
  async run(ctx) {
    const b = await ctx.read(undefined, NATIVE_CAP);
    const info = parseElf(b);
    return {
      result: info as unknown as Json,
      findings: libFindings(info.needed),
      limitations: [
        "libraries loaded with dlopen at run time are not in the dynamic section",
        ...info.notes,
        ...(info.cuts ?? []),
        ...(info.sections.length === SECTION_NAMES ? [`at most ${SECTION_NAMES} section names are listed`] : []),
        ...pastCap(ctx.subject.size),
      ],
    };
  },
};
