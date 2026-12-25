// The symbols of a native binary, and its procedures (function starts and sizes), from the file's
// own tables:
// - ELF: .symtab and .dynsym (with GNU symbol versions), and .eh_frame FDEs, which give function
//   ranges even in a stripped binary; an object file (.o, .ko) only by its symbols, each at an
//   offset in its own section;
// - PE: the export directory, the import directory (each function's import-table slot) and, on
//   x64, .pdata, whose RUNTIME_FUNCTION entries give every non-leaf function's exact range; an
//   entry whose unwind data is chained to another's is a part of that other function. More tables
//   give starts without sizes (starts.ts);
// - Mach-O: the LC_SYMTAB nlist entries (debugger stabs only counted), the library of each
//   undefined symbol (two-level namespace), and LC_FUNCTION_STARTS;
// - WebAssembly: imports, exports, the "name" section and the code section's function bodies.
// Checked against llvm-nm, llvm-readobj and llvm-dwarfdump (bench/oracle/symbols.json), and for
// object files against GNU readelf (bench/oracle/functions.json).
import { type NativeList, Unread } from "@re4exa/core/probes/builtin/elf";
import { ehFrame, onlyEndMarker } from "./eh-frame.ts";
import {
  fatSlices,
  type LayoutSlice,
  layout,
  notMacho,
  pastEnd,
  type Region,
  rangeFinder,
  rvaToOffset,
  sectionFinder,
} from "./layout.ts";
import { capNotes, Names, quote } from "./limits.ts";
import { onlyExported } from "./macho-exports.ts";
import { nlist } from "./nlist.ts";
import { littleCovered, peStarts } from "./starts.ts";
import { elfTables, goTableOfElf, goTableUnnamed, withoutStarts } from "./unread.ts";
import { uleb, wasmImport } from "./wasm-import.ts";

export interface Sym {
  name: string;
  /** Hex address (wasm: the function body's file offset); null when undefined, common (not placed yet) or
   * indirect (isIndirect). */
  addr: string | null;
  /** Bytes, where the format records a size. */
  size: number | null;
  kind: "function" | "object" | "tls" | "section" | "file" | "other";
  bind: "local" | "global" | "weak";
  defined: boolean;
  section: string | null;
  /** Where it was read: symtab, dynsym, nlist, export, import, wasm-name. */
  source: string;
  /** ELF: the symbol version (GLIBC_2.2.5); hidden marks a version that is not the default one this
   * file defines (name@VER): another file's, for a defined symbol, or one marked so. */
  version: string | null;
  versionHidden: boolean;
  /** PE import: its DLL. Mach-O undefined: the dylib that provides it. */
  library: string | null;
}

/** True for a Mach-O symbol that is another name for a symbol (N_INDR): the file defines it and gives it no address. */
export const isIndirect = (x: Pick<Sym, "addr" | "defined" | "section" | "source">) =>
  x.source === "nlist" && x.defined && x.addr === null && x.section !== "*COM*";

export interface Procedure {
  addr: string;
  /** Bytes; from the symbol or the unwind entry, or, where a table that lists starts was read whole, the
   * distance to the next start or global symbol without a type. Null when it is not known. */
  size: number | null;
  name: string | null;
  /** Every table that names this start: symtab, dynsym, eh_frame, pdata, export, entry, tls, guard-cf, safeseh, nlist,
   * function-starts, wasm-code. */
  sources: string[];
  section: string | null;
  /** PE: the ranges of its code that lie apart from it, in address order; absent when none do. */
  parts?: { addr: string; size: number }[];
}

export interface SymbolSlice {
  arch: string;
  symbols: Sym[];
  procedures: Procedure[];
  /** What the file declares and this reader did not read, or could not read whole. The one rule for
   * coverage: anything here makes a result over the slice partial. */
  unread: string[];
  /** PE: the part of `unread` that concerns imports and exports, and the lists it is about (links: imports too). */
  linkage?: string[];
  incomplete?: NativeList[];
  /** Facts about the file or the values (stripped, what an address means). Coverage stays complete. */
  notes: string[];
  /** Only for an ELF object file, whose addresses are offsets in a section, so that one address in
   * two sections is two places: the section of each of `symbols` and `procedures`, in their order
   * (null for one in no section: undefined, absolute, common). */
  places?: { symbols: (Region | null)[]; procedures: (Region | null)[] };
  /** Only for an ELF file for ARM, AArch64 or RISC-V: the names of its mapping symbols, which are of kind "other"
   * and mark where code or data starts. They name nothing. */
  mapping?: RegExp;
}

const hex = (v: bigint | number) => `0x${v.toString(16)}`;
const ascending = (a: bigint, b: bigint) => (a < b ? -1 : a > b ? 1 : 0);

export class R {
  readonly b: Uint8Array;
  readonly dv: DataView;
  readonly le: boolean;
  readonly names: Names;
  constructor(b: Uint8Array, le: boolean) {
    this.b = b;
    this.names = new Names(b);
    this.le = le;
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  ok(o: number, n: number) {
    return o >= 0 && n >= 0 && o + n <= this.b.length;
  }
  u8(o: number) {
    return this.dv.getUint8(o);
  }
  u16(o: number) {
    return this.dv.getUint16(o, this.le);
  }
  i32(o: number) {
    return this.dv.getInt32(o, this.le);
  }
  u32(o: number) {
    return this.dv.getUint32(o, this.le);
  }
  u64(o: number) {
    return this.dv.getBigUint64(o, this.le);
  }
  cstr(o: number, end = this.b.length): string {
    return this.names.at(o, end);
  }
}

/** A start that one table gives. */
interface Entry {
  addr: bigint;
  size: number | null;
  name: string | null;
  source: string;
  section?: string | null;
  parts?: Procedure["parts"];
}

/** Procedures from several tables, one per start address, sizes from the most direct source. With
 * `everyStart`, when a table that lists starts was read whole, one without a size runs to the next, or
 * to the next of `labels`: the addresses in code, in order, that a symbol names without saying what it is. */
function mergeProcedures(
  entries: Entry[],
  sectionOf: (a: bigint) => { name: string; end: bigint } | null,
  everyStart: boolean,
  labels: readonly bigint[] = [],
): Procedure[] {
  const by = new Map<bigint, Procedure & { _a: bigint }>();
  for (const e of entries) {
    const p = by.get(e.addr);
    if (!p) {
      by.set(e.addr, {
        _a: e.addr,
        addr: hex(e.addr),
        size: e.size,
        name: e.name,
        sources: [e.source],
        section: e.section ?? sectionOf(e.addr)?.name ?? null,
        ...(e.parts ? { parts: e.parts } : {}),
      });
      continue;
    }
    if (e.parts && !p.parts) p.parts = e.parts;
    if (!p.sources.includes(e.source)) p.sources.push(e.source);
    if (p.name === null && e.name) p.name = e.name;
    if ((p.size === null || p.size === 0) && e.size) p.size = e.size;
  }
  const sorted = [...by.values()].sort((a, b) => ascending(a._a, b._a));
  // a start with no recorded size runs to the next start or label, or to the end of its section
  let k = 0;
  for (let i = 0; i < sorted.length; i++) {
    const p = sorted[i]!;
    while (k < labels.length && labels[k]! <= p._a) k++;
    if (p.size !== null && p.size > 0) continue;
    if (!everyStart) {
      p.size = null;
      continue;
    }
    const sec = sectionOf(p._a);
    let next = sorted[i + 1]?._a;
    if (sec && k < labels.length && (next === undefined || labels[k]! < next)) next = labels[k]!;
    const end = sec ? (next !== undefined && next < sec.end ? next : sec.end) : next;
    if (end !== undefined && end > p._a) p.size = Number(end - p._a);
  }
  return sorted.map(({ _a, ...p }) => p);
}

// ------------------------------------------------------------------------------------------- ELF

const ELF_KIND: Record<number, Sym["kind"]> = {
  1: "object",
  2: "function",
  3: "section",
  4: "file",
  6: "tls",
  10: "function",
};

/** e_machine of ARM. Bit 0 of a function symbol's value there is no part of the address: it says that the function
 * is Thumb code (ELF for the Arm Architecture). */
const EM_ARM = 40;

/** The names of the mapping symbols, by e_machine (ELF for the Arm Architecture and for the Arm 64-bit Architecture,
 * RISC-V ELF psABI). Whatever follows a dot only makes a name unique; RISC-V's $x may give the instruction set. */
const MAPPING: Record<number, RegExp> = {
  [EM_ARM]: /^\$[adt](\.|$)/,
  183: /^\$[dx](\.|$)/,
  243: /^\$(d|x(rv[^.]*)?)(\.|$)/,
};

export interface ElfSec {
  name: string;
  type: number;
  addr: bigint;
  offset: number;
  size: number;
  link: number;
  entsize: number;
}

/** The section headers; the names are the layout's, whose sections have the same indices. */
function elfSections(r: R, is64: boolean, s: LayoutSlice): ElfSec[] {
  const word = (o: number) => (is64 ? r.u64(o) : BigInt(r.u32(o)));
  const shoff = Number(word(is64 ? 40 : 32));
  const shentsize = r.u16(is64 ? 58 : 46);
  return s.sections.map(({ name }, i) => {
    const o = shoff + i * shentsize;
    return {
      name,
      type: r.u32(o + 4),
      addr: word(o + (is64 ? 16 : 12)),
      offset: Number(word(o + (is64 ? 24 : 16))),
      size: Number(word(o + (is64 ? 32 : 20))),
      link: r.u32(o + (is64 ? 40 : 24)),
      entsize: Number(word(o + (is64 ? 56 : 36))),
    };
  });
}

/** Most records read from the version tables, whose links can point at each other. */
const VERSION_CAP = 100_000;

/** GNU symbol versions for .dynsym: the name of a symbol index's version, whether it is marked
 * hidden and whether this file defines it; null when it has none, or undefined when it names a
 * version that could not be read. */
function elfVersions(
  r: R,
  secs: ElfSec[],
): (i: number) => { name: string; hidden: boolean; own: boolean } | null | undefined {
  const versym = secs.find((s) => s.type === 0x6fffffff);
  if (!versym) return () => null;
  const names = new Map<number, { name: string; own: boolean }>();
  let room = VERSION_CAP;
  for (const s of secs) {
    const strtab = secs[s.link];
    if (!strtab) continue;
    const str = (o: number) => r.cstr(strtab.offset + o, strtab.offset + strtab.size);
    if (s.type === 0x6ffffffe) {
      // verneed: what this file needs from each library
      for (let o = s.offset; r.ok(o, 16) && room-- > 0; ) {
        const cnt = r.u16(o + 2);
        let a = o + r.u32(o + 8);
        for (let k = 0; k < cnt && r.ok(a, 16) && room-- > 0; k++) {
          names.set(r.u16(a + 6) & 0x7fff, { name: str(r.u32(a + 8)), own: false });
          const next = r.u32(a + 12);
          if (!next) break;
          a += next;
        }
        const next = r.u32(o + 12);
        if (!next) break;
        o += next;
      }
    } else if (s.type === 0x6ffffffd) {
      // verdef: the versions this file defines
      for (let o = s.offset; r.ok(o, 20) && room-- > 0; ) {
        const flags = r.u16(o + 2);
        const ndx = r.u16(o + 4);
        const aux = o + r.u32(o + 12);
        if (r.ok(aux, 8) && (flags & 1) === 0) names.set(ndx & 0x7fff, { name: str(r.u32(aux)), own: true });
        const next = r.u32(o + 16);
        if (!next) break;
        o += next;
      }
    }
  }
  return (i) => {
    const o = versym.offset + i * 2;
    if (!r.ok(o, 2)) return undefined;
    const v = r.u16(o);
    const idx = v & 0x7fff; // 0 and 1 are the reserved local and global versions: no name
    if (idx < 2) return null;
    const found = names.get(idx);
    return found && { ...found, hidden: (v & 0x8000) !== 0 };
  };
}

/** e_type of an object file, which the linker has not placed: every section starts at address 0. */
const ET_REL = 1;
/** A symbol's section number when the real one does not fit its 16 bits: SHT_SYMTAB_SHNDX has it. */
const SHN_XINDEX = 0xffff;

function elfSymbols(b: Uint8Array, s: LayoutSlice): SymbolSlice {
  const is64 = b[4] === 2;
  const r = new R(b, b[5] !== 2);
  const unread = [...s.notes];
  const notes: string[] = [];
  const secs = elfSections(r, is64, s);
  const places: SymbolSlice["places"] = r.u16(16) === ET_REL ? { symbols: [], procedures: [] } : undefined;
  const machine = r.u16(18);
  const mapping = MAPPING[machine];
  /** The table of section numbers that belongs to a symbol table. */
  const wide = new Map(secs.filter((x) => x.type === 18).map((x) => [secs[x.link], x]));
  /** An object file's functions, by section (null: absolute). */
  const inPlace = new Map<Region | null, Entry[]>();
  /** The addresses, by section, of the global symbols in code that have no type. Assembler code may leave a function's
   * type out, so the function before one ends there; a local one is a label inside a function. */
  const labels = new Map<Region, bigint[]>();
  let noSection = 0;
  let outside = 0;
  // a function without a size is taken to run to the next one or to a label where a whole .symtab or a
  // whole unwind table was read; dynamic symbols alone do not name the functions between them
  let everyStart = false;
  const versionOf = elfVersions(r, secs);
  // tables that do not overlap hold no more entries than the file has room for
  let room = Math.floor(b.length / (is64 ? 24 : 16));
  const symbols: Sym[] = [];
  for (const tab of secs.filter((x) => x.type === 2 || x.type === 11)) {
    const strtab = secs[tab.link];
    const ent = is64 ? 24 : 16;
    const table = quote(tab.name) || "a symbol table";
    if (!strtab || tab.entsize < ent) {
      unread.push(`${table} has no string table or a short entry size`);
      continue;
    }
    const count = Math.floor(tab.size / tab.entsize);
    let noName = 0;
    let noVersion = 0;
    let i = 1;
    for (; i < count; i++) {
      const o = tab.offset + i * tab.entsize;
      if (!r.ok(o, ent)) {
        unread.push(`${table} is cut after ${i} of ${count} entries`);
        break;
      }
      if (room-- <= 0) break;
      const nameOff = r.u32(o);
      const info = is64 ? r.u8(o + 4) : r.u8(o + 12);
      const shndx = is64 ? r.u16(o + 6) : r.u16(o + 14);
      const type = info & 0xf;
      const raw = is64 ? r.u64(o + 8) : BigInt(r.u32(o + 4));
      const value = machine === EM_ARM && ELF_KIND[type] === "function" ? raw & ~1n : raw;
      const size = is64 ? Number(r.u64(o + 16)) : r.u32(o + 8);
      const bind = info >> 4;
      const defined = shndx !== 0;
      let place: Region | null = null;
      if (places && defined && shndx !== 0xfff1 && shndx !== 0xfff2) {
        const x = shndx === SHN_XINDEX ? wide.get(tab) : undefined;
        const at = x && i * 4 + 4 <= x.size && r.ok(x.offset + i * 4, 4) ? r.u32(x.offset + i * 4) : 0;
        place = s.sections[at || (shndx < 0xff00 ? shndx : -1)] ?? null;
        if (!place) noSection++;
      }
      const v = tab.type === 11 ? versionOf(i) : null;
      if (v === undefined) noVersion++;
      if (nameOff !== 0 && (nameOff >= strtab.size || !r.ok(strtab.offset + nameOff, 1))) noName++;
      const sym: Sym = {
        name: nameOff < strtab.size ? r.cstr(strtab.offset + nameOff, strtab.offset + strtab.size) : "",
        addr: defined && shndx !== 0xfff2 ? hex(value) : null, // a common symbol's value is its alignment
        size: defined ? size : null,
        kind: ELF_KIND[type] ?? "other",
        bind: bind === 0 ? "local" : bind === 2 ? "weak" : "global",
        defined,
        section:
          shndx === 0xfff1
            ? "*ABS*"
            : shndx === 0xfff2
              ? "*COM*"
              : place
                ? place.name
                : shndx > 0 && shndx < 0xff00
                  ? (secs[shndx]?.name ?? null)
                  : null,
        source: tab.type === 2 ? "symtab" : "dynsym",
        version: v?.name ?? null,
        // a defined symbol with another file's version is its copy here (a copy relocation)
        versionHidden: v ? v.hidden || (defined && !v.own) : false,
        library: null,
      };
      symbols.push(sym);
      const code = places ? place : shndx < 0xff00 ? s.sections[shndx] : undefined;
      if (defined && type === 0 && bind !== 0 && sym.name !== "" && code && (code.flags & 4) !== 0) {
        const at = labels.get(code);
        if (at) at.push(value);
        else labels.set(code, [value]);
      }
      if (!places) continue;
      places.symbols.push(place);
      if (sym.kind !== "function" || !(place || shndx === 0xfff1)) continue;
      if (place && Number(value) + size > place.size) outside++;
      const entry = { addr: value, size, name: sym.name, source: sym.source, section: sym.section };
      const entries = inPlace.get(place);
      if (entries) entries.push(entry);
      else inPlace.set(place, [entry]);
    }
    if (tab.type === 2 && count > 1 && i === count) everyStart = true;
    if (noVersion) unread.push(`${noVersion} symbol versions of ${table} could not be read`);
    if (noName) unread.push(`${noName} names of ${table} lie outside its string table or the file`);
  }
  if (room < 0) unread.push("the symbol tables overlap; the entries past the file's own size were not read");
  // a debug-only file keeps the headers of these tables without their bytes (SHT_NOBITS)
  for (const x of secs)
    if (x.type === 8 && x.size > 0 && [".symtab", ".dynsym", ".eh_frame"].includes(x.name))
      unread.push(`${x.name} has no bytes in this file`);
  const stripped = !s.notes.length && !secs.some((x) => x.type === 2 || x.name === ".symtab");
  if (stripped)
    notes.push(
      places
        ? "no .symtab (stripped): nothing else in an object file names its functions"
        : "no .symtab (stripped): only dynamic symbols and unwind ranges",
    );
  if (stripped) unread.push(...elfTables(s, machine === EM_ARM));
  const eh = secs.find((x) => x.name === ".eh_frame" && x.type !== 8);
  if (places) {
    notes.push("this is an object file: an address is an offset in the symbol's section");
    if (secs.some((x) => x.name === ".eh_frame" && x.type !== 8 && x.size > 0 && !onlyEndMarker(r, x)))
      unread.push(
        "this is an object file: its unwind table (.eh_frame) needs the linker's relocations and was not read",
      );
    if (noSection)
      unread.push(
        `${noSection} symbols are in a section whose number could not be found; the functions among them are not listed as procedures`,
      );
    if (outside) unread.push(`${outside} functions have a range that runs past the end of their section`);
    const cut = pastEnd(s.sections, b.length);
    if (cut) unread.push(`${cut} sections run past the end of the file; what they hold could not be read`);
    // a start is one procedure in each section that has it; the sections in their order
    const procedures: Procedure[] = [];
    for (const [place, entries] of [...inPlace].sort(([x], [y]) => (x?.index ?? 0) - (y?.index ?? 0)))
      for (const p of mergeProcedures(
        entries,
        () => place && { name: place.name, end: BigInt(place.size) },
        everyStart,
        ((place && labels.get(place)) ?? []).sort(ascending),
      )) {
        procedures.push(p);
        places.procedures.push(place);
      }
    return {
      arch: s.arch,
      symbols,
      procedures,
      unread: capNotes([...unread, ...r.names.notes()]),
      notes,
      places,
      mapping,
    };
  }
  const sectionOf = sectionFinder(s);
  // a function is in the section at its address: in a Go program that uses C its symbol may name .tbss
  const inSection = (x: Sym) => (x.section === "*ABS*" ? null : sectionOf(BigInt(x.addr!))?.name) ?? x.section;
  // a function at 0 has no place in the file, unless a loaded section holds that address, as in firmware
  const atZero = sectionOf(0n) !== null;
  const procs: Entry[] = symbols
    .filter((x) => x.kind === "function" && x.defined && x.addr !== null && (atZero || x.addr !== "0x0"))
    .map((x) => ({ addr: BigInt(x.addr!), size: x.size, name: x.name, source: x.source, section: inSection(x) }));
  if (stripped) unread.push(...goTableOfElf(b, s));
  if (eh) {
    const { fdes, bad, lost, stopped } = ehFrame(r, eh, is64);
    for (const f of fdes) procs.push({ addr: f.start, size: f.size, name: null, source: "eh_frame" });
    if (fdes.length && !bad && !lost && stopped === null) everyStart = true;
    if (bad) unread.push(`${bad} entries of .eh_frame give a range outside the address space and were not read`);
    if (lost)
      unread.push(
        `${lost} entries of .eh_frame are cut short, or name no CIE that could be read (it says how their addresses are written), and were not read`,
      );
    if (stopped !== null) unread.push(`.eh_frame could not be read to its end: ${stopped}`);
  }
  const inOwn = [...labels].flatMap(([x, at]) => at.filter((a) => sectionOf(a)?.name === x.name));
  const procedures = mergeProcedures(procs, sectionOf, everyStart, inOwn.sort(ascending));
  const unsized = procedures.filter((p) => p.size === null).length;
  if (unsized && !everyStart)
    notes.push(
      `the file records no size for ${unsized} functions, and nothing read whole in it lists every function start, so their sizes are not known`,
    );
  notes.push(...littleCovered(s, procedures));
  return {
    arch: s.arch,
    symbols,
    procedures,
    unread: capNotes([...unread, ...r.names.notes()]),
    notes,
    mapping,
  };
}

// -------------------------------------------------------------------------------------------- PE

/** Most entries read from a PE's export table, from all its import tables together, and from the tables of its load
 * configuration together. */
const TABLE_CAP = 1_000_000;
/** Most DLLs read from each import directory. */
const DLL_CAP = 4096;
/** Most levels, from a part to the part it continues, that are followed to a function. */
const CHAIN_CAP = 32;
/** Most parts given for one function. */
const PART_CAP = 1000;

function peSymbols(b: Uint8Array, s: LayoutSlice): SymbolSlice {
  const r = new R(b, true);
  const read = new Unread(s.notes);
  const unread = read.notes;
  const pe = r.u32(0x3c);
  const opt = pe + 24;
  const plus = r.u16(opt) === 0x20b;
  const machine = r.u16(pe + 4);
  const base = BigInt(s.imageBase ?? "0x0");
  const arm = machine === 0x1c0 || machine === 0x1c2 || machine === 0x1c4;
  /** The address of a function at an RVA: for 32-bit ARM its bit 0 only says that the code is Thumb code. */
  const codeAt = (rva: number) => base + BigInt(arm ? rva - (rva % 2) : rva);
  const dirs = opt + (plus ? 112 : 96);
  const ndirs = r.u32(opt + (plus ? 108 : 92));
  const dir = (i: number) =>
    i < ndirs && r.ok(dirs + i * 8, 8)
      ? { rva: r.u32(dirs + i * 8), size: r.u32(dirs + i * 8 + 4) }
      : { rva: 0, size: 0 };
  const secs = s.sections.map((x) => ({
    name: x.name,
    code: x.kind === "code",
    rva: Number(BigInt(x.addr!) - base),
    rawSize: x.fileSize,
    size: Math.max(x.size, x.fileSize),
  }));
  const off = rvaToOffset(s);
  const sectionAt = rangeFinder(secs.map((x) => ({ ...x, start: x.rva, end: x.rva + x.size })));
  const symbols: Sym[] = [];
  const procs: Entry[] = [];
  const nowhere = "to no section's bytes in the file";
  /** A name of a list, at an RVA; "" when the RVA maps to no bytes in the file (counted, then reported). */
  const lost: NativeList[] = [];
  const nameAt = (list: NativeList, rva: number, skip = 0): string => {
    const o = off(rva);
    if (o !== null && r.ok(o + skip, 1)) return r.cstr(o + skip);
    lost.push(list);
    return "";
  };
  /** The file offset of a declared directory whose first `need` bytes are in the file, else null. */
  const start = (d: ReturnType<typeof dir>, what: string, need: number, ...list: NativeList[]): number | null => {
    if (!d.rva && !d.size) return null; // not declared
    const o = d.rva ? off(d.rva) : null;
    if (o !== null && r.ok(o, need)) return o;
    read.add(`the ${what} (${d.size} bytes at RVA ${hex(d.rva)}) maps ${nowhere} and could not be read`, ...list);
    return null;
  };
  // exports
  const ex = dir(0);
  const eo = start(ex, "export directory", 40, "exports");
  if (eo !== null) {
    const ordBase = r.u32(eo + 16);
    const nfun = r.u32(eo + 20);
    const nnames = r.u32(eo + 24);
    const funs = off(r.u32(eo + 28));
    const names = off(r.u32(eo + 32));
    const ords = off(r.u32(eo + 36));
    const named = new Map<number, string>();
    let i = 0;
    if (names !== null && ords !== null)
      for (; i < Math.min(nnames, TABLE_CAP); i++) {
        if (!r.ok(names + i * 4, 4) || !r.ok(ords + i * 2, 2)) break;
        const name = nameAt("exports", r.u32(names + i * 4));
        if (name) named.set(r.u16(ords + i * 2), name);
      }
    if (i < nnames) read.add(`${nnames - i} of ${nnames} export names could not be read`, "exports");
    i = 0;
    if (funs !== null)
      for (; i < Math.min(nfun, TABLE_CAP); i++) {
        if (!r.ok(funs + i * 4, 4)) break;
        const rva = r.u32(funs + i * 4);
        if (rva === 0) continue;
        const forwarded = rva >= ex.rva && rva < ex.rva + ex.size;
        const sec = sectionAt(rva);
        const isCode = sec?.code === true;
        symbols.push({
          name: named.get(i) ?? `#${ordBase + i}`,
          addr: forwarded ? null : hex(isCode ? codeAt(rva) : base + BigInt(rva)),
          size: null,
          kind: forwarded ? "other" : isCode ? "function" : "object",
          bind: "global",
          defined: !forwarded,
          section: forwarded ? null : (sec?.name ?? null),
          source: "export",
          version: null,
          versionHidden: false,
          library: forwarded ? nameAt("exports", rva) || null : null,
        });
        if (!forwarded && isCode)
          procs.push({ addr: codeAt(rva), size: null, name: named.get(i) ?? null, source: "export" });
      }
    if (i < nfun) read.add(`${nfun - i} of ${nfun} exports could not be read`, "exports");
  }
  // imports: the functions each DLL's name table lists. The cap is on entries over every table, so
  // descriptors that share one table cannot multiply the work.
  const ptrSize = plus ? 8 : 4;
  let room = TABLE_CAP;
  const functions = (rva: number, library: string, source: string, rvaOf: (x: number) => number): boolean => {
    const at = off(rva);
    if (at === null) return false;
    for (let i = 0; ; i++) {
      const p = at + i * ptrSize;
      if (!r.ok(p, ptrSize)) return false;
      const e = plus ? r.u64(p) : BigInt(r.u32(p));
      if (e === 0n) return true;
      if (room-- <= 0) return false;
      const byOrdinal = plus ? (e & (1n << 63n)) !== 0n : (e & 0x80000000n) !== 0n;
      symbols.push({
        name: byOrdinal ? `#${Number(e & 0xffffn)}` : nameAt("imports", rvaOf(Number(e & 0x7fffffffn)), 2),
        addr: null,
        size: null,
        kind: "function",
        bind: "global",
        defined: false,
        section: null,
        source,
        version: null,
        versionHidden: false,
        library,
      });
    }
  };
  /** Walk a descriptor table to its zero descriptor; `one` reads the descriptor at an offset: null
   * for the zero descriptor, false when its functions could not all be read. */
  const descriptors = (from: number | null, step: number, what: string, one: (o: number) => boolean | null) => {
    if (from === null) return;
    let cut = 0;
    for (let d = 0; ; d++) {
      const o = from + d * step;
      const ok = r.ok(o, step) && d < DLL_CAP ? one(o) : undefined;
      if (ok === null) break;
      if (ok === undefined) {
        read.add(`the ${what} was read for ${d} DLLs; what follows could not be`, "links");
        break;
      }
      if (!ok) cut++;
    }
    if (cut) read.add(`the ${what}: the functions of ${cut} DLLs could not all be read`, "imports");
  };
  descriptors(start(dir(1), "import directory", 20, "links"), 20, "import directory", (o) => {
    const ilt = r.u32(o);
    const nameRva = r.u32(o + 12);
    const iat = r.u32(o + 16);
    if (!ilt && !nameRva && !iat) return null;
    return functions(ilt || iat, nameAt("links", nameRva), "import", (x) => x);
  });
  // delay-load imports: 32-byte descriptors; their name table has the same entries as the above
  descriptors(start(dir(13), "delay-load import directory", 32, "links"), 32, "delay-load import directory", (o) => {
    const attrs = r.u32(o);
    const nameRva = r.u32(o + 4);
    const intRva = r.u32(o + 16);
    if (!nameRva && !intRva) return null;
    // RVAs with attribute bit 0, and in an image whose addresses do not fit these 32-bit fields; addresses otherwise
    const rvaOf = (x: number) => (attrs & 1 || base >= 1n << 32n ? x : Number(BigInt(x) - base));
    return functions(rvaOf(intRva), nameAt("links", rvaOf(nameRva)), "delay-import", rvaOf);
  });
  if (lost.length) read.add(`${lost.length} import or export names map ${nowhere}`, ...new Set(lost));
  const linkage = capNotes([...unread, ...r.names.notes()]);
  // .pdata (x64: 12-byte RUNTIME_FUNCTION entries)
  const pd = dir(3);
  const notes: string[] = [];
  if (pd.size && machine !== 0x8664)
    unread.push(
      `.pdata for machine ${hex(machine)} is not read yet; only exports, the entry point and the Control Flow Guard, SafeSEH and TLS tables give procedures, and their sizes are not known`,
    );
  else if (pd.size) {
    const po = start(pd, "x64 .pdata directory", 0);
    // start() is non-null only when a section holds file bytes at pd.rva, so sec exists
    const sec = secs.find((x) => pd.rva >= x.rva && pd.rva - x.rva < x.rawSize);
    if (po !== null && sec) {
      const room = Math.max(0, Math.floor((sec.rawSize - (pd.rva - sec.rva)) / 12));
      const listed = Math.floor(pd.size / 12);
      const n = Math.min(listed, room);
      if (listed > n)
        unread.push(
          `the x64 .pdata directory (${listed} entries) runs past its section's bytes in the file; ${n} entries read, the rest could not be`,
        );
      const functionOf = unwindChains(r, off, 2 * n);
      const functions = new Map<number, { entry: Entry; end: number }>();
      const parts = new Map<number, { begin: number; end: number }[]>();
      let stray = 0;
      let odd = 0;
      const list = (begin: number, end: number) => {
        const entry: Entry = { addr: base + BigInt(begin), size: end - begin, name: null, source: "pdata" };
        procs.push(entry);
        if (!functions.has(begin)) functions.set(begin, { entry, end });
      };
      for (let i = 0; i < n; i++) {
        const p = po + i * 12;
        if (!r.ok(p, 12)) {
          unread.push(`the x64 .pdata table is cut by the end of the file after ${i} of ${n} entries`);
          break;
        }
        const begin = r.u32(p);
        const end = r.u32(p + 4);
        if (begin === 0 && end === 0) continue;
        const sec = sectionAt(begin);
        if (!sec || end <= begin || end > sec.end) {
          stray++;
          continue;
        }
        const of = functionOf(r.u32(p + 8));
        if (of) {
          const same = parts.get(of.begin);
          if (same) same.push({ begin, end });
          else parts.set(of.begin, [{ begin, end }]);
          continue;
        }
        if (of === undefined) odd++;
        list(begin, end);
      }
      let manyParts = 0;
      for (const [begin, ranges] of parts) {
        const f = functions.get(begin);
        if (!f) {
          // the chain leads to a function the table does not list
          odd += ranges.length;
          for (const x of ranges) list(x.begin, x.end);
          continue;
        }
        ranges.sort((x, y) => x.begin - y.begin);
        const apart: { addr: string; size: number }[] = [];
        let more = false;
        for (const x of ranges)
          if (x.begin === f.end) f.end = x.end;
          else if (apart.length < PART_CAP) apart.push({ addr: hex(base + BigInt(x.begin)), size: x.end - x.begin });
          else more = true;
        f.entry.size = f.end - begin;
        if (apart.length) f.entry.parts = apart;
        if (more) manyParts++;
      }
      if (stray)
        unread.push(`${stray} entries of .pdata give no range inside a section of the image and were not read`);
      if (odd)
        unread.push(
          `${odd} entries of .pdata may be parts of other functions: their unwind data could not be read, or leads to no listed function`,
        );
      if (manyParts)
        unread.push(`${manyParts} functions have more than ${PART_CAP} parts; the first ${PART_CAP} are given`);
    }
  }
  const add = (rva: number, source: string) => procs.push({ addr: codeAt(rva), size: null, name: null, source });
  unread.push(...peStarts(r, s, dir, TABLE_CAP, add));
  // .pdata need not list a function that calls no other, so the next start listed is not always the
  // next function
  const procedures = mergeProcedures(procs, sectionFinder(s), false);
  if (!pd.size) {
    if (secs.some((x) => x.code))
      notes.push(
        "this file has no .pdata, so only the functions that its exports, entry point and Control Flow Guard, SafeSEH and TLS tables give are listed, without sizes",
      );
  } else if (machine === 0x8664) {
    notes.push(".pdata need not list a function that calls no other, so such functions may be missing here");
    const unsized = procedures.filter((p) => p.size === null).length;
    if (unsized)
      notes.push(
        `${unsized} functions are known only by a table that gives no sizes (exports, the entry point, or the Control Flow Guard, SafeSEH or TLS tables)`,
      );
  }
  const coff = r.u32(pe + 16);
  if (r.u32(pe + 12) && coff) unread.push(`the COFF symbol table (${coff} entries) is not read yet`);
  unread.push(...goTableUnnamed(b, s));
  return {
    arch: s.arch,
    symbols,
    procedures,
    unread: capNotes([...unread, ...r.names.notes()]),
    linkage,
    ...read.incomplete(),
    notes,
  };
}

/** An x64 RUNTIME_FUNCTION: a range of code, and where its unwind data is. */
interface Unwind {
  begin: number;
  end: number;
  data: number;
}

/** For the unwind data address of an entry: null when the entry is a function of its own, the entry
 * of the function it is a part of, or undefined when that cannot be told. Follows at most `room`
 * different addresses in all. */
function unwindChains(r: R, off: (rva: number) => number | null, room: number) {
  /** What the unwind data at an address says it continues: null for nothing. */
  const continued = (data: number): Unwind | null | undefined => {
    let at = data - 1; // the lowest bit set: the address of another entry, which has the unwind data
    if ((data & 1) === 0) {
      const o = off(data);
      if (o === null || !r.ok(o, 4)) return undefined;
      const version = r.u8(o) & 7;
      if (version !== 1 && version !== 2) return undefined;
      const chained = (r.u8(o) >> 3) & 4;
      if (!chained) return null;
      // the other entry follows the unwind codes, whose count is rounded up to even
      at = data + 4 + 2 * ((r.u8(o + 2) + 1) & ~1);
    }
    const o = off(at);
    if (o === null || off(at + 11) !== o + 11 || !r.ok(o, 12)) return undefined;
    return { begin: r.u32(o), end: r.u32(o + 4), data: r.u32(o + 8) };
  };
  const known = new Map<number, Unwind | null | undefined>();
  const functionOf = (data: number, depth = 0): Unwind | null | undefined => {
    if (known.has(data)) return known.get(data);
    if (depth > CHAIN_CAP || known.size >= room) return undefined;
    known.set(data, undefined); // what a chain that returns here finds
    const next = continued(data);
    const last = next && functionOf(next.data, depth + 1);
    const found = next && (last === undefined ? undefined : (last ?? next));
    known.set(data, found);
    return found;
  };
  return (data: number) => functionOf(data);
}

// ---------------------------------------------------------------------------------------- Mach-O

function machoSymbols(all: Uint8Array, s: LayoutSlice, size: number): SymbolSlice {
  const b = all.subarray(s.base, s.base + size);
  const magic = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, false);
  const le = magic === 0xcefaedfe || magic === 0xcffaedfe;
  const is64 = magic === 0xcffaedfe || magic === 0xfeedfacf;
  const r = new R(b, le);
  const unread = [...s.notes];
  const notes: string[] = [];
  const ncmds = r.u32(16);
  let o = is64 ? 32 : 28;
  const dylibs: string[] = [];
  let symtab: { symoff: number; nsyms: number; stroff: number; strsize: number } | null = null;
  let starts: { off: number; size: number } | null = null;
  for (let i = 0; i < ncmds && r.ok(o, 8); i++) {
    const cmd = r.u32(o);
    const cmdsize = r.u32(o + 4);
    if (cmdsize < 8) break;
    if ([0xc, 0x80000018, 0x8000001f, 0x20, 0x80000023].includes(cmd))
      dylibs.push(r.cstr(o + r.u32(o + 8), o + cmdsize));
    else if (cmd === 0x2)
      symtab = { symoff: r.u32(o + 8), nsyms: r.u32(o + 12), stroff: r.u32(o + 16), strsize: r.u32(o + 20) };
    else if (cmd === 0x26) starts = { off: r.u32(o + 8), size: r.u32(o + 12) };
    o += cmdsize;
  }
  const sects = s.sections; // n_sect is 1-based over every section, in load-command order
  const symbols: Sym[] = [];
  if (symtab) {
    const ent = is64 ? 16 : 12;
    let [noName, noSize, stabs] = [0, 0, 0];
    for (let i = 0; i < symtab.nsyms; i++) {
      const p = symtab.symoff + i * ent;
      if (!r.ok(p, ent)) {
        unread.push(`the symbol table is cut after ${i} of ${symtab.nsyms} entries`);
        break;
      }
      const { strx, type, sect, stab, common, defined, bind, addr, size, ordinal } = nlist(r.dv, p, le, is64);
      if (stab) {
        stabs++;
        continue;
      }
      if (strx !== 0 && (strx >= symtab.strsize || !r.ok(symtab.stroff + strx, 1))) noName++;
      if (common && size === null) noSize++;
      const t = type & 0x0e;
      const sec = t === 0x0e ? sects[sect - 1] : undefined;
      const code = sec ? (sec.flags & 0x800004) !== 0 : false;
      symbols.push({
        name: strx < symtab.strsize ? r.cstr(symtab.stroff + strx, symtab.stroff + symtab.strsize) : "",
        addr,
        size,
        kind: code ? "function" : t === 0x0e || common ? "object" : "other",
        bind,
        defined,
        section: sec ? `${sec.segment},${sec.name}` : common ? "*COM*" : t === 0x02 ? "*ABS*" : null,
        source: "nlist",
        version: null,
        versionHidden: false,
        library: dylibs[ordinal - 1] ?? null,
      });
    }
    if (noName) unread.push(`${noName} names of the symbol table lie outside its string table or the file`);
    if (symbols.length && symtab.strsize && !r.ok(symtab.stroff, symtab.strsize))
      unread.push(
        `the string table runs past the end of the ${b.length < all.length ? "slice" : "file"}: a name in it may be cut short`,
      );
    if (noSize) unread.push(`${noSize} common symbols have a size of 2^53 bytes or more, which is not given`);
    if (stabs) notes.push(`${stabs} debugger entries (stabs) of the symbol table are not listed`);
  } else notes.push("no LC_SYMTAB");
  // a procedure lies inside an instruction section: __mh_execute_header names __text as its
  // section but sits at the start of __TEXT, before it
  const textSecs = { ...s, sections: s.sections.filter((x) => (x.flags & 0x800004) !== 0) };
  const inText = sectionFinder(textSecs);
  const procs: Entry[] = symbols
    .filter((x) => x.kind === "function" && x.defined && inText(BigInt(x.addr!)) !== null)
    .map((x) => ({ addr: BigInt(x.addr!), size: null, name: x.name, source: "nlist" }));
  /** How many starts the table gave, when it was read to its end. */
  let listed: number | null = 0;
  if (starts && starts.size > 0) {
    // ULEB deltas from the start of __TEXT
    const text = s.segments.find((g) => g.name === "__TEXT");
    let a = text?.addr ? BigInt(text.addr) : 0n;
    let p = starts.off;
    const end = starts.off + starts.size;
    try {
      while (p < end) {
        const d = uleb(r.b, p, end);
        p += d.n;
        if (d.v === 0) break;
        a += BigInt(d.v);
        procs.push({ addr: a, size: null, name: null, source: "function-starts" });
        listed++;
      }
    } catch (e) {
      unread.push(`LC_FUNCTION_STARTS: ${(e as Error).message}`);
      listed = null;
    }
  }
  if (listed === 0 && textSecs.sections.length) withoutStarts(b, le, s, procs.length, unread, notes);
  unread.push(...onlyExported(b, le, is64, all.length, symbols));
  return {
    arch: s.arch,
    symbols,
    procedures: mergeProcedures(procs, inText, !!listed),
    unread: capNotes([...unread, ...r.names.notes()]),
    notes,
  };
}

// ------------------------------------------------------------------------------------------ wasm

/** What the subsections of a name section give names to, by id. */
const WASM_NAMED = [
  "the module itself",
  "functions",
  "local variables",
  "labels",
  "types",
  "tables",
  "memories",
  "globals",
  "element segments",
  "data segments",
  "fields",
  "tags",
];

function wasmSymbols(b: Uint8Array, s: LayoutSlice): SymbolSlice {
  const unread = [...s.notes];
  const symbols: Sym[] = [];
  const text = new Names(b);
  let end = 0; // of the section being read
  const name = (p: number, to = end): { s: string; n: number } => {
    const l = uleb(b, p, to);
    if (p + l.n + l.v > to) throw new Error("a name runs past its table");
    // U+FEFF at the start is a character of the name, which the decoder leaves out
    const mark = l.v > 2 && b[p + l.n] === 0xef && b[p + l.n + 1] === 0xbb && b[p + l.n + 2] === 0xbf ? "\ufeff" : "";
    return { s: mark + text.slice(p + l.n, l.v), n: l.n + l.v };
  };
  /** The imports of each kind, whose indices come before those of what is defined here, functions first. */
  const imports: Sym[][] = [[], [], [], [], []];
  const imported = imports[0]!;
  /** Every name each function is exported by, in file order. */
  const exportNames = new Map<number, string[]>();
  const names = new Map<number, string>();
  /** What else the name section gives names to; those names are not read. */
  const unlisted = new Set<string>();
  const bodies: { offset: number; size: number }[] = [];
  /** The import section was not read to its end: which number the first function defined here has is not known. */
  let lost = false;
  /** Exported tables, memories, globals and tags that no import read is known to be. */
  let unsure = 0;
  for (const sec of s.sections) {
    let p = sec.offset!;
    end = p + sec.fileSize;
    const more = (i: number, count: number) => {
      if (p >= end) throw new Error(`${count} entries listed, ${i} present`);
    };
    try {
      if (sec.type === 2) {
        const count = uleb(b, p, end);
        p += count.n;
        for (let i = 0; i < count.v; i++) {
          more(i, count.v);
          const mod = name(p);
          p += mod.n;
          const field = name(p);
          const { kind, next } = wasmImport(b, p + field.n, end);
          p = next;
          const sym: Sym = {
            name: field.s,
            addr: null,
            size: null,
            kind: kind === 0 ? "function" : kind === 3 ? "object" : "other",
            bind: "global",
            defined: false,
            section: null,
            source: "import",
            version: null,
            versionHidden: false,
            library: mod.s,
          };
          symbols.push(sym);
          imports[kind]!.push(sym);
        }
        if (p < end) throw new Error(`the import section has ${end - p} bytes after its last import`);
      } else if (sec.type === 7) {
        const count = uleb(b, p);
        p += count.n;
        for (let i = 0; i < count.v; i++) {
          more(i, count.v);
          const n = name(p);
          p += n.n;
          const kind = b[p++]!;
          const idx = uleb(b, p);
          p += idx.n;
          if (kind === 0) {
            const same = exportNames.get(idx.v);
            if (same) same.push(n.s);
            else exportNames.set(idx.v, [n.s]);
          } else {
            const from = imports[kind]?.[idx.v];
            if (from?.name === n.s) continue; // listed as the import
            if (!from) unsure++;
            symbols.push({
              name: n.s,
              addr: null,
              size: null,
              kind: kind === 3 ? "object" : "other",
              bind: "global",
              defined: !from,
              section: from ? null : kind === 3 ? "GLOBAL" : kind === 2 ? "MEMORY" : kind === 1 ? "TABLE" : null,
              source: "export",
              version: null,
              versionHidden: false,
              library: from ? from.library : null,
            });
          }
        }
      } else if (sec.type === 10) {
        const count = uleb(b, p);
        p += count.n;
        for (let i = 0; i < count.v; i++) {
          more(i, count.v);
          // a function starts at its size field, as LLVM places wasm function symbols
          const sz = uleb(b, p);
          if (p + sz.n + sz.v > end) throw new Error(`function body ${i} runs past the section`);
          bodies.push({ offset: p, size: sz.n + sz.v });
          p += sz.n + sz.v;
        }
      } else if (sec.type === 0 && sec.name === "name") {
        const nm = name(p);
        p += nm.n;
        while (p < end) {
          const id = b[p++]!;
          const len = uleb(b, p);
          p += len.n;
          const subEnd = p + len.v;
          if (subEnd > end) throw new Error(`subsection ${id} runs past the section`);
          if (id === 1) {
            const count = uleb(b, p, subEnd);
            let q = p + count.n;
            for (let i = 0; i < count.v; i++) {
              if (q >= subEnd) throw new Error(`${count.v} names listed, ${i} present`);
              const idx = uleb(b, q);
              q += idx.n;
              const n = name(q, subEnd);
              q += n.n;
              names.set(idx.v, n.s);
            }
          } else if (len.v && b[p]) unlisted.add(WASM_NAMED[id] ?? "other things");
          p = subEnd;
        }
      }
    } catch (e) {
      unread.push(`section ${quote(sec.name)} could not be read to its end: ${(e as Error).message}`);
      if (sec.type === 2) lost = true;
    }
  }
  const procedures: Procedure[] = [];
  /** Lists a function's names, the name section's first, and returns the first of them. A module's
   * export names are distinct, so only the name section's can come twice. */
  const nameAll = (exported: string[], own: string | undefined, from: Pick<Sym, "addr" | "size" | "library">) => {
    const { addr, size, library } = from;
    const add = (name: string, source: string) =>
      symbols.push({
        name,
        addr,
        size,
        kind: "function",
        bind: exported.length ? "global" : "local",
        defined: library === null,
        section: addr === null ? null : "CODE",
        source,
        version: null,
        versionHidden: false,
        library,
      });
    if (own !== undefined && addr !== null) add(own, "wasm-name");
    for (const name of exported) if (name !== own) add(name, "export");
    return own ?? exported[0] ?? null;
  };
  bodies.forEach((body, i) => {
    const idx = imported.length + i;
    const at = { addr: hex(body.offset), size: body.size };
    const name = lost ? null : nameAll(exportNames.get(idx) ?? [], names.get(idx), { ...at, library: null });
    procedures.push({ ...at, name, sources: ["wasm-code"], section: "CODE" });
  });
  // the name section can give an imported function another name than its import does: one more symbol of the import
  if (!lost)
    for (const [idx, name] of names) {
      const from = imported[idx];
      if (from && name !== from.name) symbols.push({ ...from, name, source: "wasm-name" });
    }
  // an exported function without a body here is an imported one, which is listed by its import's name; where the import
  // section was not read to its end, any number but that of an import read can be of one or of the other
  let bodiless = 0;
  let unplaced = 0;
  for (const [idx, exported] of exportNames) {
    const from = imported[idx];
    if (from) nameAll(lost ? exported : exported.filter((n) => n !== names.get(idx)), from.name, from);
    else if (lost) {
      nameAll(exported, undefined, { addr: null, size: null, library: null });
      unplaced += exported.length;
    } else if (idx >= imported.length + bodies.length) bodiless += exported.length;
  }
  if (bodiless) unread.push(`${bodiless} exports name functions that the file does not have`);
  if (lost) {
    const parts: string[] = [];
    if (unplaced) parts.push(`${unplaced} exported functions are listed without an address`);
    if (names.size) parts.push(`${names.size} names of the name section are not listed`);
    const said = parts.length ? [`which function a name belongs to: ${parts.join(", ")}`] : [];
    const others = "whether an exported table, memory, global or tag is defined here";
    if (unsure) said.push(said.length ? `${others} is not known either` : others);
    if (said.length)
      unread.push(`the import section could not be read to its end, so it is not known ${said.join("; ")}`);
  }
  // wasm-ld takes a module with this section for an object file; the section's name and version take 9 bytes
  if (s.sections.some((x) => x.type === 0 && x.name === "linking" && x.fileSize > 9))
    unread.push("this is an object file: the names in its linking section were not read");
  // llvm-nm gives offsets in the code section for these two kinds of module, and file offsets for any other
  const has = (...names: string[]) => s.sections.some((x) => x.type === 0 && names.includes(x.name));
  const kind = has("linking") ? "an object file" : has("dylink.0", "dylink") ? "a module for dynamic linking" : null;
  const llvm = kind ? `; in ${kind} llvm-nm counts from the start of that section's contents` : ", as LLVM places them";
  const notes = [
    `wasm addresses are file offsets of each function's entry in the code section (its size field${llvm}); data symbols have no address`,
  ];
  if (unlisted.size) notes.push(`names that only the name section gives to ${[...unlisted].join(", ")} are not listed`);
  return { arch: s.arch, symbols, procedures, unread: capNotes([...unread, ...text.notes()]), notes };
}

/** Symbols and procedures of every slice. */
export function symbols(b: Uint8Array, format: string): SymbolSlice[] {
  const slices = layout(b, format);
  switch (format) {
    case "elf":
      return [elfSymbols(b, slices[0]!)];
    case "pe":
      return [peSymbols(b, slices[0]!)];
    case "macho":
    case "macho-fat": {
      const magic = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, false);
      const fat = magic === 0xcafebabe || magic === 0xcafebabf ? fatSlices(b) : null;
      return slices.map((s, i) => {
        const size = fat ? fat[i]!.size : b.length;
        const readable = s.base + size <= b.length && !(fat && notMacho(b, fat[i]!));
        return readable
          ? machoSymbols(b, s, size)
          : { arch: s.arch, symbols: [], procedures: [], unread: s.notes, notes: [] };
      });
    }
    case "wasm":
      return [wasmSymbols(b, slices[0]!)];
    default:
      return [];
  }
}
