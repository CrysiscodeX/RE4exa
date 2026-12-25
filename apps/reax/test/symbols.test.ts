// inventory.symbols, inventory.procedures, read.symbol and inventory.overview against LLVM 18's
// reading of every native fixture (bench/oracle/symbols.json and layout.json, from llvm-nm,
// llvm-readobj, llvm-objdump and llvm-dwarfdump; written by scripts/oracle.ts).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { makePe64 } from "@re4exa/core/testing/gen";
import { runOperation } from "../src/ops/registry.ts";
import { closePm } from "../src/pm/db.ts";
import type { Procedure, Sym } from "../src/readers/symbols.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
const ctx = { workspace: BIN };
// biome-ignore lint/suspicious/noExplicitAny: the key's shape differs per format
type Any = any;
const KEY = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "symbols.json"), "utf8")).files as Record<
  string,
  Any
>;
const LAYOUT = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "layout.json"), "utf8")).files as Record<
  string,
  Any
>;
const refused = (e: unknown) => isCoreError(e) && e.code === "bad_request";

async function all<T>(op: string, args: Record<string, unknown>): Promise<T[]> {
  const out: T[] = [];
  let offset: number | null = 0;
  while (offset !== null) {
    const r = await runOperation(op, { ...args, offset, limit: 5000 }, ctx);
    const d = r.data as { items: T[]; page: { next: number | null } };
    out.push(...d.items);
    offset = d.page.next;
  }
  return out;
}

const sorted = <T>(xs: T[]) => xs.map((x) => JSON.stringify(x)).sort();
const KIND: Record<string, string> = {
  FUNC: "function",
  OBJECT: "object",
  TLS: "tls",
  NOTYPE: "other",
  IFUNC: "function",
};
const bindOf = (cls: string) =>
  /^[wWvV]$/.test(cls) ? "weak" : cls === cls.toLowerCase() && cls !== "U" ? "local" : "global";
const versioned = (s: Sym) =>
  `${s.name}${s.version ? `${s.versionHidden || !s.defined ? "@" : "@@"}${s.version}` : ""}`;

/** reax's ELF symbols of one table in llvm-nm's sysv shape (FILE and SECTION symbols are hidden by nm). */
const elfRows = (syms: Sym[], source: string) =>
  syms
    .filter((s) => s.source === source && s.kind !== "file" && s.kind !== "section")
    .map((s) => ({
      name: source === "dynsym" ? versioned(s) : s.name,
      addr: s.addr,
      size: s.defined ? s.size : null,
      kind: s.kind,
      bind: s.bind,
      section: s.defined ? s.section : "*UND*",
    }));
const nmRows = (rows: Any[]) =>
  rows.map((r) => ({
    name: r.name,
    addr: r.addr,
    size: r.size,
    kind: KIND[r.type] ?? "other",
    bind: bindOf(r.cls),
    section: r.section,
  }));

test("[+rea.tool/list_names] every fixture's symbols equal LLVM's: ELF .symtab and versioned .dynsym, Mach-O nlist per slice, PE exports and imports, wasm", async () => {
  let compared = 0;
  for (const [file, key] of Object.entries(KEY)) {
    const fmt = LAYOUT[file].format as string;
    for (const [i, k] of (key.slices as Any[]).entries()) {
      const arch = LAYOUT[file].slices[i].arch;
      const syms = await all<Sym>("inventory.symbols", { path: file, arch });
      if (fmt === "elf") {
        assert.deepStrictEqual(sorted(elfRows(syms, "symtab")), sorted(nmRows(k.symtab)), `${file} .symtab`);
        assert.deepStrictEqual(sorted(elfRows(syms, "dynsym")), sorted(nmRows(k.dynsym)), `${file} .dynsym`);
        compared += k.symtab.length + k.dynsym.length;
      } else if (fmt === "macho" || fmt === "macho-fat") {
        const got = syms.map((s) => ({ name: s.name, addr: s.addr, external: s.bind !== "local" }));
        const want = k.nm.map((r: Any) => ({ name: r.name, addr: r.addr, external: r.cls === r.cls.toUpperCase() }));
        assert.deepStrictEqual(sorted(got), sorted(want), `${file} ${arch}`);
        compared += want.length;
      } else if (fmt === "pe") {
        const base = BigInt(k.imageBase);
        const ex = syms
          .filter((s) => s.source === "export")
          .map((s) => ({ name: s.name, rva: `0x${(BigInt(s.addr!) - base).toString(16)}` }));
        assert.deepStrictEqual(
          sorted(ex),
          sorted(k.exports.map((e: Any) => ({ name: e.name ?? `#${e.ordinal}`, rva: e.rva }))),
          `${file} exports`,
        );
        const im = syms
          .filter((s) => s.source === "import" || s.source === "delay-import")
          .map((s) => ({ dll: s.library, name: s.name }));
        assert.deepStrictEqual(sorted(im), sorted(k.imports), `${file} imports`);
        compared += ex.length + im.length;
      } else {
        const fns = syms.filter((s) => s.kind === "function" && s.defined).map((s) => s.name);
        assert.deepStrictEqual(
          fns.sort(),
          k.symbols
            .filter((s: Any) => s.type === "FUNCTION")
            .map((s: Any) => s.name)
            .sort(),
          `${file} functions`,
        );
        // function addresses are where llvm-nm places them
        const at = Object.fromEntries(syms.filter((s) => s.kind === "function").map((s) => [s.name, s.addr]));
        for (const r of k.nm.filter((x: Any) => x.cls === "T")) assert.equal(at[r.name], r.addr, `${file} ${r.name}`);
        compared += fns.length;
      }
    }
  }
  assert.ok(compared >= 210, `${compared} symbols compared`);
});

test("[+rea.tool/list_names] the text calls a symbol undefined only when the file does not define it, and says of one it defines without an address that it has none", async () => {
  const none: string[] = [];
  for (const file of Object.keys(KEY)) {
    const { data, text } = await runOperation("inventory.symbols", { path: file, limit: 5000 }, ctx);
    const { items } = data as { items: Sym[] };
    const words = text
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split("  ")[0]);
    assert.deepEqual(
      words,
      items.map((x) => x.addr ?? (x.defined ? "no address" : "undefined")),
      file,
    );
    for (const x of items) if (x.addr === null && x.defined) none.push(`${file} ${x.name}`);
  }
  // what the two modules define and export besides functions: a memory each, and the library a global
  assert.deepEqual(none.sort(), [
    "hello-wasm32-wasi-s.wasm memory",
    "lib-wasm32-freestanding-s.wasm memory",
    "lib-wasm32-freestanding-s.wasm reax_counter",
  ]);

  const part = (id: number, ...body: number[]) => [id, body.length, ...body];
  const name = (s: string) => [s.length, ...Buffer.from(s, "latin1")];
  // imports a global, and defines a table, a memory and a global, which it exports
  const wasm = Buffer.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...part(2, 1, ...name("env"), ...name("outside"), 3, 0x7f, 0),
    ...part(4, 1, 0x70, 0, 1),
    ...part(5, 1, 0, 1),
    ...part(6, 1, 0x7f, 0, 0x41, 7, 0x0b),
    ...part(7, 3, ...name("memory"), 2, 0, ...name("table"), 1, 0, ...name("own"), 3, 1),
  ]);
  // the address of its first export is in the export tables: the text there names a function of another DLL
  const pe = Buffer.from(makePe64({ imports: {}, exports: ["away", "here"], dllName: "OTHER.away" }));
  const section = pe.indexOf(".edata\0", 0, "latin1");
  const [rva, raw] = [pe.readUInt32LE(section + 12), pe.readUInt32LE(section + 20)];
  pe.writeUInt32LE(pe.readUInt32LE(raw + 12), raw + pe.readUInt32LE(raw + 28) - rva);
  const ws = mkdtempSync(join(tmpdir(), "reax-words-"));
  const home = join(ws, "home");
  try {
    const run = async (op: string, path: string, name?: string) =>
      (await runOperation(op, { path, ...(name && { name }) }, { workspace: ws, home })) as Any;
    writeFileSync(join(ws, "m.wasm"), wasm);
    for (const [asked, line] of [
      ["outside", "  undefined, from env  object global  [import]"],
      ["memory", "  no address  other global, in MEMORY  [export]"],
      ["own", "  no address  object global, in GLOBAL  [export]"],
    ] as const)
      assert.deepEqual((await run("read.symbol", "m.wasm", asked)).text.split("\n").slice(1), [line]);
    assert.deepEqual((await run("inventory.symbols", "m.wasm")).text.split("\n").slice(1), [
      "  undefined  object global  outside  [env]",
      "  no address  other global  memory  (MEMORY)",
      "  no address  other global  table  (TABLE)",
      "  no address  object global  own  (GLOBAL)",
    ]);
    await run("session.index", "m.wasm");
    assert.deepEqual((await run("search.symbols", "m.wasm")).text.split("\n").slice(1), [
      "  undefined  object global  outside  [wasm32]",
      "  no address  other global  memory  [wasm32]",
      "  no address  other global  table  [wasm32]",
      "  no address  object global  own  [wasm32]",
    ]);
    writeFileSync(join(ws, "f.dll"), pe);
    const forwarded = await run("inventory.symbols", "f.dll");
    const [away, here] = forwarded.data.items;
    assert.deepEqual([away.defined, away.addr, away.library, here.defined], [false, null, "OTHER.away", true]);
    assert.deepEqual(forwarded.text.split("\n").slice(1), [
      "  undefined  other global  away  [OTHER.away]",
      `  ${here.addr}  ${here.kind} global  here  (${here.section})`,
    ]);
  } finally {
    closePm(home);
    rmSync(ws, { recursive: true, force: true });
  }
});

test("[+rea.tool/list_names] a table, memory, global or tag that a WebAssembly module imports and exports again is undefined and from the import's module; the indices after the imports are what the module defines", async () => {
  const part = (id: number, ...body: number[]) => [id, body.length, ...body];
  const name = (s: string) => [s.length, ...Buffer.from(s, "latin1")];
  const KINDS = ["function", "table", "memory", "global", "tag"];
  const TYPES = [[], [0x70, 0, 1], [0, 1], [0x7f, 0], [0, 0]];
  /** An import of the kind; the module's name says how many of the kind came before it. */
  const from = (kind: number, i: number) => [
    ...name(`${KINDS[kind]}s${i}`),
    ...name(`${KINDS[kind]}${i}`),
    kind,
    ...TYPES[kind]!,
  ];
  // two tables, a memory, a global and a tag are imported, with a function between them, and one of each is defined
  const imports = [from(1, 0), from(3, 0), [...name("env"), ...name("f"), 0, 0], from(2, 0), from(1, 1), from(4, 0)];
  /** The exports: name, kind and index. The last three are of nothing the module has, and of no known kind. */
  const exports: [string, number, number][] = [
    ["t0", 1, 0],
    ["t1", 1, 1],
    ["t2", 1, 2],
    ["memory0", 2, 0],
    ["m1", 2, 1],
    ["g0", 3, 0],
    ["g1", 3, 1],
    ["e0", 4, 0],
    ["e1", 4, 1],
    ["none", 3, 2],
    ["far", 2, 127],
    ["odd", 9, 0],
  ];
  const wasm = Buffer.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...part(1, 1, 0x60, 0, 0),
    ...part(2, imports.length, ...imports.flat()),
    ...part(4, 1, 0x70, 0, 1),
    ...part(5, 1, 0, 1),
    ...part(13, 1, 0, 0),
    ...part(6, 1, 0x7f, 0, 0x41, 7, 0x0b),
    ...part(7, exports.length, ...exports.flatMap(([n, kind, index]) => [...name(n), kind, index])),
  ]);
  const ws = mkdtempSync(join(tmpdir(), "reax-passed-"));
  try {
    writeFileSync(join(ws, "m.wasm"), wasm);
    const run = async (op: string, args: Any = {}) =>
      (await runOperation(op, { path: "m.wasm", ...args }, { workspace: ws })) as Any;
    const { data, text, coverage } = await run("inventory.symbols");
    assert.equal(coverage, "complete");
    const rows = data.items.filter((x: Sym) => x.source === "export");
    assert.deepEqual(
      rows.map((x: Sym) => [x.name, x.defined, x.library, x.section]),
      [
        ["t0", false, "tables0", null],
        ["t1", false, "tables1", null],
        ["t2", true, null, "TABLE"],
        ["m1", true, null, "MEMORY"],
        ["g0", false, "globals0", null],
        ["g1", true, null, "GLOBAL"],
        ["e0", false, "tags0", null],
        ["e1", true, null, null],
        ["none", true, null, "GLOBAL"],
        ["far", true, null, "MEMORY"],
        ["odd", true, null, null],
      ],
    );
    assert.ok(rows.every((x: Sym) => x.addr === null));
    const lines = text.split("\n");
    assert.ok(lines.includes("  undefined  other global  t1  [tables1]"), text);
    assert.ok(lines.includes("  no address  other global  t2  (TABLE)"), text);
    // the import has the only row where the export has the same name
    const both = (await run("read.symbol", { name: "memory0" })).data.symbols;
    assert.deepEqual(
      both.map((x: Sym) => [x.source, x.defined, x.library]),
      [["import", false, "memorys0"]],
    );
    const { symbols } = (await run("inventory.overview")).data.slices[0];
    assert.deepEqual(symbols, { defined: 7, undefined: imports.length + 4 });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
});

test("[-rea.tool/list_names] filters narrow the list exactly; a non-binary, a bad filter and an unknown slice are refused", async () => {
  const f = "shapes-x86_64-linux-gnu.2.28-g";
  const everything = await all<Sym>("inventory.symbols", { path: f });
  const undef = await all<Sym>("inventory.symbols", { path: f, defined: "undefined" });
  assert.deepStrictEqual(
    undef,
    everything.filter((s) => !s.defined),
  );
  const fns = await all<Sym>("inventory.symbols", { path: f, kind: "function", search: "REAX", ignore_case: true });
  assert.deepStrictEqual(
    fns,
    everything.filter((s) => s.kind === "function" && s.name.toLowerCase().includes("reax")),
  );
  for (const bad of [
    { path: f, kind: "code" },
    { path: f, defined: "maybe" },
    { path: "hello-universal-macos-s", arch: "ppc" },
  ])
    await assert.rejects(runOperation("inventory.symbols", bad, ctx), refused, JSON.stringify(bad));
  const dir = mkdtempSync(join(tmpdir(), "reax-sym-"));
  try {
    writeFileSync(join(dir, "a.txt"), "text");
    await assert.rejects(runOperation("inventory.symbols", { path: "a.txt" }, { workspace: dir }), refused);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[-rea.tool/list_names] a filter by kind says how many undefined symbols the file gives no kind, and not that there are none", async () => {
  const ask = async (path: string, args: Any) => {
    const r = await runOperation(
      "inventory.symbols",
      { path: `bin/${path}`, ...args },
      { workspace: join(REAX, "fixtures") },
    );
    return { n: (r.data as Any).page.total, notes: r.limitations.filter((x) => /undefined symbols/.test(x)) };
  };
  const said = (n: number) => [
    `${n} undefined symbols are not in this list, for the file does not say what kind they are: kind=other lists them`,
  ];
  // a Mach-O file says of none what it is
  const macho = "hello-aarch64-macos-s";
  const names = KEY[macho].slices[0].nm.filter((x: Any) => x.cls === "U").map((x: Any) => x.name);
  assert.ok(names.length > 1);
  for (const kind of ["function", "object", "tls"])
    assert.deepEqual(await ask(macho, { kind, defined: "undefined" }), { n: 0, notes: said(names.length) }, kind);
  assert.deepEqual((await ask(macho, { kind: "function", search: names[0] })).notes, said(1));
  assert.deepEqual((await ask(macho, { kind: "function", defined: "defined" })).notes, []);
  for (const kind of ["any", "other"])
    assert.deepEqual(await ask(macho, { kind, defined: "undefined" }), { n: names.length, notes: [] }, kind);
  // an ELF program says it of what it takes from a library, an ELF object file does not; of a wasm import it is known
  const elf = "hello-x86_64-linux-gnu.2.28-s";
  const taken = KEY[elf].slices[0].dynsym.filter((x: Any) => x.section === "*UND*" && x.type === "FUNC").length;
  assert.deepEqual(await ask(elf, { kind: "function", defined: "undefined" }), { n: taken, notes: [] });
  const object = "facts-x86_64-linux-gnu.o";
  const facts = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "machofacts.json"), "utf8")).elf[object];
  const untyped = facts.filter((x: Any) => x.name && x.section === "UND" && x.type === "NOTYPE").length;
  assert.ok(untyped > 0);
  assert.deepEqual(await ask(`../extra/${object}`, { kind: "function", defined: "undefined" }), {
    n: 0,
    notes: said(untyped),
  });
  const dir = mkdtempSync(join(tmpdir(), "reax-sym-"));
  try {
    // a module with one import, a memory: it is in the list of the other kinds, and its kind is no unknown one
    writeFileSync(join(dir, "m.wasm"), Buffer.from("0061736d01000000020a01016d036d656d020001", "hex"));
    const wasm = async (kind: string) => {
      const r = await runOperation("inventory.symbols", { path: "m.wasm", kind }, { workspace: dir });
      return [(r.data as Any).page.total, r.coverage, r.limitations.filter((x) => /undefined symbols/.test(x))];
    };
    assert.deepEqual(await wasm("other"), [1, "complete", []]);
    assert.deepEqual(await wasm("function"), [0, "complete", []]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("[-rea.tool/procedure_address] a name that is not found: the one with an underscore is named when a Mach-O file has it, and procedures without a name are counted", async () => {
  const notes = async (path: string, name: string) => {
    const r = await runOperation("read.symbol", { path, name }, ctx);
    const list = await runOperation("inventory.symbols", { path }, ctx);
    assert.equal(r.coverage, list.coverage, "what is said of a name makes no answer partial");
    return [(r.data as Any).found, r.limitations.filter((x) => /start with _$|without a name/.test(x))];
  };
  const underscore = "the file has a symbol _main: in a Mach-O file the names of C functions start with _";
  assert.deepEqual(await notes("hello-aarch64-macos-g", "main"), [false, [underscore]]);
  assert.deepEqual(await notes("hello-aarch64-macos-g", "_main"), [true, []]);
  assert.deepEqual(await notes("hello-aarch64-macos-g", "nain"), [false, []]);
  // no other format has the rule
  assert.deepEqual(await notes("shapes-x86_64-linux-gnu.2.28-g", "DYNAMIC"), [false, []]); // it has _DYNAMIC
  const stripped = "shapes-x86_64-linux-gnu.2.28-s";
  const count = KEY[stripped].slices[0].fdes.length;
  const nameless = `${count} procedures are listed without a name: the one asked for may be among them`;
  assert.deepEqual(await notes(stripped, "main"), [false, [nameless]]);
  assert.deepEqual(await notes(stripped, "__libc_start_main"), [true, []]);
});

test("[+rea.tool/list_procedures] procedures come from every table LLVM reads: .eh_frame FDEs (stripped ELF included), FUNC symbols, .pdata, nlist, wasm bodies", async () => {
  let compared = 0;
  for (const [file, key] of Object.entries(KEY)) {
    const fmt = LAYOUT[file].format as string;
    for (const [i, k] of (key.slices as Any[]).entries()) {
      const arch = LAYOUT[file].slices[i].arch;
      const procs = await all<Procedure>("inventory.procedures", { path: file, arch });
      const at = new Map(procs.map((p) => [p.addr, p]));
      const has = (addr: string, size: number | null, what: string) => {
        const p = at.get(addr);
        assert.ok(p, `${file} ${arch}: no procedure at ${addr} (${what})`);
        if (size) assert.equal(p.size, size, `${file} ${arch} ${addr} size (${what})`);
        compared++;
      };
      if (fmt === "elf") {
        for (const f of k.fdes) has(f.addr, f.size, "FDE");
        for (const s of [...k.symtab, ...k.dynsym])
          if (s.type === "FUNC" && s.addr && s.addr !== "0x0") has(s.addr, s.size || null, s.name);
        // nothing is invented: every procedure is an FDE or a FUNC symbol
        const known = new Set([
          ...k.fdes.map((f: Any) => f.addr),
          ...[...k.symtab, ...k.dynsym].map((s: Any) => s.addr),
        ]);
        for (const p of procs) assert.ok(known.has(p.addr), `${file}: ${p.addr} has no source in LLVM's reading`);
      } else if (fmt === "pe") {
        for (const r of k.pdata) has(r.addr, r.size, "pdata");
        // each procedure has the names of the tables that give its start in LLVM's reading, and at least one
        const from: Record<string, string[]> = {
          export: k.exports.map((e: Any) => `0x${(BigInt(k.imageBase) + BigInt(e.rva)).toString(16)}`),
          pdata: k.pdata.map((r: Any) => r.addr),
          entry: [k.entry],
          tls: k.tls,
        };
        for (const a of [k.entry, ...k.tls]) has(a, null, "entry point or TLS callback");
        for (const p of procs) {
          const tables = Object.keys(from).filter((t) => from[t]!.includes(p.addr));
          assert.ok(tables.length, `${file}: ${p.addr} has no source in LLVM's reading`);
          assert.deepEqual([...p.sources].sort(), tables.sort(), `${file} ${p.addr}`);
        }
      } else if (fmt === "macho" || fmt === "macho-fat") {
        const text = LAYOUT[file].slices[i].sections.find((s: Any) => s.name === "__text");
        const inText = (a: string) =>
          BigInt(a) >= BigInt(text.addr) && BigInt(a) < BigInt(text.addr) + BigInt(text.size);
        const want = k.nm.filter((r: Any) => r.addr && /[Tt]/.test(r.cls) && inText(r.addr)).map((r: Any) => r.addr);
        for (const a of want) has(a, null, "nlist");
        assert.deepStrictEqual([...new Set(want)].sort(), procs.map((p) => p.addr).sort(), `${file} ${arch}`);
      } else {
        const want = k.nm.filter((r: Any) => r.cls === "T").map((r: Any) => r.addr);
        for (const a of want) has(a, null, "wasm");
      }
    }
  }
  assert.ok(compared > 120, `${compared} procedures compared`);
});

test("[-rea.tool/list_procedures] a stripped binary's procedures are found but unnamed, and say where they came from", async () => {
  const procs = await all<Procedure>("inventory.procedures", { path: "shapes-x86_64-linux-gnu.2.28-s" });
  assert.equal(procs.length, KEY["shapes-x86_64-linux-gnu.2.28-s"].slices[0].fdes.length);
  assert.ok(procs.every((p) => p.name === null && p.sources.join() === "eh_frame"));
  const r = await runOperation("inventory.procedures", { path: "shapes-x86_64-linux-gnu.2.28-s" }, ctx);
  assert.match(r.limitations.join(" "), /stripped/);
});

test("[+rea.tool/search_procedures] a search keeps exactly the named procedures that match", async () => {
  for (const f of ["shapes-x86_64-linux-gnu.2.28-g", "lib-x86_64-windows-gnu-s.dll", "hello-aarch64-macos-s"]) {
    const every = await all<Procedure>("inventory.procedures", { path: f });
    for (const q of ["reax", "main", "a"]) {
      const got = await all<Procedure>("inventory.procedures", { path: f, search: q });
      assert.deepStrictEqual(
        got,
        every.filter((p) => p.name?.includes(q)),
        `${f} ${q}`,
      );
    }
  }
});

test("[-rea.tool/search_procedures] a search over unnamed procedures says they cannot match", async () => {
  const r = await runOperation("inventory.procedures", { path: "shapes-x86_64-linux-gnu.2.28-s", search: "main" }, ctx);
  assert.equal((r.data as { page: { total: number } }).page.total, 0);
  assert.match(r.limitations.join(" "), /4 procedures have no name/);
});

test("[+rea.tool/procedure_address] [+rea.tool/procedure_info] a name gives its address, size, section and file offset, as LLVM reads them", async () => {
  const f = "shapes-x86_64-linux-gnu.2.28-g";
  for (const s of KEY[f].slices[0].symtab.filter((x: Any) => x.type === "FUNC" && x.addr)) {
    const d = (await runOperation("read.symbol", { path: f, name: s.name }, ctx)).data as Any;
    assert.equal(d.found, true, s.name);
    const sym = d.symbols.find((x: Any) => x.source === "symtab");
    assert.equal(sym.addr, s.addr, s.name);
    assert.equal(sym.size, s.size, s.name);
    assert.equal(sym.section, s.section, s.name);
    assert.equal(d.procedure.addr, s.addr);
    // the file offset follows the segment that loads it (checked against llvm-readobj in layout.test)
    const text = LAYOUT[f].slices[0].sections.find((x: Any) => x.name === s.section);
    assert.equal(sym.offset, text.offset + Number(BigInt(s.addr) - BigInt(text.addr)), s.name);
  }
  const dll = (await runOperation("read.symbol", { path: "lib-x86_64-windows-gnu-s.dll", name: "reax_add" }, ctx))
    .data as Any;
  assert.equal(
    dll.procedure.size,
    KEY["lib-x86_64-windows-gnu-s.dll"].slices[0].pdata.find((p: Any) => p.addr === dll.procedure.addr).size,
  );
  const imp = (await runOperation("read.symbol", { path: "hello-x86_64-linux-gnu.2.28-s", name: "printf" }, ctx))
    .data as Any;
  assert.equal(imp.symbols[0].defined, false);
  assert.equal(imp.symbols[0].version, "GLIBC_2.2.5");
});

test("[-rea.tool/procedure_address] [-rea.tool/procedure_info] an unknown name is not found, and name with address together is refused", async () => {
  const d = (await runOperation("read.symbol", { path: "lib-x86_64-linux-gnu.2.28-s.so", name: "reax_nope" }, ctx))
    .data as Any;
  assert.equal(d.found, false);
  assert.deepStrictEqual(d.symbols, []);
  for (const bad of [
    { path: "lib-x86_64-linux-gnu.2.28-s.so" },
    { path: "lib-x86_64-linux-gnu.2.28-s.so", name: "x", address: "0x1" },
    { path: "lib-x86_64-linux-gnu.2.28-s.so", address: "main" },
  ])
    await assert.rejects(runOperation("read.symbol", bad, ctx), refused, JSON.stringify(bad));
});

test("[+rea.tool/address_name] [+rea.tool/resolve_containing_procedure] every address inside a procedure resolves to it with the right offset", async () => {
  let n = 0;
  for (const f of [
    "shapes-x86_64-linux-gnu.2.28-g",
    "shapes-x86_64-linux-gnu.2.28-s",
    "lib-x86_64-windows-gnu-s.dll",
  ]) {
    const fmt = LAYOUT[f].format;
    const ranges: { addr: string; size: number }[] =
      fmt === "pe" ? KEY[f].slices[0].pdata : KEY[f].slices[0].fdes.filter((r: Any) => r.size > 0);
    for (const r of ranges)
      for (const delta of [0, 1, r.size - 1]) {
        const a = `0x${(BigInt(r.addr) + BigInt(delta)).toString(16)}`;
        const d = (await runOperation("read.symbol", { path: f, address: a }, ctx)).data as Any;
        assert.equal(d.procedure?.addr, r.addr, `${f} ${a}`);
        assert.equal(d.delta, delta, `${f} ${a}`);
        n++;
      }
  }
  assert.ok(n > 100, `${n} addresses resolved`);
});

test("[-rea.tool/address_name] [-rea.tool/resolve_containing_procedure] an address past every procedure, or between two, is in none", async () => {
  const f = "shapes-x86_64-linux-gnu.2.28-s";
  const fdes = KEY[f].slices[0].fdes as { addr: string; size: number }[];
  const last = fdes.at(-1)!;
  const after = `0x${(BigInt(last.addr) + BigInt(last.size)).toString(16)}`;
  const d = (await runOperation("read.symbol", { path: f, address: after }, ctx)).data as Any;
  assert.equal(d.procedure, null);
  // the gap between the first FDE's end and the next FDE's start (alignment padding)
  const gap = `0x${(BigInt(fdes[0]!.addr) + BigInt(fdes[0]!.size)).toString(16)}`;
  if (BigInt(gap) < BigInt(fdes[1]!.addr)) {
    const g = (await runOperation("read.symbol", { path: f, address: gap }, ctx)).data as Any;
    assert.equal(g.procedure, null);
  }
});

test("[-rea.tool/address_name] [+RX-1/coverage-symbol] where a file records no symbol sizes (Mach-O, PE exports) an address is named only after a symbol of its own section, and not past the start of a function in .pdata; elsewhere it is in no known symbol, and the result is complete for a PE, and partial for these Mach-O files, whose unwind tables are not read", async () => {
  let named = 0;
  let none = 0;
  let past = 0;
  for (const [f, { format, slices }] of Object.entries(LAYOUT)) {
    if (format !== "macho" && format !== "pe") continue;
    assert.equal(slices.length, 1, f);
    const { nm, exports, imageBase, pdata = [] } = KEY[f].slices[0];
    const starts: bigint[] = pdata.map((x: Any) => BigInt(x.addr));
    const place = (rva: string) => BigInt(imageBase) + BigInt(rva);
    const symbols: { name: string; at: bigint }[] =
      format === "pe"
        ? exports.map((x: Any) => ({ name: x.name, at: place(x.rva) }))
        : nm.filter((x: Any) => x.addr !== null).map((x: Any) => ({ name: x.name, at: BigInt(x.addr) }));
    for (const s of slices[0].sections) {
      const start = format === "pe" ? place(s.rva) : BigInt(s.addr);
      const size = BigInt(s.vsize ?? s.size);
      for (const a of new Set([start, start + size / 2n, start + size - 1n])) {
        const address = `0x${a.toString(16)}`;
        const what = `${f} ${s.name} ${address}`;
        const before = symbols.filter((x) => x.at >= start && x.at <= a);
        const nearest = before.toSorted((x, y) => Number(y.at - x.at))[0]?.at;
        const ended = starts.some((x) => nearest !== undefined && x > nearest && x <= a);
        if (ended) past++;
        const names = ended ? [] : before.filter((x) => x.at === nearest).map((x) => x.name);
        const r = await runOperation("read.symbol", { path: f, address }, ctx);
        const d = r.data as Any;
        assert.equal(r.coverage, format === "pe" ? "complete" : "partial", what);
        if (names.length) {
          assert.ok(names.includes(d.symbol?.name), `${what}: ${d.symbol?.name}, not ${names}`);
          assert.equal(d.symbolDelta, Number(a - nearest!), what);
          named++;
          continue;
        }
        assert.deepEqual([d.symbol, d.symbolDelta, d.symbolCovers], [null, null, null], what);
        if (d.procedure) continue;
        assert.equal(d.label, null, what);
        assert.match(r.text, /is in no known procedure or symbol$/, what);
        none++;
      }
    }
  }
  assert.ok(
    named > 40 && none > 80 && past > 0,
    `${named} addresses named, ${none} in no symbol, ${past} past a start`,
  );
});

test("[+rea.tool/binary_overview] one call names each slice's architecture, kind, entry point and counts, as LLVM reads them", async () => {
  for (const [file, key] of Object.entries(KEY)) {
    const fmt = LAYOUT[file].format as string;
    const d = (await runOperation("inventory.overview", { path: file }, ctx)).data as Any;
    assert.equal(d.format, fmt);
    for (const [i, s] of (d.slices as Any[]).entries()) {
      const L = LAYOUT[file].slices[i];
      assert.equal(s.arch, L.arch, file);
      assert.equal(s.sections, L.sections.length, `${file} sections`);
      assert.equal(s.segments, L.segments.length, `${file} segments`);
      const k = key.slices[i];
      let entry: string | null = null;
      if (fmt === "elf" || fmt === "pe") entry = k.entry;
      else if (fmt !== "wasm" && k.entryoff !== null) {
        const seg = L.segments.find(
          (g: Any) => g.filesize > 0 && k.entryoff >= g.fileoff && k.entryoff < g.fileoff + g.filesize,
        );
        entry = `0x${(BigInt(seg.addr) + BigInt(k.entryoff - seg.fileoff)).toString(16)}`;
      }
      assert.equal(s.entry, entry, `${file} ${s.arch} entry`);
    }
  }
});

test("[-rea.tool/binary_overview] a file that is not a binary is refused rather than summarised", async () => {
  const dir = mkdtempSync(join(tmpdir(), "reax-ov-"));
  try {
    writeFileSync(join(dir, "x.json"), "{}");
    await assert.rejects(runOperation("inventory.overview", { path: "x.json" }, { workspace: dir }), refused);
    // the fixtures are not packed: no section reaches the 7.2 bits-per-byte mark
    const r = (await runOperation("inventory.overview", { path: "lib-x86_64-linux-gnu.2.28-s.so" }, ctx)).data as Any;
    assert.deepStrictEqual(r.slices[0].highEntropySections, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
