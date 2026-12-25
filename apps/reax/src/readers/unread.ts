// Tables that say where functions start and that the symbol reader does not read: the unwind tables of a
// Mach-O file, the compressed symbol table and ARM's unwind table of an ELF file, and Go's own function
// table. Where no table that is read lists a file's functions, the result names these and is partial. Which
// of them have an entry was checked with llvm-dwarfdump --eh-frame, llvm-objdump --unwind-info, readelf -u,
// and xz with llvm-nm. A PE file names no section after Go's table, and an ELF file need not: there Go's build
// information tells of it or, where there is none, as before Go 1.13, the table itself.
import { goBuildInfo, oldTable, ownTable } from "./go.ts";
import type { LayoutSlice, Region } from "./layout.ts";

/** What is said of such tables. `here`: they have bytes in this file, not only a header, as in a dSYM. */
function unreadTables(what: string, names: readonly string[], here: boolean, hold = "function starts"): string {
  const [s, have, were] = names.length > 1 ? ["s", "have", "were"] : ["", "has", "was"];
  const why = here ? `also ${have} ${hold} and ${were} not read` : `${have} no bytes in this file`;
  return `the ${what} table${s} (${names.join(", ")}) ${why}`;
}

/** Where a section is in the bytes of its slice, or null when it has none there. */
const placeOf = (s: LayoutSlice, x: Region) => (x.offset === null ? null : x.offset - s.base);

/** The unwind tables of a Mach-O file; an object file has the last instead of the first. */
const UNWIND = ["__unwind_info", "__eh_frame", "__compact_unwind"];

/** What to say of a Mach-O slice, whose bytes are `b`, when LC_FUNCTION_STARTS lists nothing: a note, or an
 * entry of `unread` when other tables list functions. `named` functions have a symbol. */
export function withoutStarts(
  b: Uint8Array,
  le: boolean,
  s: LayoutSlice,
  named: number,
  unread: string[],
  notes: string[],
): void {
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  // sections can overlap: over all of them, as many records are looked at as the slice has room for
  let room = Math.floor(b.length / 8);
  /** False for an .eh_frame that is read to its end and has no entry for a function, only CIEs. */
  const hasEntry = (at: number, size: number) => {
    const end = at + size;
    let o = at;
    while (o + 8 <= end) {
      if (room-- <= 0 || o + 8 > b.length) return true;
      const length = d.getUint32(o, le);
      if (length === 0) return false; // the end marker
      if (d.getUint32(o + 4, le) !== 0) return true; // a CIE has 0 there
      o += 4 + length;
    }
    return o > end;
  };
  const lists = (x: Region) => {
    const at = placeOf(s, x);
    return at !== null && (x.name !== "__eh_frame" || hasEntry(at, x.fileSize));
  };
  const tables = s.sections.filter((x) => UNWIND.includes(x.name) && x.size > 0);
  const some = (test: (x: Region) => boolean) => UNWIND.filter((n) => tables.some((x) => x.name === n && test(x)));
  const here = some(lists);
  const gone = some((x) => placeOf(s, x) === null);
  const why = "LC_FUNCTION_STARTS is absent or empty, so only functions with a symbol are listed, without sizes";
  if (here.length || gone.length)
    unread.push(
      [
        why,
        ...(here.length ? [unreadTables("unwind", here, true)] : []),
        ...(gone.length ? [unreadTables("unwind", gone, false)] : []),
      ].join("; "),
    );
  else notes.push(why);
  unread.push(...goTable(b, s, named));
}

/** What to say of two tables of an ELF file without .symtab: .gnu_debugdata, a symbol table compressed with xz
 * that names functions .dynsym does not, and in a file for 32-bit ARM its unwind table, .ARM.exidx. */
export function elfTables(s: LayoutSlice, arm: boolean): string[] {
  const say = (what: string, name: string, hold?: string) => {
    const x = s.sections.find((y) => y.name === name && y.size > 0);
    return x ? [unreadTables(what, [name], placeOf(s, x) !== null, hold)] : [];
  };
  return [...say("compressed symbol", ".gnu_debugdata", "function names"), ...(arm ? say("unwind", ".ARM.exidx") : [])];
}

/** The sections that hold Go's function table; the second is its name in position-independent ELF files
 * up to Go 1.25. */
const GO_TABLES = [".gopclntab", ".data.rel.ro.gopclntab", "__gopclntab"];
/** What the tables that inventory.go reads start with: those of Go 1.16 and later. */
const GO_VERSIONS = [0xfffffffa, 0xfffffff0, 0xfffffff1];

/** What to say of Go's function table in a file, whose bytes are `b`, when its header counts more than `named`
 * functions; nothing without such a table. In Mach-O `named` is how many functions have a symbol, which may be
 * all of them. An ELF file gets here only without .symtab, and how many dynamic symbols it has says nothing of
 * Go's functions, since a C library linked into it may export any number: there it is 0. */
export function goTable(b: Uint8Array, s: LayoutSlice, named: number): string[] {
  const x = s.sections.find((y) => GO_TABLES.includes(y.name));
  if (!x) return [];
  const at = placeOf(s, x);
  const text = unreadTables("Go function", [x.name], at !== null);
  if (at === null || at + 16 > b.length) return [text];
  // its header: the version, four bytes of which the last is a pointer's size, the number of functions
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const le = GO_VERSIONS.includes(d.getUint32(at, true));
  if (!le && !GO_VERSIONS.includes(d.getUint32(at, false))) return [text];
  const count = b[at + 7] === 8 ? Number(d.getBigUint64(at + 8, le)) : d.getUint32(at + 8, le);
  if (count <= named) return [];
  return [`${text} here: use inventory.go${s.base ? ", which reads the file's first slice" : ""}`];
}

/** The same for a stripped ELF file. The system's linker can put the table among other data (.data.rel.ro), as in
 * position-independent programs that Linux distributions build: then no section is named after it. */
export const goTableOfElf = (b: Uint8Array, s: LayoutSlice): string[] =>
  s.sections.some((y) => GO_TABLES.includes(y.name)) ? goTable(b, s, 0) : goTableUnnamed(b, s);

/** What to say of Go's function table in a file where no section is named after it, as in every PE file: a program whose
 * build information names a Go version has one. Without build information, which Go before 1.13 does not write and some
 * programs leave out, a table of Go 1.16 or later counts when the program's own module data points at it, since any other
 * may be data that the program carries, and else one of Go 1.2 to 1.15 is looked for. The unwind table that is read there
 * (.pdata or .eh_frame) need not list every function. inventory.go reads the table of Go 1.16 and later. */
export function goTableUnnamed(b: Uint8Array, s: LayoutSlice): string[] {
  const version = goBuildInfo(b, s)?.goVersion;
  const listed = version ? !/^go1\.(\d|1[0-5])(?!\d)/.test(version) : ownTable(b, s);
  if (!version && !listed && oldTable(b, s) === null) return [];
  return [`the Go function table also has function starts and was not read${listed ? " here: use inventory.go" : ""}`];
}
