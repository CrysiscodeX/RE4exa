// The answer key for what a Mach-O file imports (part of scripts/oracle.ts), from LLVM 18: the undefined
// symbols of llvm-nm, and what llvm-objdump --macho lists with --bind, --lazy-bind and --chained-fixups.
// What is bound from this image is not an import; what is bound from wherever the loader finds it is one
// unless llvm-nm or llvm-objdump --exports-trie shows that the file defines it. The weak bind table has no
// imports: weak binding comes after binding and changes a place only when two loaded files define the name
// (mach-o/loader.h, dyld_info_command). weakKey() shows what the other tables say of its names.
import { spawnSync } from "node:child_process";

/** The tables that name imports. */
export const BIND_TABLES = ["--bind", "--lazy-bind", "--chained-fixups"];

function llvm(tool: string, args: string[]): string {
  for (const bin of [`${tool}-18`, tool]) {
    const r = spawnSync(bin, args, { encoding: "utf8", maxBuffer: 1 << 28 });
    if (r.error) continue;
    if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")}: ${r.stderr.trim()}`);
    return r.stdout;
  }
  throw new Error(`${tool} (LLVM 18) is not installed`);
}

export interface Bound {
  /** LLVM's name of the library, or weak, flat-namespace, main-executable, this-image. */
  from: string;
  name: string;
}

const PLACE = "^\\S+ +\\S+ +0x[0-9A-F]+";
const ROW = {
  Bind: new RegExp(`${PLACE} \\S+ +-?\\d+ (.+?) +(\\S+)(?: \\(weak_import\\))?$`),
  "Lazy bind": new RegExp(`${PLACE} (.+?) +(\\S+)$`),
  "Weak bind": new RegExp(`${PLACE} \\S+ +-?\\d+ {3}(\\S+)$`),
};

/** What the tables bind, the weak bind table too. A line that is in none of the forms LLVM 18 prints is refused. */
export function boundRows(text: string): Bound[] {
  const out: Bound[] = [];
  let table: keyof typeof ROW | "fixups" | null = null;
  let declared = 0;
  let listed = 0;
  let from: string | null = null;
  for (const line of text.split("\n")) {
    const heading = /^(Bind|Lazy bind|Weak bind) table:$/.exec(line);
    if (heading) table = heading[1] as keyof typeof ROW;
    else if (/^chained fixups header /.test(line)) table = "fixups";
    else if (table === "fixups") {
      // LLVM 18 takes one bit of an import of this format for the name's offset
      if (/^ {2}imports_format += 3 /.test(line)) throw new Error("llvm-objdump: it misreads import format 3");
      const count = /^ {2}imports_count += (\d+)$/.exec(line);
      const library = /^ {2}lib_ordinal = -?\d+ \((.*)\)$/.exec(line);
      const name = /^ {2}name_offset = \d+ \((.*)\)$/.exec(line);
      if (count) declared = Number(count[1]);
      if (library) from = library[1]!;
      if (name && from === null) throw new Error("llvm-objdump: an import without a library");
      if (!name || from === null) continue;
      out.push({ from, name: name[1]! });
      listed++;
      from = null;
    } else if (!table) {
      if (line !== "" && !line.endsWith(":")) throw new Error(`llvm-objdump: unexpected line ${JSON.stringify(line)}`);
    } else if (line !== "" && !/^segment +section +address/.test(line)) {
      if (table === "Weak bind" && /^ +strong +\S+$/.test(line)) continue; // defined here for every file, not bound
      const row = ROW[table].exec(line);
      if (!row) throw new Error(`llvm-objdump: unexpected line ${JSON.stringify(line)}`);
      out.push(table === "Weak bind" ? { from: "weak", name: row[1]! } : { from: row[1]!, name: row[2]! });
    }
  }
  if (!table) throw new Error("llvm-objdump: no table");
  if (listed !== declared) throw new Error(`llvm-objdump: ${listed} chained imports of ${declared}`);
  return out;
}

/** LLVM's answers about a slice; `arch` is LLVM's name of it, null for a thin file. */
function ask(path: string, arch: string | null) {
  const of = arch ? [`--arch=${arch}`] : [];
  const nm = (which: string) =>
    llvm("llvm-nm", ["--format=just-symbols", which, ...of, path])
      .split("\n")
      .filter((l) => l !== "" && !/^\S.* \(for architecture \w+\):$/.test(l));
  const objdump = (...args: string[]) => llvm("llvm-objdump", ["--macho", ...args, ...of, path]);
  const exported = [...objdump("--exports-trie").matchAll(/^0x[0-9A-F]+ {2}(\S+)/gm)].map((m) => m[1]!);
  return { nm, objdump, exported };
}

/** The names a slice imports, sorted. */
export function importsKey(path: string, arch: string | null): string[] {
  const { nm, objdump, exported } = ask(path, arch);
  const own = new Set([...nm("--defined-only"), ...exported]);
  const names = new Set(nm("--undefined-only"));
  for (const { from, name } of boundRows(objdump(...BIND_TABLES))) {
    const anywhere = from === "weak" || from === "flat-namespace" || from === "main-executable";
    if (from !== "this-image" && !(anywhere && own.has(name))) names.add(name);
  }
  return [...names].sort();
}

/** Each name in the slice's weak bind table, with LLVM's other lists that have the name (llvm-nm, --exports-trie) or
 * its place (--rebase, --bind, --lazy-bind). */
export function weakKey(path: string, arch: string | null): Record<string, string[]> {
  const { nm, objdump, exported } = ask(path, arch);
  const rows = (table: string) =>
    [...objdump(table).matchAll(/^\S+ +\S+ +(0x[0-9A-F]+) .*?(\S+)$/gm)].map((m) => ({ place: m[1]!, name: m[2]! }));
  const lists: Record<string, Set<string>> = {
    "llvm-nm": new Set([...nm("--defined-only"), ...nm("--undefined-only")]),
    "--exports-trie": new Set(exported),
  };
  for (const table of ["--rebase", "--bind", "--lazy-bind"]) lists[table] = new Set(rows(table).map((x) => x.place));
  const out: Record<string, string[]> = {};
  for (const { place, name } of rows("--weak-bind").sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const have = Object.keys(lists).filter((l) => lists[l]!.has(name) || lists[l]!.has(place));
    out[name] = [...new Set([...(out[name] ?? []), ...have])];
  }
  return out;
}
