// macho.info: thin Mach-O (32/64-bit, either endianness) and fat/universal binaries; CPU types,
// file type, linked dylibs, LC_ID_DYLIB, LC_RPATH, code signature, encryption, build version,
// exported symbols (the dyld exports trie) and imported symbols (undefined externals in LC_SYMTAB, and
// what the loader's own tables bind).

import { isCoreError } from "../../errors.ts";
import type { Json } from "../../evidence/jcs.ts";
import { type AssayProbe, cstr, fail, NATIVE_NAME_CAP, toHex, u8, u32, u64, utf8 } from "../util.ts";
import { libFindings, NAME_BYTES, NATIVE_CAP, NativeBudget, type NativeList, pastCap, Unread } from "./elf.ts";
import { addBoundNames } from "./macho-binds.ts";

const CPU: Record<number, string> = {
  7: "x86",
  16777223: "x86_64",
  12: "arm",
  16777228: "arm64",
  33554444: "arm64_32",
  18: "ppc",
  16777234: "ppc64",
};
/** The CPU subtypes that are another kind of code with a name of its own (mach/machine.h). */
const CPU_KIND: Record<number, Record<number, string>> = { 16777228: { 2: "arm64e" }, 16777223: { 8: "x86_64h" } };

/** The high byte of a subtype holds flags, not the kind. */
const cpuName = (type: number, subtype: number): string =>
  CPU_KIND[type]?.[subtype & 0xffffff] ?? CPU[type] ?? `0x${type.toString(16)}`;

const FILETYPE: Record<number, string> = {
  1: "object",
  2: "execute",
  3: "fvmlib",
  4: "core",
  5: "preload",
  6: "dylib",
  7: "dylinker",
  8: "bundle",
  9: "dylib-stub",
  10: "dsym",
  11: "kext-bundle",
  12: "fileset",
  13: "gpu-execute",
  14: "gpu-dylib",
};
const DYLIB_CMDS: Record<number, string> = {
  12: "load",
  2147483672: "weak",
  2147483679: "reexport",
  32: "lazy",
  2147483683: "upward",
};
const PLATFORMS: Record<number, string> = {
  0: "unknown",
  1: "macos",
  2: "ios",
  3: "tvos",
  4: "watchos",
  5: "bridgeos",
  6: "maccatalyst",
  7: "ios-simulator",
  8: "tvos-simulator",
  9: "watchos-simulator",
  10: "driverkit",
  11: "visionos",
  12: "visionos-simulator",
  13: "firmware",
  14: "sepos",
  15: "macos-exclavecore",
  16: "macos-exclavekit",
  17: "ios-exclavecore",
  18: "ios-exclavekit",
  19: "tvos-exclavecore",
  20: "tvos-exclavekit",
  21: "watchos-exclavecore",
  22: "watchos-exclavekit",
  23: "visionos-exclavecore",
  24: "visionos-exclavekit",
  4294967295: "any",
};
/** The platform each LC_VERSION_MIN command is for. */
const MIN_VERSION: Record<number, string> = { 36: "macos", 37: "ios", 47: "tvos", 48: "watchos" };

export interface MachOSlice {
  cpu: string;
  bits: 32 | 64;
  endian: "little" | "big";
  filetype: string;
  dylibs: { name: string; kind: string; current: string; compat: string }[];
  id: string | null;
  rpaths: string[];
  codeSignature: boolean;
  encrypted: boolean;
  uuid: string | null;
  platform: string | null;
  minOs: string | null;
  markers: string[];
  /** From the exports trie (LC_DYLD_EXPORTS_TRIE or LC_DYLD_INFO); names without the leading "_"
   * kept as in the binary. count is how many were found, also past the names given. complete is
   * false when the list is short; cuts or notes says why. A slice without a trie names none, and count is
   * how many external symbols it defines. */
  exports: { count: number; names: string[]; complete: boolean };
  /** What the binary takes from its dylibs: undefined external symbols in LC_SYMTAB, and the names that
   * LC_DYLD_INFO or LC_DYLD_CHAINED_FIXUPS binds from another library. */
  imports: { count: number; names: string[]; complete: boolean };
  error?: string;
  /** What of this slice could not be read; absent when all was. */
  notes?: string[];
  /** The lists that were counted and are given up to a limit, or not at all, with how many the slice has; absent
   * when there is none. */
  cuts?: string[];
  /** The lists that hold less than the slice has; absent when each is whole. */
  incomplete?: NativeList[];
}

/** What cuts says of a slice without an exports trie (an object file, or a file older than the trie). */
export const withoutTrie = (defined: number): string =>
  `${defined} external symbols are defined, but without an exports trie are not listed`;

/** Most export or import names kept per slice. */
export const MACHO_NAME_CAP = NATIVE_NAME_CAP;

function uleb(b: Uint8Array, o: number, end: number): { v: number; next: number } {
  let v = 0;
  let shift = 0;
  let p = o;
  while (p < end) {
    const byte = u8(b, p++);
    v += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return { v, next: p };
    shift += 7;
    if (shift > 63) break;
  }
  return fail("Mach-O: bad ULEB128 in the exports trie");
}

/** `n` bytes at `o` as text with one character for each. */
const bytesText = (b: Uint8Array, o: number, n: number) =>
  Buffer.from(b.buffer, b.byteOffset + o, n).toString("latin1");

/** The name that bytesText's characters spell. Of a name that is cut, the first bytes of a character
 * whose end is missing are left out. */
function nameOf(text: string, cut: boolean): string {
  const b = Buffer.from(text, "latin1");
  return cut ? new TextDecoder().decode(b, { stream: true }) : utf8(b);
}

/** Walk the exports trie: each node has terminal info, then edges (label, child offset). The names
 * share their prefixes, so together they can be far larger than the trie: they are charged to the
 * budget, and the walk stops when it is spent. Whatever leaves the list short is in `unread`, but
 * for the budget, which parseThin reports. */
export function readExportsTrie(
  b: Uint8Array,
  start: number,
  size: number,
  cap = MACHO_NAME_CAP,
  budget = new NativeBudget(b.length),
  unread = new Unread(),
): MachOSlice["exports"] {
  const end = start + size;
  if (size === 0) return { count: 0, names: [], complete: true };
  if (end > b.length) {
    unread.add("the exports trie runs past the end of the file and was not read", "exports");
    return { count: 0, names: [], complete: false };
  }
  const names: string[] = [];
  const seen = new Uint8Array(size); // by offset: 1 for a node already read
  // a prefix has one character for each byte (bytesText): an edge can end inside a UTF-8 character
  const stack: { off: number; prefix: string; long: boolean }[] = [{ off: 0, prefix: "", long: false }];
  let count = 0;
  let bad = 0;
  let cut = 0; // names longer than NAME_BYTES: they are listed up to there
  while (stack.length) {
    const { off, prefix, long } = stack.pop()!;
    if (budget.names <= 0 || budget.entries <= 0) {
      unread.lists.add("exports");
      break;
    }
    if (off >= size || seen[off]) {
      bad++;
      continue;
    }
    seen[off] = 1;
    let p = start + off;
    const term = uleb(b, p, end);
    p = term.next;
    if (term.v > 0) {
      budget.names -= prefix.length;
      count++;
      if (budget.names < 0) unread.lists.add("exports");
      else if (names.length < cap) {
        names.push(nameOf(prefix, long));
        if (long) cut++;
      }
      p += term.v;
    }
    if (p >= end) {
      bad++; // a node ends with its number of edges, even when it has none
      continue;
    }
    const children = u8(b, p++);
    for (let i = 0; i < children; i++) {
      let q = p;
      while (q < end && b[q] !== 0) q++;
      budget.entries -= q - p + 1; // a node can start inside another's label, so what each reads is charged
      if (q >= end) {
        bad++;
        break;
      }
      const room = NAME_BYTES - prefix.length;
      // past the cap the names are only counted
      const label = names.length < cap ? bytesText(b, p, Math.min(q - p, room)) : "";
      const child = uleb(b, q + 1, end);
      stack.push({ off: child.v, prefix: prefix + label, long: long || q - p > room });
      p = child.next;
    }
  }
  if (bad) unread.add(`exports may be missing: ${bad} nodes of the exports trie could not be read`, "exports");
  if (cut) unread.add(`the names of ${cut} exports are cut: they are longer than ${NAME_BYTES} bytes`, "exports");
  if (names.length === cap && count > cap)
    unread.cut(`${count} exports, of which the first ${cap} are listed`, "exports");
  names.sort();
  return { count, names, complete: !unread.lists.has("exports") };
}

/** Undefined external symbols from LC_SYMTAB: nlist entries of type N_UNDF or N_PBUD (undefined, in
 * a prebound file) with N_EXT, not stabs. `defined` counts the external symbols the file defines,
 * among them the common ones: N_UNDF with a value, which is the size. */
function readUndefinedSymbols(
  b: Uint8Array,
  cmd: number,
  le: boolean,
  is64: boolean,
  budget: NativeBudget,
  unread: Unread,
): MachOSlice["imports"] & { defined: number } {
  const symoff = u32(b, cmd + 8, le);
  const nsyms = u32(b, cmd + 12, le);
  const stroff = u32(b, cmd + 16, le);
  const strsize = u32(b, cmd + 20, le);
  const step = is64 ? 16 : 12;
  if (symoff + nsyms * step > b.length || stroff + strsize > b.length) {
    unread.add("the symbol table runs past the end of the file: imports could not be read", "imports");
    return { count: 0, names: [], complete: false, defined: 0 };
  }
  const names: string[] = [];
  let count = 0;
  let defined = 0;
  let noName = 0;
  let cut = 0;
  for (let i = 0; i < nsyms; i++) {
    budget.entries -= step;
    if (budget.entries < 0) break; // parseThin reports it
    const e = symoff + i * step;
    const type = u8(b, e + 4);
    if (type & 0xe0 || !(type & 0x01)) continue;
    const kind = type & 0x0e;
    const common = kind === 0 && (u32(b, e + 8, le) !== 0 || (is64 && u32(b, e + 12, le) !== 0));
    if (common || (kind !== 0 && kind !== 0x0c)) {
      if (!(type & 0x10)) defined++; // but for N_PEXT, which other files do not see
      continue;
    }
    const strx = u32(b, e, le);
    if (strx >= strsize) {
      noName++;
      continue;
    }
    count++;
    if (names.length >= MACHO_NAME_CAP) continue;
    const name = budget.name(b, stroff + strx, stroff + strsize);
    if (!name) break;
    if (name.cut) cut++;
    names.push(name.text);
  }
  if (noName) unread.add(`${noName} imports have a name outside the string table and are not listed`, "imports");
  if (cut)
    unread.add(
      `the names of ${cut} imports are cut: no end within ${NAME_BYTES} bytes or in the string table`,
      "imports",
    );
  if (names.length === MACHO_NAME_CAP && count > MACHO_NAME_CAP)
    unread.cut(`${count} imports, of which the first ${MACHO_NAME_CAP} are listed`, "imports");
  names.sort();
  return { count, names, complete: !unread.lists.has("imports"), defined };
}

export interface MachOInfo {
  fat: boolean;
  slices: MachOSlice[];
}

function ver(v: number): string {
  return `${Math.floor(v / 65536)}.${(v >> 8) & 0xff}.${v & 0xff}`;
}

export function parseThin(b: Uint8Array, budget = new NativeBudget(b.length)): MachOSlice {
  const m = u32(b, 0, false);
  let le: boolean;
  let is64: boolean;
  if (m === 0xfeedface) [le, is64] = [false, false];
  else if (m === 0xcefaedfe) [le, is64] = [true, false];
  else if (m === 0xfeedfacf) [le, is64] = [false, true];
  else if (m === 0xcffaedfe) [le, is64] = [true, true];
  else return fail("not a Mach-O file");
  const cputype = u32(b, 4, le);
  const filetype = u32(b, 12, le);
  const ncmds = u32(b, 16, le);
  const sizeofcmds = u32(b, 20, le);
  const hdr = is64 ? 32 : 28;
  const end = hdr + sizeofcmds;
  if (end > b.length) fail("Mach-O: load commands past end");
  const out: MachOSlice = {
    cpu: cpuName(cputype, u32(b, 8, le)),
    bits: is64 ? 64 : 32,
    endian: le ? "little" : "big",
    filetype: FILETYPE[filetype] ?? `${filetype}`,
    dylibs: [],
    id: null,
    rpaths: [],
    codeSignature: false,
    encrypted: false,
    uuid: null,
    platform: null,
    minOs: null,
    markers: [],
    exports: { count: 0, names: [], complete: true },
    imports: { count: 0, names: [], complete: true },
  };
  const markers = new Set<string>();
  const unread = new Unread();
  let cutNames = 0;
  let noSection = 0;
  let trie: { at: number; size: number } | null = null;
  let tries = 0;
  let symtab = -1;
  let symtabs = 0;
  const binds: number[] = []; // the commands that lead to what the loader binds
  let o = hdr;
  // every command takes at least 8 of sizeofcmds, so the file bounds this loop; slices that share
  // their commands are bounded by the budget
  for (let i = 0; i < ncmds; i++) {
    if (o + 8 > end) fail("Mach-O: load command past sizeofcmds");
    const cmd = u32(b, o, le);
    const size = u32(b, o + 4, le);
    if (size < 8 || o + size > end) fail("Mach-O: bad load command size", { cmd, size });
    budget.entries -= size;
    if (budget.entries < 0) {
      unread.add(`library names may be missing: ${ncmds} load commands, of which the first ${i} were read`, "links");
      unread.lists.add("exports").add("imports");
      break;
    }
    const str = (rel: number) => {
      const s = budget.name(b, o + u32(b, o + rel, le), o + size);
      if (!s || s.cut) cutNames++;
      return s?.text ?? "";
    };
    const kind = DYLIB_CMDS[cmd];
    if (kind) {
      out.dylibs.push({ name: str(8), kind, current: ver(u32(b, o + 16, le)), compat: ver(u32(b, o + 20, le)) });
    } else if (cmd === 0xd) out.id = str(8);
    else if (cmd === 0x8000001c) out.rpaths.push(str(8));
    else if (cmd === 0x1d) out.codeSignature = true;
    else if (cmd === 0x21 || cmd === 0x2c) out.encrypted = u32(b, o + 16, le) !== 0;
    else if (cmd === 0x1b) out.uuid = toHex(b.subarray(o + 8, o + 24));
    else if (cmd === 0x80000033 || cmd === 0x22 || cmd === 0x80000022) {
      const at = o + (cmd === 0x80000033 ? 8 : 40);
      const t = { at: u32(b, at, le), size: u32(b, at + 4, le) };
      if (t.size > 0) tries++;
      if (t.size > 0 || !trie) trie = t;
      if (cmd !== 0x80000033) binds.push(o);
    } else if (cmd === 0x80000034) binds.push(o);
    else if (cmd === 0x2) {
      symtab = o;
      symtabs++;
    } else if (cmd === 0x32) {
      out.platform = PLATFORMS[u32(b, o + 8, le)] ?? `${u32(b, o + 8, le)}`;
      out.minOs = ver(u32(b, o + 12, le));
    } else if (MIN_VERSION[cmd]) {
      out.platform = MIN_VERSION[cmd]!;
      out.minOs = ver(u32(b, o + 8, le));
    } else if (cmd === 0x19 || cmd === 0x1) {
      const nsects = u32(b, o + (cmd === 0x19 ? 64 : 48), le);
      const first = o + (cmd === 0x19 ? 72 : 56);
      const step = cmd === 0x19 ? 80 : 68;
      for (let s = 0; s < nsects; s++) {
        const so = first + s * step;
        if (so + 16 > o + size) {
          noSection += nsects - s;
          break;
        }
        const name = cstr(b, so, 16, so + 16);
        if (name === "__go_buildinfo") markers.add("go-buildinfo");
        if (name.startsWith("__swift5_")) markers.add("swift");
        if (name === ".dep-v0") markers.add("rust-cargo-auditable");
      }
    }
    o += size;
  }
  out.markers = [...markers].sort();
  if (cutNames) unread.add(`${cutNames} library names or paths are cut to ${NAME_BYTES} bytes or missing`, "links");
  if (noSection) unread.add(`${noSection} sections could not be read: they lie outside their load command`);
  if (tries > 1) unread.add(`${tries} exports tries, of which only the last was read`, "exports");
  if (symtabs > 1) unread.add(`${symtabs} symbol tables, of which only the last was read`, "imports");
  if (trie) out.exports = readExportsTrie(b, trie.at, trie.size, MACHO_NAME_CAP, budget, unread);
  let defined = 0;
  if (symtab >= 0) {
    const { defined: found, ...imports } = readUndefinedSymbols(b, symtab, le, is64, budget, unread);
    out.imports = imports;
    defined = found;
  }
  if (binds.length)
    out.imports = addBoundNames(
      b,
      binds,
      { le, is64, symtab, exports: out.exports, imports: out.imports },
      budget,
      unread,
    );
  // only now: addBoundNames takes a count without its names for a trie that was cut
  if (!trie && defined) {
    out.exports.count = defined;
    unread.cut(withoutTrie(defined), "exports");
  }
  if (budget.names <= 0 || budget.entries <= 0)
    unread.add(
      "export and import names stop here: with the ones before, they are larger than the file plus 16 MiB",
      "exports",
      "imports",
    );
  out.exports.complete = !unread.lists.has("exports");
  out.imports.complete = !unread.lists.has("imports");
  if (unread.notes.length) out.notes = unread.notes;
  return { ...out, ...unread.incomplete() };
}

export function parseMachO(b: Uint8Array): MachOInfo {
  const m = u32(b, 0, false);
  if (m !== 0xcafebabe && m !== 0xcafebabf) return { fat: false, slices: [parseThin(b)] };
  const fat64 = m === 0xcafebabf;
  const n = u32(b, 4, false);
  if (n === 0 || n > 64) fail("Mach-O fat: implausible architecture count", { n });
  const slices: MachOSlice[] = [];
  const budget = new NativeBudget(b.length); // one for all: slices can overlap
  for (let i = 0; i < n; i++) {
    const o = 8 + i * (fat64 ? 32 : 20);
    const off = fat64 ? u64(b, o + 8, false) : u32(b, o + 8, false);
    const size = fat64 ? u64(b, o + 16, false) : u32(b, o + 12, false);
    const unread = () => emptySlice(u32(b, o, false), u32(b, o + 4, false));
    if (off + size > b.length || size < 28) {
      slices.push({ ...unread(), error: "slice runs past the end of the file" });
      continue;
    }
    try {
      slices.push(parseThin(b.subarray(off, off + size), budget));
    } catch (e) {
      if (!isCoreError(e)) throw e;
      slices.push({ ...unread(), error: String(e.detail?.reason ?? e.message) });
    }
  }
  return { fat: true, slices };
}

/** A slice that cannot be read, named by the universal file's table. */
function emptySlice(cpu: number, subtype: number): MachOSlice {
  return {
    cpu: cpuName(cpu, subtype),
    bits: cpu & 0x01000000 ? 64 : 32,
    endian: "little",
    filetype: "unknown",
    dylibs: [],
    id: null,
    rpaths: [],
    codeSignature: false,
    encrypted: false,
    uuid: null,
    platform: null,
    minOs: null,
    markers: [],
    exports: { count: 0, names: [], complete: false },
    imports: { count: 0, names: [], complete: false },
  };
}

export const machoInfo: AssayProbe = {
  id: "macho.info",
  // 4: common symbols are not imports, names that only the loader's bind tables have are; every file type and platform has
  // its name, arm64e and x86_64h slices are named so; an export's name is put together from the bytes of its labels
  version: "4",
  predicate: "macho.info",
  summary: "Mach-O CPU types (thin and fat), file type, LC_LOAD_DYLIB/LC_ID_DYLIB, LC_RPATH, code signature",
  appliesTo: (i) => i.format === "macho" || i.format === "macho-fat",
  platforms: ["linux", "darwin", "win32"],
  cost: "cheap",
  confidence: "observed",
  sweep: ["each"],
  async run(ctx) {
    const b = await ctx.read(undefined, NATIVE_CAP);
    const info = parseMachO(b);
    const broken = info.slices.filter((s) => s.error);
    return {
      result: info as unknown as Json,
      findings: libFindings(info.slices.flatMap((s) => s.dylibs.map((d) => d.name))),
      limitations: [
        "the code signature is detected, not validated",
        "dlopen at run time is not in the load commands",
        ...broken.map((s) => `slice ${s.cpu}: ${s.error}`),
        ...info.slices.flatMap((s) => [...(s.notes ?? []), ...(s.cuts ?? [])].map((n) => `slice ${s.cpu}: ${n}`)),
        ...pastCap(ctx.subject.size),
      ],
    };
  },
};
