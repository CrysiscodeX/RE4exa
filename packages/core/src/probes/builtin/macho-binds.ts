// The names the loader (dyld) binds in a Mach-O file, from the tables it reads itself: two opcode streams
// of LC_DYLD_INFO and the import table of LC_DYLD_CHAINED_FIXUPS. Stripping a file leaves them as they
// are, but can drop from LC_SYMTAB a name that only data refers to. The layouts are Apple's:
// dyld_info_command and BIND_OPCODE_* in mach-o/loader.h, dyld_chained_fixups_header and
// dyld_chained_import* in mach-o/fixup-chains.h.

import { NATIVE_NAME_CAP, u8, u32 } from "../util.ts";
import { NAME_BYTES, type NativeBudget, type Unread } from "./elf.ts";

const LC_DYLD_CHAINED_FIXUPS = 0x80000034;
/** The opcode streams with imports, and where dyld_info_command has the offset and the size of each. The weak
 * bind stream, at 24, has none: weak binding comes after binding and changes a place only when two loaded
 * files define the name. Until then the place holds the file's own copy or what the bind stream gave it. */
const STREAMS = [
  ["bind", 16],
  ["lazy bind", 32],
] as const;
/** The size of an entry of the import table, by imports_format. */
const IMPORT_BYTES: Record<number, number> = { 1: 4, 2: 8, 3: 16 };

interface Names {
  count: number;
  names: string[];
  complete: boolean;
}

/** Takes the name at `o`, in a table that ends at `end`, which is bound from library `ordinal`: 1 and up are
 * the file's libraries; below 0 the loader looks in more than one file, or in the main program. False when
 * no more names are taken. */
type Take = (o: number, end: number, ordinal: number) => boolean;

/** Adds to the imports LC_SYMTAB gives the names that the tables of the load commands at `commands` bind from
 * another library. A name the file defines itself is not one when the file is where it is bound from, or
 * when the loader looks for it in every file, as it does for C++ templates and operators. `symtab` is
 * where LC_SYMTAB is, -1 without one. */
export function addBoundNames(
  b: Uint8Array,
  commands: readonly number[],
  slice: { le: boolean; is64: boolean; symtab: number; exports: Names; imports: Names },
  budget: NativeBudget,
  unread: Unread,
): Names {
  const { le, exports, imports } = slice;
  const names = new Set(imports.names);
  const anywhere = new Set<string>(); // bound from wherever they are found, and not among the exports
  let own: Set<string> | undefined;
  let cut = 0;
  let full = false;
  const take: Take = (o, end, ordinal) => {
    const name = budget.name(b, o, end);
    if (!name) return false; // parseThin reports it
    if (name.cut) cut++;
    const { text } = name;
    if (names.has(text)) return true;
    if (ordinal < 0) {
      own ??= new Set(exports.names);
      if (own.has(text)) return true;
    }
    const to = ordinal > 0 ? names : anywhere;
    if (to.size >= NATIVE_NAME_CAP && !to.has(text)) {
      full = true;
      return false;
    }
    to.add(text);
    return true;
  };

  const missing = (why: string) => unread.add(`imports may be missing: ${why}`, "imports");
  const chained = commands.filter((o) => u32(b, o, le) === LC_DYLD_CHAINED_FIXUPS);
  const info = commands.filter((o) => u32(b, o, le) !== LC_DYLD_CHAINED_FIXUPS);
  for (const [cmd, all, size] of [
    ["LC_DYLD_INFO", info, 48],
    ["LC_DYLD_CHAINED_FIXUPS", chained, 16],
  ] as const) {
    const o = all.at(-1);
    if (o === undefined) continue;
    if (all.length > 1) missing(`${all.length} ${cmd} commands, of which only the last was read`);
    if (u32(b, o + 4, le) < size) {
      missing(`${cmd} is shorter than its ${size} bytes and was not read`);
      continue;
    }
    if (all === chained) {
      const why = readChained(b, u32(b, o + 8, le), u32(b, o + 12, le), le, budget, take);
      if (why) missing(`the chained fixups ${why}`);
      continue;
    }
    for (const [stream, field] of STREAMS) {
      const why = readStream(b, u32(b, o + field, le), u32(b, o + field + 4, le), stream, budget, take);
      if (why) missing(`the ${stream} table ${why}`);
    }
  }
  if (cut)
    unread.add(`the names of ${cut} binds are cut: no end within ${NAME_BYTES} bytes or in their table`, "imports");

  if (anywhere.size && slice.symtab >= 0) dropDefined(b, slice.symtab, le, slice.is64, anywhere, budget);
  const known = exports.complete && exports.count === exports.names.length && budget.names > 0 && budget.entries > 0;
  let doubtful = 0;
  for (const name of anywhere) {
    if (names.has(name)) continue;
    if (!known) doubtful++;
    else if (names.size < NATIVE_NAME_CAP) names.add(name);
    else full = true;
  }
  if (doubtful)
    missing(`${doubtful} names are bound from any file that has them; whether this file does could not be read`);
  if (full) missing(`past ${NATIVE_NAME_CAP} names, what the loader binds was not read`);
  return {
    count: imports.count > imports.names.length ? imports.count : names.size,
    names: [...names].sort(),
    complete: !unread.lists.has("imports"),
  };
}

/** One opcode stream. Its opcodes set the library, the name and the place of the next bind, one at a time, so
 * a name is taken when it is first bound, not when it is set. Returns why the rest could not be read. */
function readStream(
  b: Uint8Array,
  start: number,
  size: number,
  stream: (typeof STREAMS)[number][0],
  budget: NativeBudget,
  take: Take,
): string | null {
  const end = start + size;
  if (size === 0) return null;
  if (end > b.length) return "runs past the end of the file and was not read";
  const stop = Math.min(end, start + budget.entries);
  let ordinal: number | null = null;
  let name = -1;
  let taken = 0; // of the name: 1 when it was taken as bound from a library, 2 as bound from anywhere
  let bad = "";
  let more = true;
  let p = start;
  let op = start;
  const leb = (): number => {
    let v = 0;
    for (let scale = 1; p < end && scale < 2 ** 70; scale *= 128) {
      const byte = b[p++]!;
      v += (byte & 0x7f) * scale;
      if (byte < 0x80) return v;
    }
    bad = "a number has no end within 10 bytes";
    return 0;
  };
  const bind = () => {
    if (name < 0) bad = "a bind has no name";
    else if (ordinal === null) bad = "a bind has no library";
    else if (ordinal !== 0) {
      const as = ordinal > 0 ? 1 : 2;
      if (!(taken & as)) more = take(name, end, ordinal);
      taken |= as;
    }
  };
  while (p < stop && more && !bad) {
    op = p;
    const byte = b[p++]!;
    const low = byte & 0x0f;
    switch (byte & 0xf0) {
      case 0x00: // DONE: in the lazy table, with one of its binds
        more = stream === "lazy bind";
        break;
      case 0x10: // SET_DYLIB_ORDINAL_IMM
        ordinal = low;
        break;
      case 0x20: // SET_DYLIB_ORDINAL_ULEB
        ordinal = leb();
        break;
      case 0x30: // SET_DYLIB_SPECIAL_IMM: 0, or the low bits of a negative number
        ordinal = low && low - 16;
        break;
      case 0x40: // SET_SYMBOL_TRAILING_FLAGS_IMM
        name = p;
        taken = 0;
        while (p < end && b[p] !== 0) p++;
        if (p++ === end) bad = "a name has no end";
        break;
      case 0x50: // SET_TYPE_IMM
        break;
      case 0x60: // SET_ADDEND_SLEB
      case 0x70: // SET_SEGMENT_AND_OFFSET_ULEB
      case 0x80: // ADD_ADDR_ULEB
        leb();
        break;
      case 0x90: // DO_BIND
      case 0xb0: // DO_BIND_ADD_ADDR_IMM_SCALED
        bind();
        break;
      case 0xa0: // DO_BIND_ADD_ADDR_ULEB
        bind();
        leb();
        break;
      case 0xc0: // DO_BIND_ULEB_TIMES_SKIPPING_ULEB
        if (leb() > 0) bind();
        leb();
        break;
      case 0xd0: // THREADED: SET_BIND_ORDINAL_TABLE_SIZE_ULEB or APPLY
        if (low === 0) leb();
        else if (low !== 1) bad = `unknown opcode 0x${byte.toString(16)}`;
        break;
      default:
        bad = `unknown opcode 0x${byte.toString(16)}`;
    }
  }
  budget.entries -= p - start;
  return bad && `could not be read past byte ${op - start} of ${size}: ${bad}`;
}

/** The import table of the chained fixups. Returns why it was not read, or not whole. */
function readChained(
  b: Uint8Array,
  start: number,
  size: number,
  le: boolean,
  budget: NativeBudget,
  take: Take,
): string | null {
  const end = start + size;
  if (size === 0 || budget.entries <= 0) return null;
  if (end > b.length) return "run past the end of the file and were not read";
  if (size < 28) return "were not read: their header is cut";
  const field = (o: number) => u32(b, start + o, le);
  const [version, imports, symbols] = [field(0), field(8), field(12)];
  const [count, format, packed] = [field(16), field(20), field(24)];
  if (version !== 0) return `were not read: their version, ${version}, is not known`;
  if (count === 0) return null;
  if (packed === 1) return "were not read: their names are compressed";
  if (packed !== 0) return `were not read: the format of their names, ${packed}, is not known`;
  const step = IMPORT_BYTES[format];
  if (!step) return `were not read: the format of their imports, ${format}, is not known`;
  if (imports + count * step > size || symbols > size)
    return "were not read: their import table or its names lie past their end";
  const pool = start + symbols;
  const taken = new Uint8Array(end - pool); // by where the name starts, as in readStream()
  let outside = 0;
  for (let i = 0; i < count; i++) {
    budget.entries -= step;
    if (budget.entries < 0) break; // parseThin reports it
    const e = start + imports + i * step;
    let ordinal: number;
    let name: number;
    if (format === 3) {
      // 64 bits: 16 for the library, 16 for a flag, 32 for the name
      ordinal = u32(b, le ? e : e + 4, le) & 0xffff;
      if (ordinal > 0xfff0) ordinal -= 0x10000;
      name = u32(b, le ? e + 4 : e, le);
    } else {
      // 32 bits: 8 for the library, 1 for a flag, 23 for the name
      const bits = u32(b, e, le);
      ordinal = bits & 0xff;
      if (ordinal > 0xf0) ordinal -= 0x100;
      name = bits >>> 9;
    }
    if (ordinal === 0) continue;
    if (name >= taken.length) {
      outside++;
      continue;
    }
    const as = ordinal > 0 ? 1 : 2;
    if (taken[name]! & as) continue;
    taken[name]! |= as;
    if (!take(pool + name, end, ordinal)) break;
  }
  return outside ? `have ${outside} imports with a name that lies outside them` : null;
}

/** Removes from `names` those LC_SYMTAB has at a place in this file. That can be a local symbol: what was hidden
 * from other files (a private external) is one after linking. */
function dropDefined(
  b: Uint8Array,
  cmd: number,
  le: boolean,
  is64: boolean,
  names: Set<string>,
  budget: NativeBudget,
): void {
  const symoff = u32(b, cmd + 8, le);
  const nsyms = u32(b, cmd + 12, le);
  const stroff = u32(b, cmd + 16, le);
  const strsize = u32(b, cmd + 20, le);
  const step = is64 ? 16 : 12;
  if (symoff + nsyms * step > b.length || stroff + strsize > b.length) return; // said when it was read
  for (let i = 0; i < nsyms && names.size; i++) {
    budget.entries -= step;
    if (budget.entries < 0) return;
    const e = symoff + i * step;
    const type = u8(b, e + 4);
    const kind = type & 0x0e;
    const strx = u32(b, e, le);
    if (type & 0xe0 || (kind !== 0x0e && kind !== 0x02) || strx >= strsize) continue; // not N_SECT, not N_ABS
    const name = budget.name(b, stroff + strx, stroff + strsize);
    if (!name) return;
    names.delete(name.text);
  }
}
