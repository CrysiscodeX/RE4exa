// The symbols, procedures and entry-point answer keys (part of scripts/oracle.ts), from LLVM 18:
// - ELF: llvm-nm --format=sysv (.symtab) and llvm-nm -D --format=sysv (.dynsym, with versions);
//   llvm-dwarfdump --eh-frame for each FDE's range; llvm-readobj --file-headers for the entry;
// - Mach-O: llvm-nm -n per architecture; llvm-objdump --macho --private-headers for LC_MAIN;
// - PE: llvm-readobj --coff-exports, --coff-imports and --unwind (.pdata), --file-headers; for the TLS
//   callbacks --coff-tls-directory, which says where their list is, and llvm-objdump -s, its bytes;
// - wasm: llvm-readobj --symbols and llvm-nm.
// The keys of the fixtures about functions (bench/oracle/functions.json): objectKey, for an ELF object
// file, from GNU readelf (binutils) -SW and -Ws; chainedKey, for x64 .pdata with chained entries, from
// llvm-readobj --unwind; exportsKey, for a wasm module's functions, from llvm-nm.
// The key of the universal object file (bench/oracle/slices.json): slicesKey, from llvm-lipo, llvm-nm and
// llvm-objdump.
import { spawnSync } from "node:child_process";

function llvm(tool: string, args: string[]): string {
  for (const bin of [`${tool}-18`, tool]) {
    const r = spawnSync(bin, args, { encoding: "latin1", maxBuffer: 1 << 28 });
    if (r.error) continue;
    if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")}: ${r.stderr.trim()}`);
    return r.stdout;
  }
  throw new Error(`${tool} (LLVM 18) is not installed`);
}

const hex = (s: string) => `0x${BigInt(`0x${s}`).toString(16)}`;

/** llvm-nm --format=sysv rows: name, value, class letter, type, size, section. */
function sysv(out: string) {
  return out
    .split("\n")
    .filter((l) => l.includes("|"))
    .map((l) => l.split("|").map((x) => x.trim()))
    .filter((f) => f[0] !== "Name" && f.length >= 7)
    .map(([name, value, cls, type, size, , section]) => ({
      name: name!,
      addr: value ? hex(value) : null,
      cls: cls!,
      type: type!,
      size: size ? Number(BigInt(`0x${size}`)) : null,
      section: section!,
    }));
}

/** llvm-nm (bsd format) rows: value (or null when undefined), class letter, name. */
function bsd(out: string) {
  const rows: { addr: string | null; cls: string; name: string }[] = [];
  for (const l of out.split("\n")) {
    const m = /^([0-9a-f]+)? +([A-Za-z?-]) (.*)$/.exec(l);
    if (m) rows.push({ addr: m[1] ? hex(m[1]) : null, cls: m[2]!, name: m[3]! });
  }
  return rows;
}

/** Each `<kind> {` block's direct fields (as in oracle-layout.ts); repeated keys are collected. */
function blocks(text: string, kind: string): Record<string, string[]>[] {
  const lines = text.split("\n");
  const out: Record<string, string[]>[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = new RegExp(`^( *)${kind} \\{$`).exec(lines[i]!);
    if (!m) continue;
    const indent = m[1]!.length;
    const f: Record<string, string[]> = {};
    let j = i + 1;
    for (; j < lines.length && lines[j] !== `${" ".repeat(indent)}}`; j++) {
      const kv = /^ *([A-Za-z0-9]+): (.*)$/.exec(lines[j]!);
      if (kv && lines[j]!.length - lines[j]!.trimStart().length === indent + 2) {
        f[kv[1]!] ??= [];
        f[kv[1]!]!.push(kv[2]!.trim());
      }
    }
    out.push(f);
    i = j;
  }
  return out;
}

/** The addresses of a 64-bit PE's TLS callbacks, up to the 0 that ends their list. */
function tlsCallbacks(path: string): string[] {
  const at = /AddressOfCallBacks: (0x[0-9A-Fa-f]+)/.exec(llvm("llvm-readobj", ["--coff-tls-directory", path]))?.[1];
  if (!at || BigInt(at) === 0n) return [];
  // each line has the address of 16 bytes, the bytes in groups of 4, and their text
  const lines = new Map<bigint, string>();
  for (const [, a, bytes] of llvm("llvm-objdump", ["-s", path]).matchAll(/^ ([0-9a-f]+) ((?:[0-9a-f]+ ){4}) /gm))
    lines.set(BigInt(`0x${a}`), bytes!.replaceAll(" ", ""));
  const out: string[] = [];
  for (let a = BigInt(at); ; a += 8n) {
    const from = Number(a % 16n) * 2;
    const word = Buffer.from(lines.get(a - (a % 16n))!.slice(from, from + 16), "hex").readBigUInt64LE();
    if (word === 0n) return out;
    out.push(`0x${word.toString(16)}`);
  }
}

/** The sections and symbols of an ELF object file, as GNU readelf prints them. Every line of both
 * tables must parse, and there must be as many as readelf's own headings say. */
export function objectKey(path: string) {
  const readelf = (flag: string): string => {
    const r = spawnSync("readelf", [flag, path], {
      encoding: "latin1",
      maxBuffer: 1 << 28,
      env: { ...process.env, LC_ALL: "C" },
    });
    if (r.error || r.status !== 0) throw new Error(`readelf ${flag} ${path}: ${r.error?.message ?? r.stderr}`);
    return r.stdout;
  };
  const headers = readelf("-SW");
  const sections = [
    ...headers.matchAll(
      /^ {2}\[ *(\d+)\] (\S*) +([A-Z][A-Z0-9_]*) +[0-9a-f]+ ([0-9a-f]+) ([0-9a-f]+) [0-9a-f]+ +([A-Za-z]*) +\d+ +\d+ +\d+$/gm,
    ),
  ].map((m) => ({
    index: Number(m[1]),
    name: m[2]!,
    type: m[3]!,
    offset: Number.parseInt(m[4]!, 16),
    size: Number.parseInt(m[5]!, 16),
    flags: m[6]!,
  }));
  const nsec = Number(/^There are (\d+) section headers/m.exec(headers)?.[1]);
  if (sections.length !== nsec) throw new Error(`readelf -SW: ${sections.length} of ${nsec} sections parsed`);
  const table = readelf("-Ws");
  const symbols = [
    ...table.matchAll(/^ *\d+: ([0-9a-f]+) +(\d+) ([A-Z]+) +([A-Z]+) +[A-Z]+ +(\d+|[A-Z]+) (.*)$/gm),
  ].map((m) => ({
    name: m[6]!,
    value: `0x${BigInt(`0x${m[1]}`).toString(16)}`,
    size: Number(m[2]),
    type: m[3]!,
    bind: m[4]!,
    /** The section's index, or readelf's word for a symbol in none (UND, ABS, COM). */
    section: /^\d+$/.test(m[5]!) ? Number(m[5]) : m[5]!,
  }));
  const nsym = [...table.matchAll(/^Symbol table '\S+' contains (\d+) entr/gm)].reduce((n, m) => n + Number(m[1]), 0);
  if (symbols.length !== nsym) throw new Error(`readelf -Ws: ${symbols.length} of ${nsym} symbols parsed`);
  return { sections, symbols };
}

/** Every .pdata entry of an x64 PE, with the start of the entry its unwind data is chained to, and
 * the exports. */
export function chainedKey(path: string) {
  const address = (s: string | undefined) => `0x${BigInt(/\((0x[0-9A-F]+)\)/.exec(s ?? "")![1]!).toString(16)}`;
  const base = BigInt(/ImageBase: (0x[0-9A-Fa-f]+)/.exec(llvm("llvm-readobj", ["--file-headers", path]))![1]!);
  const entries = llvm("llvm-readobj", ["--unwind", path])
    .split("RuntimeFunction {")
    .slice(1)
    .map((x) => {
      const [own, chained] = x.split("Chained {");
      const field = (text: string | undefined, name: string) => new RegExp(`${name}: (.*)`).exec(text ?? "")?.[1];
      return {
        begin: address(field(own, "StartAddress")),
        end: address(field(own, "EndAddress")),
        chainedTo: chained ? address(field(chained, "StartAddress")) : null,
      };
    });
  const exports = blocks(llvm("llvm-readobj", ["--coff-exports", path]), "Export").map((b) => ({
    name: b.Name![0]!,
    addr: `0x${(base + BigInt(b.RVA![0]!)).toString(16)}`,
  }));
  return { entries, exports };
}

/** The functions llvm-nm lists in a wasm module: every export's name, at the function's address. */
export const exportsKey = (path: string) => ({ nm: bsd(llvm("llvm-nm", ["-p", path])) });

/** Each slice of a universal file by the name llvm-lipo gives it: where it lies, and what llvm-nm and llvm-objdump
 * say when they are asked for that name. */
export function slicesKey(path: string) {
  const archs = llvm("llvm-lipo", ["-archs", path]).trim().split(/\s+/);
  const table = llvm("llvm-objdump", ["--macho", "--universal-headers", path]);
  const places = [...table.matchAll(/^ {4}offset (\d+)\n {4}size (\d+)$/gm)].map((m) => [Number(m[1]), Number(m[2])]);
  if (places.length !== archs.length) throw new Error(`${path}: ${archs.length} names and ${places.length} places`);
  return archs.map((arch, i) => {
    const dump = (what: string) => llvm("llvm-objdump", ["--macho", `--arch=${arch}`, what, path]);
    const header = /^MH_MAGIC\S* +(\S+) +(\S+) +(0x\S+) +(\S+) /m.exec(dump("--private-header"));
    if (!header) throw new Error(`${path}: llvm-objdump shows no header for ${arch}`);
    return {
      arch,
      offset: places[i]![0]!,
      size: places[i]![1]!,
      /** cputype, cpusubtype and filetype in llvm-objdump's words. */
      header: { cpu: header[1]!, subtype: header[2]!, filetype: header[4]! },
      sections: [...dump("--section-headers").matchAll(/^ +\d+ (\S+) +([0-9a-f]+) ([0-9a-f]+)/gm)].map((m) => ({
        name: m[1]!,
        size: Number.parseInt(m[2]!, 16),
        addr: hex(m[3]!),
      })),
      nm: bsd(llvm("llvm-nm", ["-arch", arch, "-n", path])),
    };
  });
}

const LLVM_ARCH: Record<string, string> = { aarch64: "arm64", x86_64: "x86_64", x86: "i386" };

export function symbolsKey(path: string, format: string, arches: string[]) {
  if (format === "elf") {
    let symtab: ReturnType<typeof sysv> = [];
    try {
      symtab = sysv(llvm("llvm-nm", ["--format=sysv", path]));
    } catch {
      // "no symbols": a stripped file
    }
    const dynsym = sysv(llvm("llvm-nm", ["-D", "--format=sysv", path]));
    const fdes = [
      ...llvm("llvm-dwarfdump", ["--eh-frame", path]).matchAll(/FDE cie=[0-9a-f]+ pc=([0-9a-f]+)\.\.\.([0-9a-f]+)/g),
    ].map((m) => ({ addr: hex(m[1]!), size: Number(BigInt(`0x${m[2]}`) - BigInt(`0x${m[1]}`)) }));
    const entry = /^\s*Entry: (0x[0-9A-Fa-f]+)$/m.exec(llvm("llvm-readobj", ["--file-headers", path]))?.[1];
    return { slices: [{ symtab, dynsym, fdes, entry: entry && BigInt(entry) ? hex(entry.slice(2)) : null }] };
  }
  if (format === "macho" || format === "macho-fat") {
    const headers = llvm("llvm-objdump", [
      "--macho",
      "--private-headers",
      ...(format === "macho-fat" ? ["--arch=all"] : []),
      path,
    ]);
    const entryoffs = [...headers.matchAll(/cmd LC_MAIN\n.*\n\s*entryoff (\d+)/g)].map((m) => Number(m[1]));
    return {
      slices: arches.map((a, i) => ({
        nm: bsd(llvm("llvm-nm", ["-n", ...(format === "macho-fat" ? [`--arch=${LLVM_ARCH[a] ?? a}`] : []), path])),
        entryoff: entryoffs[i] ?? null,
      })),
    };
  }
  if (format === "pe") {
    const exportsOut = llvm("llvm-readobj", ["--coff-exports", path]);
    const importsOut = llvm("llvm-readobj", ["--coff-imports", path]);
    const unwind = llvm("llvm-readobj", ["--unwind", path]);
    const head = llvm("llvm-readobj", ["--file-headers", path]);
    const base = BigInt(/ImageBase: (0x[0-9A-Fa-f]+)/.exec(head)![1]!);
    const ep = BigInt(/AddressOfEntryPoint: (0x[0-9A-Fa-f]+)/.exec(head)![1]!);
    const imports = [...blocks(importsOut, "Import"), ...blocks(importsOut, "DelayImport")].flatMap((b) =>
      (b.Symbol ?? []).map((s) => ({ dll: b.Name![0]!, name: s.replace(/ \(\d+\)$/, "") })),
    );
    return {
      slices: [
        {
          exports: blocks(exportsOut, "Export").map((b) => ({
            name: b.Name?.[0] ?? null,
            ordinal: Number(b.Ordinal![0]),
            rva: `0x${BigInt(b.RVA![0]!).toString(16)}`,
          })),
          imports,
          pdata: blocks(unwind, "RuntimeFunction").map((b) => {
            const s = BigInt(/\((0x[0-9A-Fa-f]+)\)/.exec(b.StartAddress![0]!)![1]!);
            const e = BigInt(/\((0x[0-9A-Fa-f]+)\)/.exec(b.EndAddress![0]!)![1]!);
            return { addr: `0x${s.toString(16)}`, size: Number(e - s) };
          }),
          entry: ep ? `0x${(base + ep).toString(16)}` : null,
          tls: tlsCallbacks(path),
          imageBase: `0x${base.toString(16)}`,
        },
      ],
    };
  }
  if (format === "wasm") {
    const syms = blocks(llvm("llvm-readobj", ["--symbols", path]), "Symbol").map((b) => ({
      name: b.Name![0]!,
      type: b.Type![0]!.replace(/ \(.*\)$/, ""),
      index: b.ElementIndex ? Number(b.ElementIndex[0]) : null,
    }));
    return { slices: [{ symbols: syms, nm: bsd(llvm("llvm-nm", ["-n", path])) }] };
  }
  throw new Error(`no symbols key for format ${format}`);
}
