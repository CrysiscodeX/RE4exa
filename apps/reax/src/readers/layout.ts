// The layout of a native binary: its sections and segments with addresses, file offsets, sizes and
// flags, read from the file's own tables (ELF section and program headers, PE section table, Mach-O
// segment commands, WebAssembly section headers). reax's own reader, checked against llvm-readobj
// (bench/oracle/layout.json). Addresses are 64-bit, so they are BigInt inside and hex outside.
import { sliceArch } from "@re4exa/core/probes/arch";
import { parseElf } from "@re4exa/core/probes/builtin/elf";
import { parseMachO } from "@re4exa/core/probes/builtin/macho";
import { parsePe } from "@re4exa/core/probes/builtin/pe";
import { EntryPoint } from "./entry.ts";
import { budget, capNotes, Names } from "./limits.ts";

/** Most sections (ELF: also segments) listed. */
const MAX = 65_536;

export interface Region {
  index: number;
  name: string;
  /** Mach-O: the segment a section belongs to. */
  segment: string | null;
  /** Virtual address (PE: image base plus RVA), or null where the format has none (wasm). */
  addr: string | null;
  /** Bytes in memory. */
  size: number;
  /** Absolute file offset of the first byte, or null when the region has no bytes in the file. */
  offset: number | null;
  /** Bytes in the file. */
  fileSize: number;
  /** "rwx" with dashes, or null where the format records none. */
  perms: string | null;
  /** The format's own type name (SHT_PROGBITS, PT_LOAD, regular, CODE, ...). */
  kind: string;
  /** The raw type number and flags as the format stores them (Mach-O: flags without the type byte). */
  type: number;
  flags: number;
}

export interface LayoutSlice {
  /** The slice's name, different for each slice of a file (sliceNames). */
  arch: string;
  /** Where the slice starts in the file (non-zero only inside a universal binary). */
  base: number;
  /** PE only. */
  imageBase: string | null;
  /** The entry point's virtual address (ELF e_entry, PE AddressOfEntryPoint, Mach-O LC_MAIN or
   * LC_UNIXTHREAD), or null when the file has none (a library, or wasm, whose start is a function
   * index) or `entryNote` says why it is not known. */
  entry: string | null;
  /** Mach-O: what of the commands that give the entry point could not be read; absent when there is
   * nothing to say. A result that shows the entry point is partial then, and no other. */
  entryNote?: string;
  sections: Region[];
  segments: Region[];
  /** What of these tables could not be read: a result that needs them is partial. */
  notes: string[];
}

class Bytes {
  readonly b: Uint8Array;
  readonly le: boolean;
  readonly dv: DataView;
  constructor(b: Uint8Array, le: boolean) {
    this.b = b;
    this.le = le;
    this.dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  has(o: number, n: number): boolean {
    return o >= 0 && n >= 0 && o + n <= this.b.length;
  }
  need(o: number, n: number, what: string): void {
    if (!this.has(o, n)) throw new Error(`${what} runs past the end of the file`);
  }
  u8(o: number) {
    this.need(o, 1, "a field");
    return this.dv.getUint8(o);
  }
  u16(o: number) {
    this.need(o, 2, "a field");
    return this.dv.getUint16(o, this.le);
  }
  u32(o: number) {
    this.need(o, 4, "a field");
    return this.dv.getUint32(o, this.le);
  }
  u64(o: number): bigint {
    this.need(o, 8, "a field");
    return this.dv.getBigUint64(o, this.le);
  }
  /** A NUL-terminated name, decoded as UTF-8 (as the formats' tools print them). */
  cstr(o: number, max: number, end = this.b.length): string {
    let e = o;
    while (e < Math.min(end, o + max, this.b.length) && this.b[e] !== 0) e++;
    return new TextDecoder("utf-8").decode(this.b.subarray(o, e));
  }
}

const hex = (v: bigint | number) => `0x${v.toString(16)}`;

/** The architecture in the spelling inventory.native uses (core's readers name it). A file whose
 * other tables core cannot read still has a layout, so the name is "unknown" with a note. */
function archOf(name: () => string, notes: string[]): string {
  try {
    return sliceArch(name());
  } catch (e) {
    notes.push(`the architecture is unknown: ${(e as Error).message}`);
    return "unknown";
  }
}
/** A size or offset as a number; one past 2^53 is not a real file quantity, so it is reported. */
function num(v: bigint, what: string, notes: string[]): number {
  if (v > BigInt(Number.MAX_SAFE_INTEGER)) {
    notes.push(`${what} is ${hex(v)}, larger than any file`);
    return Number.MAX_SAFE_INTEGER;
  }
  return Number(v);
}
const rwx = (r: boolean, w: boolean, x: boolean) => `${r ? "r" : "-"}${w ? "w" : "-"}${x ? "x" : "-"}`;

// ------------------------------------------------------------------------------------------- ELF

const SHT: Record<number, string> = {
  0: "SHT_NULL",
  1: "SHT_PROGBITS",
  2: "SHT_SYMTAB",
  3: "SHT_STRTAB",
  4: "SHT_RELA",
  5: "SHT_HASH",
  6: "SHT_DYNAMIC",
  7: "SHT_NOTE",
  8: "SHT_NOBITS",
  9: "SHT_REL",
  11: "SHT_DYNSYM",
  14: "SHT_INIT_ARRAY",
  15: "SHT_FINI_ARRAY",
  16: "SHT_PREINIT_ARRAY",
  17: "SHT_GROUP",
  18: "SHT_SYMTAB_SHNDX",
  1879048182: "SHT_GNU_HASH",
  1879048189: "SHT_GNU_verdef",
  1879048190: "SHT_GNU_verneed",
  1879048191: "SHT_GNU_versym",
  1879048193: "SHT_PROC_UNWIND",
};
const PT: Record<number, string> = {
  0: "PT_NULL",
  1: "PT_LOAD",
  2: "PT_DYNAMIC",
  3: "PT_INTERP",
  4: "PT_NOTE",
  5: "PT_SHLIB",
  6: "PT_PHDR",
  7: "PT_TLS",
  1685382480: "PT_GNU_EH_FRAME",
  1685382481: "PT_GNU_STACK",
  1685382482: "PT_GNU_RELRO",
  1685382483: "PT_GNU_PROPERTY",
};
const named = (t: Record<number, string>, v: number) => t[v] ?? hex(v);

function elfLayout(b: Uint8Array): LayoutSlice {
  const is64 = b[4] === 2;
  const r = new Bytes(b, b[5] !== 2);
  const notes: string[] = [];
  const word = (o: number) => (is64 ? r.u64(o) : BigInt(r.u32(o)));
  const phoff = num(word(is64 ? 32 : 28), "e_phoff", notes);
  const shoff = num(word(is64 ? 40 : 32), "e_shoff", notes);
  const phentsize = r.u16(is64 ? 54 : 42);
  let phnum = r.u16(is64 ? 56 : 44);
  const shentsize = r.u16(is64 ? 58 : 46);
  let shnum = r.u16(is64 ? 60 : 48);
  let shstrndx = r.u16(is64 ? 62 : 50);
  // extended numbering: the real counts live in section 0
  if (shoff > 0 && r.has(shoff, is64 ? 64 : 40)) {
    if (shnum === 0) shnum = num(word(shoff + (is64 ? 32 : 20)), "section count", notes);
    if (shstrndx === 0xffff) shstrndx = r.u32(shoff + (is64 ? 40 : 24));
    if (phnum === 0xffff) phnum = r.u32(shoff + (is64 ? 44 : 28));
  }
  const names = new Names(b);
  const sections: Region[] = [];
  if (shoff > 0 && shnum > 0) {
    if (shentsize < (is64 ? 64 : 40)) notes.push("section header entries are smaller than the format's");
    else {
      const n = Math.min(shnum, MAX);
      if (n < shnum) notes.push(`${shnum} sections; the first ${MAX} are listed`);
      const raw: { name: number; type: number; flags: bigint; addr: bigint; offset: bigint; size: bigint }[] = [];
      for (let i = 0; i < n; i++) {
        const o = shoff + i * shentsize;
        if (!r.has(o, is64 ? 64 : 40)) {
          notes.push(`the section table is cut after ${i} of ${shnum} entries`);
          break;
        }
        raw.push({
          name: r.u32(o),
          type: r.u32(o + 4),
          flags: word(o + 8),
          addr: word(o + (is64 ? 16 : 12)),
          offset: word(o + (is64 ? 24 : 16)),
          size: word(o + (is64 ? 32 : 20)),
        });
      }
      const strtab = raw[shstrndx];
      const noName = raw.filter(
        (s) => s.name !== 0 && !(strtab && s.name < strtab.size && r.has(Number(strtab.offset) + s.name, 1)),
      ).length;
      if (noName) notes.push(`${noName} section names lie outside the section name table or the file`);
      raw.forEach((s, i) => {
        let name = "";
        if (strtab && s.name < strtab.size) {
          const base = Number(strtab.offset);
          name = names.at(base + s.name, base + Number(strtab.size));
        }
        const size = num(s.size, `section ${i} size`, notes);
        const nobits = s.type === 8 || s.type === 0;
        const flags = Number(s.flags & 0xffffffffn);
        sections.push({
          index: i,
          name,
          segment: null,
          addr: hex(s.addr),
          size,
          offset: s.type === 8 ? null : num(s.offset, `section ${i} offset`, notes),
          fileSize: nobits ? 0 : size,
          perms: flags & 2 ? rwx(true, (flags & 1) !== 0, (flags & 4) !== 0) : null,
          kind: named(SHT, s.type),
          type: s.type,
          flags,
        });
      });
    }
  } else notes.push("no section headers");
  const segments: Region[] = [];
  if (phoff > 0 && phnum > 0) {
    if (phentsize < (is64 ? 56 : 32)) notes.push("program header entries are smaller than the format's");
    else
      for (let i = 0; i < phnum; i++) {
        if (i >= MAX) {
          notes.push(`${phnum} program headers; the first ${MAX} are listed`);
          break;
        }
        const o = phoff + i * phentsize;
        if (!r.has(o, is64 ? 56 : 32)) {
          notes.push(`the program header table is cut after ${i} of ${phnum} entries`);
          break;
        }
        const type = r.u32(o);
        const flags = is64 ? r.u32(o + 4) : r.u32(o + 24);
        const offset = word(o + (is64 ? 8 : 4));
        const vaddr = word(o + (is64 ? 16 : 8));
        const filesz = word(o + (is64 ? 32 : 16));
        const memsz = word(o + (is64 ? 40 : 20));
        const fileSize = num(filesz, `segment ${i} file size`, notes);
        segments.push({
          index: i,
          name: named(PT, type),
          segment: null,
          addr: hex(vaddr),
          size: num(memsz, `segment ${i} size`, notes),
          offset: fileSize > 0 ? num(offset, `segment ${i} offset`, notes) : null,
          fileSize,
          perms: rwx((flags & 4) !== 0, (flags & 2) !== 0, (flags & 1) !== 0),
          kind: named(PT, type),
          type,
          flags,
        });
      }
  }
  const entry = word(24);
  return {
    arch: archOf(() => parseElf(b).machine, notes),
    base: 0,
    imageBase: null,
    entry: entry ? hex(entry) : null,
    sections,
    segments,
    notes: capNotes([...notes, ...names.notes()]),
  };
}

// -------------------------------------------------------------------------------------------- PE

/** The string table offset that a section's name stands for: "/" and the offset in decimal or, as LLVM writes one past
 * 9,999,999, "//" and base64 digits. Null for a name that is written out. */
function longNameAt(name: string): number | null {
  if (/^\/\d+$/.test(name)) return Number(name.slice(1));
  if (!/^\/\/[A-Za-z\d+/]{1,6}$/.test(name)) return null;
  return Buffer.from(name.slice(2).padStart(8, "A"), "base64").readUIntBE(0, 6);
}

function peLayout(b: Uint8Array): LayoutSlice {
  const r = new Bytes(b, true);
  const notes: string[] = [];
  const pe = r.u32(0x3c);
  r.need(pe, 24, "the PE header");
  const nsec = r.u16(pe + 6);
  const symptr = r.u32(pe + 12);
  const nsyms = r.u32(pe + 16);
  const optSize = r.u16(pe + 20);
  const opt = pe + 24;
  const magic = r.u16(opt);
  const imageBase = magic === 0x20b ? r.u64(opt + 24) : BigInt(r.u32(opt + 28));
  // A name longer than 8 bytes is in the string table, which follows the symbols and starts with its own size. The name
  // is whole when a zero ends it inside the table and the file: the last zero there answers that for every name.
  const strtab = symptr ? symptr + nsyms * 18 : 0;
  const strEnd = strtab && r.has(strtab, 4) ? Math.min(strtab + r.u32(strtab), b.length) : 0;
  const lastZero = strEnd ? b.lastIndexOf(0, strEnd - 1) : -1;
  const unread: string[] = [];
  const names = new Names(b);
  const sections: Region[] = [];
  const table = opt + optSize;
  for (let i = 0; i < nsec; i++) {
    const o = table + i * 40;
    if (!r.has(o, 40)) {
      notes.push(`the section table is cut after ${i} of ${nsec} entries`);
      break;
    }
    let name = r.cstr(o, 8);
    const at = longNameAt(name);
    if (at !== null && at >= 4 && strtab + at <= lastZero) name = names.at(strtab + at);
    else if (at !== null) unread.push(name);
    const vsize = r.u32(o + 8);
    const rva = r.u32(o + 12);
    const rawSize = r.u32(o + 16);
    const rawPtr = r.u32(o + 20);
    const ch = r.u32(o + 36);
    sections.push({
      index: i + 1,
      name,
      segment: null,
      addr: hex(imageBase + BigInt(rva)),
      size: vsize,
      offset: rawSize > 0 ? rawPtr : null,
      fileSize: rawSize,
      perms: rwx((ch & 0x40000000) !== 0, (ch & 0x80000000) !== 0, (ch & 0x20000000) !== 0),
      kind: ch & 0x20 ? "code" : ch & 0x40 ? "initialized-data" : ch & 0x80 ? "uninitialized-data" : "other",
      type: 0,
      flags: ch,
    });
  }
  if (unread.length)
    notes.push(
      `${unread.length} section names are not read from the COFF string table, which is missing, cut short or has no whole name at their offsets; they stay as the section table has them ("${unread[0]}")`,
    );
  return {
    arch: archOf(() => parsePe(b).machine, notes),
    base: 0,
    imageBase: hex(imageBase),
    entry: r.u32(opt + 16) ? hex(imageBase + BigInt(r.u32(opt + 16))) : null,
    sections,
    segments: [],
    notes: capNotes([...notes, ...names.notes()]),
  };
}

// ---------------------------------------------------------------------------------------- Mach-O

const MACHO_SECTION_TYPE: Record<number, string> = {
  0: "regular",
  1: "zerofill",
  2: "cstring_literals",
  3: "4byte_literals",
  4: "8byte_literals",
  5: "literal_pointers",
  6: "non_lazy_symbol_pointers",
  7: "lazy_symbol_pointers",
  8: "symbol_stubs",
  9: "mod_init_func_pointers",
  10: "mod_term_func_pointers",
  11: "coalesced",
  12: "gb_zerofill",
  13: "interposing",
  14: "16byte_literals",
  15: "dtrace_dof",
  16: "lazy_dylib_symbol_pointers",
  17: "thread_local_regular",
  18: "thread_local_zerofill",
  19: "thread_local_variables",
  20: "thread_local_variable_pointers",
  21: "thread_local_init_function_pointers",
  22: "init_func_offsets",
};

function prot(p: number): string {
  return rwx((p & 1) !== 0, (p & 2) !== 0, (p & 4) !== 0);
}

function machoThin(all: Uint8Array, base: number, size: number, arch: string): LayoutSlice {
  const b = all.subarray(base, base + size);
  const magic = new DataView(b.buffer, b.byteOffset, b.byteLength).getUint32(0, false);
  const le = magic === 0xcefaedfe || magic === 0xcffaedfe;
  const is64 = magic === 0xcffaedfe || magic === 0xfeedfacf;
  const r = new Bytes(b, le);
  const notes: string[] = [];
  const ncmds = r.u32(16);
  let o = is64 ? 32 : 28;
  const sections: Region[] = [];
  const segments: Region[] = [];
  const start = new EntryPoint(r.dv, le);
  const end = Math.min(b.length, o + r.u32(20));
  for (let i = 0; i < ncmds; i++) {
    if (!r.has(o, 8) || o + 8 > end) {
      notes.push(`the load commands are cut after ${i} of ${ncmds}`);
      break;
    }
    const cmd = r.u32(o);
    const cmdsize = r.u32(o + 4);
    if (cmdsize < 8) {
      notes.push(`load command ${i} has size ${cmdsize}`);
      break;
    }
    start.command(cmd, o, Math.min(o + cmdsize, end));
    if (cmd === 0x19 || cmd === 0x1) {
      const s64 = cmd === 0x19;
      const w = (p: number) => (s64 ? r.u64(p) : BigInt(r.u32(p)));
      const segname = r.cstr(o + 8, 16);
      const vmaddr = w(o + 24);
      const vmsize = w(o + (s64 ? 32 : 28));
      const fileoff = w(o + (s64 ? 40 : 32));
      const filesize = w(o + (s64 ? 48 : 36));
      const maxprot = r.u32(o + (s64 ? 56 : 40));
      const initprot = r.u32(o + (s64 ? 60 : 44));
      const nsects = r.u32(o + (s64 ? 64 : 48));
      const flags = r.u32(o + (s64 ? 68 : 52));
      const fileSize = num(filesize, `segment ${segname} file size`, notes);
      segments.push({
        index: segments.length,
        name: segname,
        segment: null,
        addr: hex(vmaddr),
        size: num(vmsize, `segment ${segname} size`, notes),
        offset: fileSize > 0 ? base + num(fileoff, `segment ${segname} offset`, notes) : null,
        fileSize,
        perms: prot(initprot),
        kind: s64 ? "LC_SEGMENT_64" : "LC_SEGMENT",
        type: maxprot,
        flags,
      });
      const secSize = s64 ? 80 : 68;
      let so = o + (s64 ? 72 : 56);
      for (let k = 0; k < nsects; k++, so += secSize) {
        if (!r.has(so, secSize) || so + secSize > o + cmdsize) {
          notes.push(`segment ${segname} lists ${nsects} sections; its command holds ${k}`);
          break;
        }
        const addr = w(so + 32);
        const ssize = num(w(so + (s64 ? 40 : 36)), "section size", notes);
        const off = r.u32(so + (s64 ? 48 : 40));
        const sflags = r.u32(so + (s64 ? 64 : 56));
        const type = sflags & 0xff;
        // a dSYM lists the sections of its program: one without bytes in the file is in a segment that has none, or
        // has the offset 0, where the header is, in a __TEXT that keeps the bytes of its __eh_frame only
        const inFile = fileSize > 0 && off > 0 && type !== 1 && type !== 12 && type !== 18;
        sections.push({
          index: sections.length,
          name: r.cstr(so, 16),
          segment: r.cstr(so + 16, 16),
          addr: hex(addr),
          size: ssize,
          offset: inFile ? base + off : null,
          fileSize: inFile ? ssize : 0,
          perms: prot(initprot),
          kind: MACHO_SECTION_TYPE[type] ?? hex(type),
          type,
          flags: sflags >>> 8,
        });
      }
    }
    o += cmdsize;
  }
  return { arch, base, imageBase: null, ...start.at(segments, base), sections, segments, notes: capNotes(notes) };
}

/** Where each slice of a universal binary lies. Refuses a file with no slices, more slices than any real file has, and
 * slices that overlap: one part of the file would be read once for every slice that names it. */
export function fatSlices(b: Uint8Array): { offset: number; size: number }[] {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const fat64 = d.getUint32(0, false) === 0xcafebabf;
  const n = d.getUint32(4, false);
  if (n === 0 || n > 64) throw new Error(`the header lists ${n} slices`);
  if (8 + n * (fat64 ? 32 : 20) > b.length) throw new Error("the slice table runs past the end of the file");
  const out: { offset: number; size: number }[] = [];
  for (let i = 0; i < n; i++) {
    const e = 8 + i * (fat64 ? 32 : 20);
    const offset = fat64 ? Number(d.getBigUint64(e + 8, false)) : d.getUint32(e + 8, false);
    const size = fat64 ? Number(d.getBigUint64(e + 16, false)) : d.getUint32(e + 12, false);
    const j = out.findIndex((x) => offset < x.offset + x.size && x.offset < offset + size);
    if (j >= 0) throw new Error(`slices ${j} and ${i} overlap`);
    out.push({ offset, size });
  }
  return out;
}

const MACHO_MAGIC = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);
const ARCHIVE_MAGIC = Buffer.from("!<arch>\n");

/** What the readers of layout and symbols say of a slice that lies in the file and does not start as a Mach-O file
 * does, which they do not read: lipo also joins static libraries. Null for a Mach-O file. */
export function notMacho(b: Uint8Array, { offset, size }: { offset: number; size: number }): string | null {
  const start = Buffer.from(b.buffer, b.byteOffset + offset, Math.min(size, ARCHIVE_MAGIC.length));
  if (start.length >= 4 && MACHO_MAGIC.has(start.readUInt32BE(0))) return null;
  return `the slice is not a Mach-O file${start.equals(ARCHIVE_MAGIC) ? " (a static library)" : ""}; it is not read`;
}

/** The names of a file's slices, from what core calls their CPUs. Every operation shows these, and an `arch`
 * argument is looked up in them (pickSlice in ops/layout.ts), so no two are the same: after the first slice of one
 * name, the next is aarch64#2. */
export function sliceNames(cpus: readonly string[]): string[] {
  const times = new Map<string, number>();
  return cpus.map((cpu) => {
    const name = sliceArch(cpu);
    const n = (times.get(name) ?? 0) + 1;
    times.set(name, n);
    return n === 1 ? name : `${name}#${n}`;
  });
}

function machoLayout(b: Uint8Array): LayoutSlice[] {
  const be = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const magic = be.getUint32(0, false);
  const fat = magic === 0xcafebabe || magic === 0xcafebabf ? fatSlices(b) : null;
  let info: { slices: { cpu: string }[] } = { slices: [] };
  try {
    info = parseMachO(b);
  } catch {
    // each slice still gets its layout; its architecture is then unknown
  }
  const names = sliceNames((fat ?? [b]).map((_, i) => info.slices[i]?.cpu ?? "unknown"));
  if (fat) {
    const out: LayoutSlice[] = [];
    for (const [i, { offset, size }] of fat.entries()) {
      const arch = names[i]!;
      const cut = offset + size > b.length;
      const why = cut ? "the slice runs past the end of the file" : notMacho(b, { offset, size });
      if (why) {
        out.push({
          arch,
          base: offset,
          imageBase: null,
          entry: null,
          sections: [],
          segments: [],
          notes: [why],
        });
        continue;
      }
      out.push(machoThin(b, offset, size, arch));
    }
    return out;
  }
  return [machoThin(b, 0, b.length, names[0]!)];
}

// ------------------------------------------------------------------------------------------ wasm

const WASM_SECTION = [
  "CUSTOM",
  "TYPE",
  "IMPORT",
  "FUNCTION",
  "TABLE",
  "MEMORY",
  "GLOBAL",
  "EXPORT",
  "START",
  "ELEM",
  "CODE",
  "DATA",
  "DATACOUNT",
  "TAG",
];

function leb(b: Uint8Array, o: number): { v: number; n: number } {
  let v = 0;
  let shift = 0;
  for (let i = 0; i < 5; i++) {
    if (o + i >= b.length) throw new Error("a section size runs past the end of the file");
    const x = b[o + i]!;
    v += (x & 0x7f) * 2 ** shift;
    if ((x & 0x80) === 0) return { v, n: i + 1 };
    shift += 7;
  }
  throw new Error("a section size is longer than 5 bytes");
}

/** Why the sections of a file that starts as a module does are not read, or null for a core module. */
function wasmUnread(b: Uint8Array): string | null {
  if (b.length < 8) return "the file ends inside its 8-byte header";
  const version = new Bytes(b, true).u32(4);
  if (version === 1) return null;
  // the upper half is the layer: 0 for a module, 1 for a component, which numbers its sections otherwise
  return version >>> 16 === 1
    ? "this is a WebAssembly component, not a core module: its sections were not read"
    : `WebAssembly version ${version}, not 1: its sections were not read`;
}

/** The sections that must have as many entries as another, which the core specification asks of a module. */
const WASM_PAIRS = [
  { type: 3, lists: (n: number) => `the function section lists ${n} functions`, other: 10, name: "code" },
  { type: 12, lists: (n: number) => `the data count section announces ${n} data segments`, other: 11, name: "data" },
];

function wasmLayout(b: Uint8Array): LayoutSlice {
  const names = new Names(b);
  const unread = wasmUnread(b);
  const notes: string[] = unread ? [unread] : [];
  const sections: Region[] = [];
  /** The entries of the sections in WASM_PAIRS, by type. NaN when a count cannot be read: no comparison with it holds. */
  const entries = new Map<number, number>();
  let o = unread ? b.length : 8;
  while (o < b.length) {
    if (sections.length >= MAX) {
      notes.push(`more than ${MAX} sections; the first ${MAX} are listed`);
      break;
    }
    const id = b[o]!;
    let size: { v: number; n: number };
    try {
      size = leb(b, o + 1);
    } catch (e) {
      notes.push((e as Error).message);
      break;
    }
    const payload = o + 1 + size.n;
    if (payload + size.v > b.length) {
      notes.push(`section ${sections.length} runs past the end of the file`);
      break;
    }
    let name = WASM_SECTION[id] ?? hex(id);
    if (id === 0) {
      try {
        const l = leb(b, payload);
        name = names.slice(payload + l.n, Math.min(l.v, b.length - payload - l.n));
      } catch {
        notes.push(`custom section ${sections.length} has no readable name`);
      }
    } else if (WASM_PAIRS.some((x) => x.type === id || x.other === id)) {
      let count = Number.NaN;
      try {
        count = leb(b.subarray(0, payload + size.v), payload).v;
      } catch {
        notes.push(`section ${sections.length} (${name}) has no readable number of entries`);
      }
      entries.set(id, (entries.get(id) ?? 0) + count);
    }
    sections.push({
      index: sections.length,
      name,
      segment: null,
      addr: null,
      size: size.v,
      offset: payload,
      fileSize: size.v,
      perms: null,
      kind: WASM_SECTION[id] ?? hex(id),
      type: id,
      flags: 0,
    });
    o = payload + size.v;
  }
  for (const { type, lists, other, name } of WASM_PAIRS) {
    const n = entries.get(type) ?? 0;
    const m = entries.get(other);
    if (entries.has(type) && m !== undefined && (n < m || n > m)) notes.push(`${lists(n)}, the ${name} section ${m}`);
    // where the loop stopped early a note says so, and that section may be in what was not read
    if (n > 0 && m === undefined && o === b.length)
      notes.push(`${lists(n)}, but there is no ${name} section: the file is cut or damaged`);
  }
  return {
    arch: "wasm32",
    base: 0,
    imageBase: null,
    entry: null,
    sections,
    segments: [],
    notes: capNotes([...notes, ...names.notes()]),
  };
}

export const LAYOUT_FORMATS = ["elf", "pe", "macho", "macho-fat", "wasm"] as const;

/** Every slice's layout; a format reax does not lay out is the caller's to refuse. */
export function layout(b: Uint8Array, format: string): LayoutSlice[] {
  switch (format) {
    case "elf":
      return [elfLayout(b)];
    case "pe":
      return [peLayout(b)];
    case "macho":
    case "macho-fat":
      return machoLayout(b);
    case "wasm":
      return [wasmLayout(b)];
    default:
      return [];
  }
}

/** How many of these sections or segments list bytes past the end of the file. */
export function pastEnd(regions: readonly Region[], length: number): number {
  return regions.filter((x) => x.offset !== null && x.fileSize > 0 && x.offset + x.fileSize > length).length;
}

/** The entropy of every section with at least `min` bytes in the file, and how many were left out
 * because sections overlap: the bytes counted in all stay within budget(). */
export function sectionEntropy(
  b: Uint8Array,
  slices: readonly LayoutSlice[],
  min: number,
): { sections: { slice: LayoutSlice; section: Region; offset: number; entropy: number }[]; overlapping: number } {
  const sections: { slice: LayoutSlice; section: Region; offset: number; entropy: number }[] = [];
  let room = budget(b.length);
  let overlapping = 0;
  for (const slice of slices)
    for (const section of slice.sections) {
      const { offset, fileSize } = section;
      if (offset === null || fileSize < min || offset + fileSize > b.length) continue;
      if (fileSize > room) {
        overlapping++;
        continue;
      }
      room -= fileSize;
      const c = new Uint32Array(256);
      for (let i = offset; i < offset + fileSize; i++) c[b[i]!]!++;
      sections.push({ slice, section, offset, entropy: entropy(c, fileSize) });
    }
  return { sections, overlapping };
}

/** Shannon entropy of a byte histogram, in bits per byte (0 to 8). */
export function entropy(counts: Uint32Array, n: number): number {
  if (n === 0) return 0;
  let h = 0;
  for (let i = 0; i < 256; i++) {
    const c = counts[i]!;
    if (c === 0) continue;
    const p = c / n;
    h -= p * Math.log2(p);
  }
  return h;
}

/** A lookup of the range that holds a value, by binary search: the first one, in the order given,
 * where ranges overlap. `end` is exclusive. */
export function rangeFinder<N extends number | bigint, T extends { start: N; end: N }>(
  ranges: readonly T[],
): (v: N) => T | null {
  const points = [...new Set(ranges.flatMap((r) => (r.start < r.end ? [r.start, r.end] : [])))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  /** The index of the greatest point not above v, or -1. */
  const at = (v: N) => {
    let lo = -1;
    let hi = points.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (points[mid]! <= v) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  // owner[i] holds the values from points[i] up to points[i + 1]; next[i] leads to the first
  // interval from i on that has no owner yet, so each interval is given out once
  const owner: (T | null)[] = points.map(() => null);
  const next = Uint32Array.from({ length: points.length + 1 }, (_, i) => i);
  const free = (i: number) => {
    let j = i;
    while (next[j] !== j) {
      next[j] = next[next[j]!]!;
      j = next[j]!;
    }
    return j;
  };
  for (const r of ranges) {
    if (r.start >= r.end) continue;
    const end = at(r.end);
    for (let i = free(at(r.start)); i < end; i = free(i)) {
      owner[i] = r;
      next[i] = i + 1;
    }
  }
  return (v) => owner[at(v)] ?? null;
}

/** The file offset of an RVA in a PE, through the bytes its sections have in the file, or null. */
export function rvaToOffset(s: LayoutSlice): (rva: number) => number | null {
  const base = BigInt(s.imageBase ?? "0x0");
  const find = rangeFinder(
    s.sections.flatMap((x) => {
      if (x.addr === null || x.offset === null) return [];
      const start = Number(BigInt(x.addr) - base);
      return [{ start, end: start + x.fileSize, offset: x.offset }];
    }),
  );
  return (rva) => {
    const r = find(rva);
    return r && r.offset + (rva - r.start);
  };
}

/** True for a section that holds the addresses it lists. Two kinds of ELF section do not: one that is not loaded (no
 * SHF_ALLOC, so no `perms`), whose address is mostly 0, and .tbss (SHT_NOBITS with SHF_TLS), which each thread has its
 * own copy of: the next section may start at the same address. */
export const hasAddress = (x: Region): x is Region & { addr: string } =>
  x.addr !== null && x.perms !== null && !(x.kind === "SHT_NOBITS" && (x.flags & 0x400) !== 0);

/** The regions that load bytes from the file: its segments, or in a file without any its sections. */
const loads = (s: LayoutSlice) =>
  s.segments.length
    ? s.segments.filter((g) => g.kind === "PT_LOAD" || g.kind.startsWith("LC_SEGMENT"))
    : s.sections.filter(hasAddress);

type Placed = Region & { addr: string };

/** The kinds of Mach-O section that are filled with zeros when the program is loaded. Their segment can have bytes in the
 * file where they lie: a linker rounds __DATA up to whole pages. */
const ZERO_FILLED = new Set(["zerofill", "gb_zerofill", "thread_local_zerofill"]);

/** True for a section of this segment, by name: a Mach-O section names its segment, and the addresses it lists can be
 * those of another one, as in __DWARF of a Go program, which is not loaded. The one segment of an object file has no
 * name and holds every section. */
const isOf = (x: Region, g: Region) => x.segment === null || g.name === "" || g.name === x.segment;

/** The sections with addresses that are of a segment, in their order: the same list for every segment of one name. */
function sectionsOf(s: LayoutSlice): (g: Region) => readonly Placed[] {
  const all = s.sections.filter((x): x is Placed => hasAddress(x) && x.size > 0);
  const named = new Map<string, Placed[]>();
  for (const x of all) {
    if (x.segment === null) return () => all;
    const list = named.get(x.segment);
    if (list) list.push(x);
    else named.set(x.segment, [x]);
  }
  return (g) => (g.name === "" ? all : (named.get(g.name) ?? []));
}

/** Of these segments, those of which the file keeps only some sections, as a file with only the debug information of a
 * program does: a section that starts in the segment has its first byte elsewhere than the segment would put it, or has
 * none in the file where the segment would have one. Of an ELF file this is asked only when it holds the bytes of no
 * loaded section but its notes. */
function partlyKept(segments: readonly Region[], sections: ReturnType<typeof sectionsOf>): Set<Region> {
  /** The start of a section, and what to add to its addresses for their offsets, null when it has no bytes in the
   * file. All from index `since` up to this one have the same `shift`: the sections in a segment are compared with it
   * at once, however many segments hold them. */
  type Start = { at: bigint; shift: bigint | null; since: number };
  const sorted = new Map<readonly Placed[], Start[]>();
  const startsOf = (list: readonly Placed[]): Start[] => {
    const known = sorted.get(list);
    if (known) return known;
    const starts = list
      .filter((x) => !ZERO_FILLED.has(x.kind))
      .map((x): Start => {
        const at = BigInt(x.addr);
        return { at, shift: x.offset !== null && x.fileSize > 0 ? BigInt(x.offset) - at : null, since: 0 };
      })
      .sort((x, y) => (x.at < y.at ? -1 : x.at > y.at ? 1 : 0));
    starts.forEach((x, i) => {
      const before = starts[i - 1];
      x.since = before && before.shift === x.shift ? before.since : i;
    });
    sorted.set(list, starts);
    return starts;
  };
  return new Set(
    segments.filter((g) => {
      if (g.addr === null) return false;
      const starts = startsOf(sections(g));
      /** How many of them are below an address. */
      const below = (v: bigint) => {
        let lo = 0;
        let hi = starts.length;
        while (lo < hi) {
          const mid = (lo + hi) >>> 1;
          if (starts[mid]!.at < v) lo = mid + 1;
          else hi = mid;
        }
        return lo;
      };
      /** Whether those from one index up to another all have this shift. */
      const all = (from: number, to: number, shift: bigint | null) =>
        from === to || (starts[to - 1]!.shift === shift && starts[to - 1]!.since <= from);
      const at = BigInt(g.addr);
      const kept = below(at + BigInt(g.offset === null ? 0 : Math.min(g.size, g.fileSize)));
      const asPut = all(below(at), kept, BigInt(g.offset ?? 0) - at) && all(kept, below(at + BigInt(g.size)), null);
      return !asPut;
    }),
  );
}

/** A lookup, by binary search, of the first of these regions that has an address in as many bytes as `length` says. */
const regionFinder = (regions: readonly Region[], length: (x: Region) => number) =>
  rangeFinder(
    regions.flatMap((region) => {
      if (region.addr === null) return [];
      const start = BigInt(region.addr);
      return [{ start, end: start + BigInt(length(region)), region }];
    }),
  );

/** Where the addresses of a slice are: the region that loads one, and its offset in the file, null without bytes there.
 * The region's own place gives the offset, except in a segment of which the file keeps only some sections: there it is
 * that of the first section with bytes that has the address, which is given too. An ELF file has such segments only when
 * it holds the bytes of no loaded section, notes not counted: in any other a section header may name a copy of its
 * bytes, or .bss may lie before .data, and the program is still loaded as its segments say. */
function placeFinder(
  s: LayoutSlice,
): (addr: bigint) => { offset: number | null; region: Region; section: Region | null } | null {
  const regions = loads(s);
  const loading = regionFinder(regions, (g) => g.size);
  const sections = sectionsOf(s);
  // an ELF section names no segment, one of a Mach-O file always does
  const holds = (x: Region) => x.segment === null && hasAddress(x) && x.offset !== null && x.size > 0 && x.fileSize > 0;
  const program = s.sections.some((x) => holds(x) && x.kind !== "SHT_NOTE");
  const partly = s.segments.length && !program ? partlyKept(regions, sections) : new Set<Region>();
  const finders = new Map<readonly Region[], typeof loading>();
  for (const list of new Set([...partly].map(sections)))
    finders.set(
      list,
      regionFinder(list, (x) => (x.offset === null ? 0 : Math.min(x.size, x.fileSize))),
    );
  return (addr) => {
    const loaded = loading(addr);
    if (!loaded) return null;
    const { region } = loaded;
    const some = partly.has(region);
    const at = some ? finders.get(sections(region))!(addr) : loaded;
    const delta = at ? Number(addr - at.start) : 0;
    const offset = at && at.region.offset !== null && delta < at.region.fileSize ? at.region.offset + delta : null;
    return { offset, region, section: some && at ? at.region : null };
  };
}

/** The file offset an address maps to, the region that loads it, and the section of that region that has it. */
export function addressToOffset(
  s: LayoutSlice,
  addr: bigint,
): { offset: number | null; region: Region | null; section: Region | null } {
  const at = placeFinder(s)(addr);
  const region = at?.region ?? null;
  const has = (x: Region) =>
    hasAddress(x) && x.size > 0 && (region ? isOf(x, region) : x.segment === null) && within(addr, x.addr, x.size);
  return { offset: at?.offset ?? null, region, section: at?.section ?? s.sections.find(has) ?? null };
}

/** addressToOffset's offsets for many addresses of one slice. */
export function offsetFinder(s: LayoutSlice): (addr: bigint) => number | null {
  const find = placeFinder(s);
  return (addr) => find(addr)?.offset ?? null;
}

/** The section that holds an address, for many addresses of one slice, by binary search. */
export function sectionFinder(s: LayoutSlice): (addr: bigint) => { name: string; start: bigint; end: bigint } | null {
  return rangeFinder(
    s.sections.filter(hasAddress).map((x) => {
      const start = BigInt(x.addr);
      return { name: x.name, start, end: start + BigInt(x.size) };
    }),
  );
}

/** The address a file offset is loaded at: one that addressToOffset gives this offset for. In a file without segments it
 * can lie past the size of its section in memory, where a PE file's section is filled up to its alignment. */
export function offsetToAddress(
  s: LayoutSlice,
  offset: number,
): { addr: string | null; region: Region | null; section: Region | null } {
  const has = (x: Region) => x.offset !== null && offset >= x.offset && offset < x.offset + x.fileSize;
  const find = placeFinder(s);
  for (const x of s.segments.length ? [...loads(s), ...s.sections.filter(hasAddress)] : loads(s)) {
    if (x.addr === null || !has(x)) continue;
    const addr = BigInt(x.addr) + BigInt(offset - x.offset!);
    if (!s.segments.length) return { addr: hex(addr), region: x, section: s.sections.find(has) ?? null };
    const at = find(addr);
    if (at?.offset !== offset) continue;
    const { region } = at;
    const section = at.section ?? s.sections.find((y) => has(y) && isOf(y, region)) ?? null;
    return { addr: hex(addr), region, section };
  }
  return { addr: null, region: null, section: s.sections.find(has) ?? null };
}

/** True for an ELF object file (ET_REL): until it is linked every section starts at address 0, so an
 * address is an offset in one of them. */
export const isObjectFile = (b: Uint8Array, format: string): boolean =>
  format === "elf" && new Bytes(b, b[5] !== 2).u16(16) === 1;

/** The loaded sections of an object file that have an offset, those with code first. */
export function sectionsWith(s: LayoutSlice, at: bigint): Region[] {
  const found = s.sections.filter((x) => (x.flags & 2) !== 0 && at < BigInt(x.size));
  const code = (x: Region) => (x.flags & 4) !== 0;
  return [...found.filter(code), ...found.filter((x) => !code(x))];
}

function within(addr: bigint, start: string, size: number): boolean {
  const s = BigInt(start);
  return addr >= s && addr < s + BigInt(size);
}
