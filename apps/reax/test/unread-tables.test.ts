// Tables that a file has and reax's symbol reader does not read: a Mach-O file's unwind tables, an ELF
// file's compressed symbol table and ARM's unwind table, Go's function table, a WebAssembly object file's
// symbols. Each is named and makes the result partial, except where it has nothing to add. Also a PE's
// delay-load tables whose descriptors have attributes 0. The sections of the committed files are what LLVM
// reads in them (bench/oracle/layout.json); the other files are built field by field, so what they hold is
// known without reading them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makePe64 } from "@re4exa/core/testing/gen";
import { runOperation } from "../src/ops/registry.ts";
import { ARM, DYN, type ElfSection, EXEC, elf, REL, stripped as strip } from "./elf-file.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; text: string; coverage: string; limitations: string[] };
type Run = (op: string, b: Uint8Array, args?: Any) => Promise<Result>;

const REAX = join(import.meta.dirname, "..");
const key = (f: string): Any => JSON.parse(readFileSync(join(REAX, "bench", "oracle", f), "utf8"));
const LAYOUT: Any = key("layout.json").files;
/** How many debugger entries llvm-nm -a lists for each slice of a Mach-O file. */
const STABS: Record<string, number[]> = key("machofacts.json").stabs;
const extra = (f: string) => Buffer.from(readFileSync(join(REAX, "fixtures", "extra", f)));
/** The operations that read the same tables, and must agree on them. */
const OPS = ["inventory.overview", "inventory.symbols", "inventory.procedures"];

const STARTS = "LC_FUNCTION_STARTS is absent or empty, so only functions with a symbol are listed, without sizes";
const STRIPPED = "no .symtab (stripped): only dynamic symbols and unwind ranges";
const NOT_READ = {
  one: (name: string) => `the unwind table (${name}) also has function starts and was not read`,
  more: (names: string[]) => `the unwind tables (${names.join(", ")}) also have function starts and were not read`,
};
const unwind = (names: string[]) => (names.length > 1 ? NOT_READ.more(names) : NOT_READ.one(names[0]!));
const GO = (name: string) => `the Go function table (${name}) also has function starts and was not read`;
const LISTED = " here: use inventory.go";
/** What is said of an ELF file whose functions cover less than half of its code. */
const COVER = (share: string) =>
  `the functions listed cover ${share} % of the code; the tables read here do not say where the others start`;
/** The same when the size of one of them is not known. */
const COVER_SIZED = (share: string) =>
  `the functions listed whose size is known cover ${share} % of the code; the tables read here do not say where functions that are not listed start`;
/** What is said of a Windows file without .pdata, of an x64 one with it, and of its functions without a size. */
const NO_PDATA =
  "this file has no .pdata, so only the functions that its exports, entry point and Control Flow Guard, SafeSEH and TLS tables give are listed, without sizes";
const LEAVES = ".pdata need not list a function that calls no other, so such functions may be missing here";
const UNSIZED = (n: number) =>
  `${n} functions are known only by a table that gives no sizes (exports, the entry point, or the Control Flow Guard, SafeSEH or TLS tables)`;
const GO_PE = "the Go function table also has function starts and was not read";

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-unread-"));
  try {
    await body(async (op, b, args = {}) => {
      writeFileSync(join(ws, "target.bin"), b);
      const ctx = { workspace: ws, home: join(ws, "home") };
      return (await runOperation(op, { path: "target.bin", ...args }, ctx)) as Result;
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

/** All three operations give this coverage and these limitations. */
async function agree(run: Run, b: Uint8Array, coverage: string, limitations: string[], what: string) {
  for (const op of OPS) {
    const r = await run(op, b);
    assert.deepEqual([r.coverage, r.limitations], [coverage, limitations], `${op}: ${what}`);
  }
}

const words = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => {
    b.writeUInt32LE(x >>> 0, i * 4);
  });
  return b;
};
const leb = (v: number): number[] => (v < 0x80 ? [v] : [(v & 0x7f) | 0x80, ...leb(v >>> 7)]);

/** A section of macho(): its name and its bytes, or null for those of the section before it. */
type Section = [name: string, data: Buffer | null];
/** An arm64 Mach-O program with the functions _a and _b in __text, and these sections. `starts`: its
 * LC_FUNCTION_STARTS lists both. `debug`: only the headers of the sections are left, as in a dSYM, or only
 * the section of this name has its bytes. */
function macho(sections: Section[], { starts = false, debug = false as boolean | string } = {}): Buffer {
  const all: Section[] = [["__text", Buffer.alloc(0x40)], ...sections];
  const load = 72 + all.length * 80;
  const head = Buffer.alloc(32 + load + 24 + 16);
  const parts: Buffer[] = [head];
  let end = head.length;
  const put = (data: Buffer) => {
    parts.push(data);
    end += data.length;
    return { at: end - data.length, size: data.length };
  };
  const places: ReturnType<typeof put>[] = [];
  for (const [, data] of all) places.push(data ? put(data) : places.at(-1)!);
  const text = places[0]!.at;
  const kept = debug ? places[all.findIndex(([name]) => name === debug)] : { at: 0, size: end };
  const nlist = (name: number, at: number) => Buffer.concat([words(name), Buffer.from([0x0e, 1, 0, 0]), words(at, 1)]);
  const symbols = put(Buffer.concat([nlist(1, text), nlist(4, text + 0x20)]));
  const names = put(Buffer.from("\0_a\0_b\0", "latin1"));
  const list = put(Buffer.from(starts ? [...leb(text), 0x20, 0] : []));
  words(0xfeedfacf, 0x0100000c, 0, 2, 3, load + 24 + 16, 0, 0).copy(head);
  words(0x19, load).copy(head, 32);
  head.write("__TEXT", 40, "latin1");
  words(0, 1, end, 0, kept?.at ?? 0, 0, kept?.size ?? 0, 0, 5, 5, all.length, 0).copy(head, 56);
  all.forEach(([name], i) => {
    const h = 104 + i * 80;
    const { at, size } = places[i]!;
    head.write(name, h, "latin1");
    head.write("__TEXT", h + 16, "latin1");
    words(at, 1, size, 0, debug && name !== debug ? 0 : at, 0, 0, 0, i ? 0 : 0x80000400).copy(head, h + 32);
  });
  words(0x2, 24, symbols.at, 2, names.at, names.size).copy(head, 32 + load);
  words(0x26, 16, list.at, list.size).copy(head, 32 + load + 24);
  return Buffer.concat(parts);
}
/** Records of an .eh_frame: a CIE, which describes no function, and an entry for one. */
const CIE = words(0x14, 0, 1, 0, 0, 0);
const FDE = words(0x14, 0x1c, 0, 0, 0x20, 0);
const INFO: Section = ["__unwind_info", Buffer.alloc(64)];

test("[-RX-1/coverage-overview] a Mach-O file without function starts is partial, and names its unwind tables, when they have entries for functions", async () => {
  // the committed macOS programs: an __eh_frame of 24 bytes has room for a CIE only
  let [slices, debug] = [0, 0];
  for (const [f, { format, slices: of }] of Object.entries(LAYOUT) as [string, Any][]) {
    if (!format.startsWith("macho")) continue;
    // of each slice: what was not read, and what the list of symbols leaves out (the -g programs)
    const said: { unread: string[]; notes: string[] }[] = of.map(({ sections }: Any, i: number) => {
      const names = sections
        .filter((x: Any) => x.name === "__unwind_info" || (x.name === "__eh_frame" && x.size > 24))
        .map((x: Any) => x.name);
      const stabs = STABS[f]![i]!;
      return {
        unread: [`${STARTS}; ${unwind(names)}`],
        notes: stabs ? [`${stabs} debugger entries (stabs) of the symbol table are not listed`] : [],
      };
    });
    const ctx = { workspace: join(REAX, "fixtures", "bin") };
    const whole = await runOperation("inventory.overview", { path: f }, ctx);
    // of a universal file, each note names its slice
    const named = (part: "unread" | "notes") =>
      said.flatMap((x, i) => x[part].map((s) => (of.length > 1 ? `${of[i].arch}: ${s}` : s)));
    assert.deepEqual([whole.coverage, whole.limitations], ["partial", [...named("unread"), ...named("notes")]], f);
    if (said.some((x) => x.notes.length)) debug++;
    for (const [i, { arch }] of of.entries())
      for (const op of ["inventory.symbols", "inventory.procedures"]) {
        const r = await runOperation(op, { path: f, arch }, ctx);
        const own = [...said[i]!.unread, ...said[i]!.notes];
        assert.deepEqual([r.coverage, r.limitations], ["partial", own], `${op}: ${f} ${arch}`);
        slices++;
      }
  }
  assert.deepEqual([slices, debug], [14, 2], "two operations over seven slices; two programs with debugger entries");
  await withDir(async (run) => {
    const partial: [string, Section[], string[]][] = [
      ["an __unwind_info", [INFO], ["__unwind_info"]],
      ["both", [INFO, ["__eh_frame", Buffer.concat([CIE, FDE])]], ["__unwind_info", "__eh_frame"]],
      ["an entry after two CIEs", [["__eh_frame", Buffer.concat([CIE, CIE, FDE])]], ["__eh_frame"]],
      [
        "the second of two sections",
        [
          ["__eh_frame", CIE],
          ["__eh_frame", Buffer.concat([CIE, FDE])],
        ],
        ["__eh_frame"],
      ],
      ["a record that runs past its section", [["__eh_frame", words(0x100, 0, 0, 0)]], ["__eh_frame"]],
      ["an object file's table", [["__compact_unwind", Buffer.alloc(32)]], ["__compact_unwind"]],
    ];
    for (const [what, sections, names] of partial)
      await agree(run, macho(sections), "partial", [`${STARTS}; ${unwind(names)}`], what);
    // a table that lies past the end of the file: what its records are is not known
    const past = macho([["__eh_frame", CIE]]);
    past.writeUInt32LE(0x7ffffff0, 104 + 80 + 48);
    const cut = await run("inventory.procedures", past);
    assert.deepEqual([cut.coverage, cut.limitations], ["partial", [`${STARTS}; ${unwind(["__eh_frame"])}`]]);
    // a name that is not found is then not said to be absent
    const none = await run("read.symbol", macho([INFO]), { name: "_c" });
    assert.deepEqual([none.data.found, none.coverage], [false, "partial"]);
    // a debug-only copy has the tables' headers without their bytes
    const debug = macho([INFO, ["__eh_frame", Buffer.concat([CIE, FDE])]], { debug: true });
    const gone = "the unwind tables (__unwind_info, __eh_frame) have no bytes in this file";
    await agree(run, debug, "partial", [`${STARTS}; ${gone}`], "a debug-only copy");
  });
});

test("[-RX-1/coverage-overview] in a dSYM that keeps the bytes of its __eh_frame, a section whose offset is 0 has no bytes in the file, and an unwind table among them is said to have none", async () => {
  await withDir(async (run) => {
    // as dsymutil-18 writes one for x86_64: __TEXT has bytes in the file, those of __eh_frame, and the other
    // sections in it have the offset 0, where the file's header is
    const b = macho([INFO, ["__eh_frame", CIE]], { debug: "__eh_frame" });
    const [{ sections, segments }] = (await run("inventory.segments", b)).data.slices;
    const at = b.indexOf(CIE);
    assert.deepEqual([segments[0].offset, segments[0].fileSize], [at, CIE.length]);
    assert.deepEqual(
      sections.map((x: Any) => [x.name, x.size, x.offset, x.fileSize]),
      [
        ["__text", 0x40, null, 0],
        ["__unwind_info", 64, null, 0],
        ["__eh_frame", CIE.length, at, CIE.length],
      ],
    );
    assert.equal((await run("read.address", b, { offset: 0 })).data.section, null, "the header is in no section");
    const none = `${STARTS}; the unwind table (__unwind_info) has no bytes in this file`;
    await agree(run, b, "partial", [none], "a dSYM with an __eh_frame");
  });
});

test("[+RX-1/coverage-overview] a Mach-O file without function starts is complete where no unwind table has an entry for a function, and with them whatever else it has", async () => {
  await withDir(async (run) => {
    const complete: [string, Section[]][] = [
      ["no unwind table", []],
      ["a CIE only", [["__eh_frame", CIE]]],
      ["a CIE and an end marker", [["__eh_frame", Buffer.concat([CIE, words(0, 0), FDE])]]],
      [
        "empty tables",
        [
          ["__unwind_info", Buffer.alloc(0)],
          ["__eh_frame", Buffer.alloc(0)],
        ],
      ],
    ];
    for (const [what, sections] of complete) await agree(run, macho(sections), "complete", [STARTS], what);
    const both = macho([INFO, ["__eh_frame", Buffer.concat([CIE, FDE])]], { starts: true });
    await agree(run, both, "complete", [], "function starts");
    const { items } = (await run("inventory.procedures", both)).data;
    assert.deepEqual(
      items.map((p: Any) => [p.name, p.size]),
      [
        ["_a", 0x20],
        ["_b", 0x20],
      ],
    );
  });
});

test("[-RX-1/coverage-overview] 20,000 sections that share one long __eh_frame without an entry for a function cost no more than the file's size", async () => {
  // 2 MiB of the shortest records that are CIEs
  const records = Buffer.alloc(2 * 1024 * 1024);
  for (let o = 0; o < records.length; o += 8) records.writeUInt32LE(4, o);
  const shared: Section[] = Array.from({ length: 20_000 }, (_, i) => ["__eh_frame", i ? null : records]);
  await withDir(async (run) => {
    await agree(run, macho([["__eh_frame", records]]), "complete", [STARTS], "one section");
    const b = macho(shared);
    const before = process.cpuUsage();
    const r = await run("inventory.procedures", b);
    const { user, system } = process.cpuUsage(before);
    assert.deepEqual([r.coverage, r.limitations], ["partial", [`${STARTS}; ${unwind(["__eh_frame"])}`]]);
    assert.ok(user + system < 2_000_000 * SLOW, `${(user + system) / 1e6} s of processor time`);
  });
});

/** A section of code at 0x1000, and three functions in it. */
const TEXT: ElfSection = { name: ".text", flags: 6, data: Buffer.alloc(0x40), addr: 0x1000n };
const three = ["one", "two", "three"].map((name, i) => ({ name, value: 0x1000 + i * 16, size: 16, section: 1 }));

test("[-RX-1/coverage-overview] an ELF file without .symtab is partial, and names its compressed symbol table and, for ARM, its unwind table, which are not read", async () => {
  const packed = { name: ".gnu_debugdata", data: Buffer.from("fd377a585a000004", "hex") }; // what xz data starts with
  const exidx = { name: ".ARM.exidx", type: 0x70000001, data: words(0x7ffff000, 1), addr: 0x2000n };
  const NAMES = "the compressed symbol table (.gnu_debugdata) also has function names and was not read";
  await withDir(async (run) => {
    const file = (sections: ElfSection[], machine?: number) => elf(DYN, [TEXT, ...sections], three, undefined, machine);
    for (const [what, b, says] of [
      ["a compressed symbol table", file([packed]), [NAMES]],
      ["ARM's unwind table", file([exidx], ARM), [unwind([".ARM.exidx"])]],
      ["both", file([exidx, packed], ARM), [NAMES, unwind([".ARM.exidx"])]],
      [
        "a debug-only copy",
        file([{ ...packed, type: 8, data: undefined, size: 8 }]),
        [NAMES.replace(/also.*/, "has no bytes in this file")],
      ],
    ] as [string, Buffer, string[]][]) {
      await agree(run, strip(b), "partial", [...says, STRIPPED], what);
      // a name that is not found is then not said to be absent
      const none = await run("read.symbol", strip(b), { name: "four" });
      assert.deepEqual([none.data.found, none.coverage], [false, "partial"], what);
      // with .symtab, which names every function, they have nothing to add
      await agree(run, b, "complete", [], `${what}, and .symtab`);
    }
    // an object file
    const NOTES = [
      "no .symtab (stripped): nothing else in an object file names its functions",
      "this is an object file: an address is an offset in the symbol's section",
    ];
    const object = strip(elf(REL, [TEXT, exidx], [], undefined, ARM));
    await agree(run, object, "partial", [unwind([".ARM.exidx"]), ...NOTES], "an object file");
    // nothing is said of an empty one, nor on another machine of a section with that name
    const other = file([{ ...packed, data: Buffer.alloc(0) }, exidx]);
    await agree(run, strip(other), "complete", [STRIPPED], "an empty table, and x86-64");
  });
});

/** The start of Go's function table (Go 1.20 and later): the number of functions follows its first 8 bytes. */
const table = (functions: number, version = 0xfffffff1) =>
  Buffer.concat([words(version), Buffer.from([0, 0, 1, 8]), words(functions, 0)]);
/** An ELF program with this section and no symbol table: .symtab gets another type and name. */
function stripped(section: ElfSection): Buffer {
  const b = elf(EXEC, [{ name: ".text", data: Buffer.alloc(16), addr: 0x1000n }, section]);
  b.writeUInt32LE(1, 64 + 3 * 64 + 4);
  b.write("X", b.lastIndexOf(".symtab"), "latin1");
  return b;
}
/** The file offset of a 64-bit Mach-O file's LC_SYMTAB. */
function symtab(b: Buffer): number {
  let p = 32;
  while (b.readUInt32LE(p) !== 0x2) p += b.readUInt32LE(p + 4);
  return p;
}
/** A universal binary of these Mach-O files. */
function universal(files: Buffer[]): Buffer {
  const head = Buffer.alloc(0x4000);
  head.writeUInt32BE(0xcafebabe, 0);
  head.writeUInt32BE(files.length, 4);
  let end = head.length;
  files.forEach((f, i) => {
    [f.readUInt32LE(4), f.readUInt32LE(8), end, f.length, 0].forEach((x, k) => {
      head.writeUInt32BE(x, 8 + i * 20 + k * 4);
    });
    end += f.length;
  });
  return Buffer.concat([head, ...files]);
}

test("[-RX-1/coverage-overview] a Go program without a symbol table is partial, and names Go's function table, which inventory.go reads", async () => {
  await withDir(async (run) => {
    const listed = async (b: Buffer) => (await run("inventory.go", b, { limit: 1 })).data.page.total;
    const linux = extra("go-hello-x86_64-linux");
    const rest = [STRIPPED, COVER("less than 0.1")];
    await agree(run, linux, "partial", [GO(".gopclntab") + LISTED, ...rest], "a stripped Linux program");
    assert.ok((await listed(linux)) > 1000);
    // the macOS program, whose symbol table names every function, with none and with a few of its symbols
    const mac = extra("go-symtab-aarch64-macos");
    const total = await listed(mac);
    for (const left of [0, 60]) {
      const b = Buffer.from(mac);
      b.writeUInt32LE(left, symtab(b) + 12);
      const { page } = (await run("inventory.procedures", b)).data;
      assert.ok(left ? page.total > 0 && page.total < total : page.total === 0, `${page.total} of ${total}`);
      await agree(run, b, "partial", [GO("__gopclntab") + LISTED, STARTS], `${left} symbols`);
      assert.equal(await listed(b), total);
    }
    // in a universal binary inventory.go reads the first slice only
    const [arm, intel] = [Buffer.from(mac), Buffer.from(mac)];
    for (const b of [arm, intel]) b.writeUInt32LE(0, symtab(b) + 12);
    intel.writeUInt32LE(0x01000007, 4);
    const first = `${GO("__gopclntab")} here: use inventory.go, which reads the file's first slice`;
    const fat = universal([arm, intel]);
    const skipped = "only the aarch64 slice was looked at; the file also has x86_64: name one with arch";
    for (const op of ["inventory.symbols", "inventory.procedures"]) {
      const r = await run(op, fat);
      assert.deepEqual([r.coverage, r.limitations], ["partial", [skipped, first, STARTS]], `${op}: a universal binary`);
    }
    // the overview is about both slices, and names the one that each note is about
    const both = await run("inventory.overview", fat);
    const named = [first, STARTS].flatMap((s) => ["aarch64", "x86_64"].map((arch) => `${arch}: ${s}`));
    assert.deepEqual([both.coverage, both.limitations], ["partial", named]);
    const second = await run("inventory.procedures", fat, { arch: "x86_64" });
    assert.deepEqual([second.coverage, second.limitations], ["partial", [first, STARTS]]);
    const unknown = Buffer.from(mac);
    unknown.writeUInt32LE(0xfffffffb, unknown.indexOf(Buffer.from([0xf1, 0xff, 0xff, 0xff, 0, 0, 4, 8])));
    const counts = [await listed(universal([arm, unknown])), await listed(universal([unknown, arm]))];
    assert.deepEqual(counts, [total, 0]);
    // a table of a version that inventory.go does not read: of an older Go, or changed on purpose
    const other = Buffer.from(linux);
    other.writeUInt32LE(0xfffffffb, other.indexOf(Buffer.from([0xf1, 0xff, 0xff, 0xff, 0, 0, 1, 8])));
    await agree(run, other, "partial", [GO(".gopclntab"), ...rest], "another version");
    assert.equal(await listed(other), 0);
    // the section's name in position-independent files up to Go 1.25; a debug-only copy of it, and one past the
    // end of the file
    const name = ".data.rel.ro.gopclntab";
    await agree(run, stripped({ name, data: table(5) }), "partial", [GO(name) + LISTED, STRIPPED], name);
    const gone = `the Go function table (${name}) has no bytes in this file`;
    await agree(run, stripped({ name, type: 8, size: 64 }), "partial", [gone, STRIPPED], gone);
    const past = await run("inventory.procedures", stripped({ name, data: table(5), offset: 0x7ffffff0 }));
    assert.deepEqual([past.coverage, past.limitations], ["partial", [GO(name), STRIPPED]]);
  });
});

test("[-RX-1/coverage-overview] a stripped Go program for Linux is partial and names Go's function table, which inventory.go reads, also when the linker named no section after it", async () => {
  await withDir(async (run) => {
    const rest = [STRIPPED, COVER("less than 0.1")];
    // the system's linker makes the table a part of .data.rel.ro in a position-independent program
    const b = extra("go-hello-x86_64-linux");
    const { total } = (await run("inventory.go", b, { limit: 1 })).data.page;
    b.write(".rodata.go", b.lastIndexOf(".gopclntab\0", undefined, "latin1"), "latin1");
    await agree(run, b, "partial", [GO_PE + LISTED, ...rest], "by its build information");
    assert.equal((await run("inventory.go", b, { limit: 1 })).data.page.total, total);
    const mark = Buffer.from("\xff Go buildinf:", "latin1");
    assert.equal(b.indexOf(mark), b.lastIndexOf(mark));
    b.fill(0, b.indexOf(mark), b.indexOf(mark) + mark.length);
    await agree(run, b, "partial", [GO_PE + LISTED, ...rest], "by its module data, without build information");
    // no module data agrees with a table that counts one function more
    b.writeUInt32LE(b.readUInt32LE(tableIn(b) + 8) + 1, tableIn(b) + 8);
    await agree(run, b, "complete", rest, "a table that nothing confirms");
    // before Go 1.13 there is no build information, and inventory.go does not read the table: two functions, and the
    // address where the second ends
    const old = Buffer.concat([words(0xfffffffb), Buffer.from([0, 0, 1, 8]), words(2, 0)]);
    const entries = words(0x1000, 0, 64, 0, 0x1010, 0, 96, 0, 0x1020, 0, 0, 0);
    const data = Buffer.concat([Buffer.alloc(32), old, entries]);
    const relro = (d: Buffer): ElfSection => ({ name: ".data.rel.ro", flags: 3, data: d, addr: 0x4000n });
    await agree(run, strip(elf(EXEC, [TEXT, relro(data)], three)), "partial", [GO_PE, STRIPPED], "an older Go");
    // a program that carries another in its data
    const carrier = strip(elf(EXEC, [TEXT, { ...relro(extra("go-hello-x86_64-linux")), flags: 2 }], three));
    assert.ok(tableIn(carrier) > 0);
    await agree(run, carrier, "complete", [STRIPPED], "a Go program carried as data");
  });
});

test("[-RX-1/coverage-overview] a Go program for Windows is partial, and names Go's function table, which no section is named after: its build information names a Go version", async () => {
  const PE = GO_PE + LISTED;
  await withDir(async (run) => {
    const b = extra("go-hello-x86_64-windows.exe");
    await agree(run, b, "partial", [PE, LEAVES, UNSIZED(1)], "a stripped program");
    const listed = (await run("inventory.go", b, { limit: 1 })).data.page.total;
    const { page } = (await run("inventory.procedures", b, { limit: 1 })).data;
    assert.ok(page.total > 1000 && page.total < listed, `${page.total} of ${listed}`);
    // a function that only Go's table names is not said to be absent
    const none = await run("read.symbol", b, { name: "internal/abi.NoEscape" });
    const nameless = `${page.total} procedures are listed without a name: the one asked for may be among them`;
    const want = [false, "partial", [PE, LEAVES, UNSIZED(1), nameless]];
    assert.deepEqual([none.data.found, none.coverage, none.limitations], want);
    // the symbol table that the other program has is not read either
    const COFF = /^the COFF symbol table \(\d+ entries\) is not read yet$/;
    for (const op of OPS) {
      const r = await run(op, extra("go-symtab-x86_64-windows.exe"));
      assert.deepEqual([r.coverage, r.limitations.slice(1)], ["partial", [PE, LEAVES, UNSIZED(1)]], op);
      assert.match(r.limitations[0]!, COFF, op);
    }
    // its libraries, imports and exports are read whole
    const native = await run("inventory.native", b);
    assert.deepEqual([native.coverage, native.limitations], ["complete", []]);
  });
});

test("[+RX-1/coverage-overview] nothing is said of Go's function table for a PE file that is no Go program, also when it holds what Go's build information starts with", async () => {
  const magic = Buffer.concat([Buffer.from("\xff Go buildinf:", "latin1"), Buffer.from([8, 2]), Buffer.alloc(16)]);
  const named = (version: string) => Buffer.concat([magic, Buffer.from([version.length]), Buffer.from(version)]);
  // in writable data, where a Go program has its own: .idata, the last section, is zeros from here on
  const held = (version: string, record = named(version), at = 0x500) => {
    const b = Buffer.from(makePe64());
    assert.ok(b.subarray(at).every((x) => x === 0) && b.length === 0x600);
    b.set(record, at);
    return b;
  };
  await withDir(async (run) => {
    await agree(run, Buffer.from(makePe64()), "complete", [NO_PDATA], "no build information");
    await agree(run, held("", magic, 0x600 - magic.length), "complete", [NO_PDATA], "its first bytes only");
    // after the end of the program it is another one's
    const after = Buffer.concat([Buffer.from(makePe64()), named("go1.27.5"), Buffer.alloc(64)]);
    await agree(run, after, "complete", [NO_PDATA], "a Go program that it carries");
    await agree(run, held("unknown"), "complete", [NO_PDATA], "no Go version");
    // inventory.go reads the table of Go 1.16 and later
    for (const version of ["go1.13", "go1.15.15", "go1.9rc2"])
      await agree(run, held(version), "partial", [GO_PE, NO_PDATA], version);
    for (const version of ["go1.16", "go1.16beta1", "go1.27.5", "go1.100", "devel go1.15-0123456789 linux/amd64"])
      await agree(run, held(version), "partial", [GO_PE + LISTED, NO_PDATA], version);
  });
});

/** The committed Go program for Windows without its build information: the 14 bytes that mark it are zeros. */
function unmarked(): Buffer {
  const b = extra("go-hello-x86_64-windows.exe");
  const mark = Buffer.from("\xff Go buildinf:", "latin1");
  assert.equal(b.indexOf(mark), b.lastIndexOf(mark));
  return b.fill(0, b.indexOf(mark), b.indexOf(mark) + mark.length);
}
/** Where Go's function table starts in it: the version, two zeros, 1 for x86, and the size of a pointer. */
const tableIn = (b: Buffer) => b.indexOf(Buffer.from([0xf1, 0xff, 0xff, 0xff, 0, 0, 1, 8]));

test("[-RX-1/coverage-overview] a Go program for Windows without build information is partial and names Go's function table, which its own module data points at", async () => {
  await withDir(async (run) => {
    const b = unmarked();
    await agree(run, b, "partial", [GO_PE + LISTED, LEAVES, UNSIZED(1)], "no build information");
    const none = await run("read.symbol", b, { name: "internal/abi.NoEscape" });
    assert.deepEqual([none.data.found, none.coverage], [false, "partial"], "a function that only Go's table names");
    // the count that the table's header gives, which is how many inventory.go lists
    const { page } = (await run("inventory.go", b, { limit: 1 })).data;
    assert.equal(page.total, Number(b.readBigUInt64LE(tableIn(b) + 8)));
    // a record that names no version, as an obfuscator leaves it, tells as little
    const named = extra("go-hello-x86_64-windows.exe");
    const version = named.indexOf("go1.", named.indexOf("\xff Go buildinf:", 0, "latin1"), "latin1");
    named.write("xx9.", version, "latin1");
    await agree(run, named, "partial", [GO_PE + LISTED, LEAVES, UNSIZED(1)], "no Go version");
  });
});

test("[+RX-1/coverage-overview] a Go function table in a Windows file that no module data points at, and one of a whole Go program that the file carries, say nothing of its own functions", async () => {
  await withDir(async (run) => {
    // the header counts one function more than the module data, so the two do not agree
    const b = unmarked();
    b.writeUInt32LE(b.readUInt32LE(tableIn(b) + 8) + 1, tableIn(b) + 8);
    await agree(run, b, "complete", [LEAVES, UNSIZED(1)], "a table that nothing confirms");
    // makePe64's second section, .idata, is its last: here it holds the program too
    const own = Buffer.from(makePe64());
    const carrier = Buffer.concat([own, unmarked()]);
    const section = own.indexOf(".idata\0\0", 0, "latin1");
    for (const field of [8, 16])
      carrier.writeUInt32LE(carrier.length - own.readUInt32LE(section + 20), section + field);
    assert.ok(tableIn(carrier) > own.length);
    await agree(run, carrier, "complete", [NO_PDATA], "a program carried as data");
  });
});

/** An ELF program with these functions in it: [address, size] of each. */
const program = (sections: ElfSection[], functions: [number, number][], type = EXEC) =>
  elf(
    type,
    sections,
    functions.map(([value, size], i) => ({ name: `f${i}`, value, size, section: 1 })),
  );
const code = (size: number, addr = 0x1000n): ElfSection => ({
  name: ".text",
  flags: 6,
  data: Buffer.alloc(size),
  addr,
});

test("[-RX-1/coverage-overview] an ELF program whose listed functions cover less than half of its code says how much, and is still complete", async () => {
  await withDir(async (run) => {
    for (const [what, b, share] of [
      ["one function", program([code(100)], [[0x1000, 25]]), "25.0"],
      [
        "ranges that repeat, overlap and lie in each other count once",
        program(
          [code(100)],
          [
            [0x1000, 20],
            [0x1000, 20],
            [0x1008, 4],
            [0x100a, 20],
          ],
        ),
        "30.0",
      ],
      [
        "what lies outside the code does not count",
        program(
          [code(100), { name: ".rodata", data: Buffer.alloc(500), addr: 0x2000n }],
          [
            [0x105a, 90],
            [0x2000, 500],
          ],
        ),
        "10.0",
      ],
      ["over two sections of code", program([code(100), code(100, 0x1064n)], [[0x103c, 80]]), "40.0"],
      ["between two sections of code", program([code(100), code(100, 0x2000n)], [[0x1050, 0xfb4]]), "12.0"],
      ["just under half", program([code(1000)], [[0x1000, 499]]), "49.9"],
      ["one byte of a thousand", program([code(1000)], [[0x1000, 1]]), "0.1"],
      ["one byte of ten thousand", program([code(10_000)], [[0x1000, 1]]), "less than 0.1"],
      ["no function", program([code(100)], []), "less than 0.1"],
    ] as [string, Buffer, string][])
      await agree(run, b, "complete", [COVER(share)], what);
    // addresses that a JavaScript number does not hold, as in a kernel
    const kernel = elf(
      EXEC,
      [code(100, 0xffffffff81000000n)],
      [{ name: "f", value: 0xffffffff81000030n, size: 30, section: 1 }],
    );
    const high = await run("inventory.procedures", kernel);
    assert.equal(high.limitations.at(-1), COVER("30.0"));
    // without a symbol table for the linker, and with a function whose size is not known
    const some = strip(
      program(
        [code(100)],
        [
          [0x1000, 20],
          [0x1040, 0],
        ],
      ),
    );
    const r = await run("inventory.procedures", some);
    assert.deepEqual([r.coverage, r.limitations.at(-1)], ["complete", COVER_SIZED("20.0")]);
    // where that is so of all of them, as in a library that has only _init and _fini, the share says nothing of them
    const none = await run("inventory.procedures", strip(program([code(100)], [[0x1000, 0]])));
    assert.deepEqual(
      [none.data.page.total, none.coverage, none.limitations.at(-1)],
      [1, "complete", COVER_SIZED("less than 0.1")],
    );
    // without section headers, by its executable segment; a stack marked executable is no code
    const segments = (...of: number[][]) => {
      const b = program([code(100)], []);
      b.fill(0, 40, 48);
      b.fill(0, 60, 64);
      b.writeBigUInt64LE(BigInt(b.length), 32);
      b.writeUInt16LE(56, 54);
      b.writeUInt16LE(of.length, 56);
      const heads = of.map(([type, flags, size]) =>
        words(type!, flags!, 0, 0, 0x1000, 0, 0x1000, 0, size!, 0, size!, 0, 1, 0),
      );
      return Buffer.concat([b, ...heads]);
    };
    const bare = await run("inventory.procedures", segments([1, 5, 200], [1, 6, 100]));
    const NONE = "no section headers";
    assert.deepEqual([bare.data.page.total, bare.limitations], [0, [NONE, COVER("less than 0.1")]]);
    const stack = await run("inventory.procedures", segments([1, 6, 200], [0x6474e551, 7, 100]));
    assert.deepEqual(stack.limitations, [NONE]);
  });
});

test("[+RX-1/coverage-overview] nothing is said of how much of the code an ELF file's functions cover when it is half or more, when the file has no code, and of an object file", async () => {
  await withDir(async (run) => {
    for (const [what, b] of [
      ["half", program([code(100)], [[0x1000, 50]])],
      [
        "all, by functions that overlap",
        program(
          [code(100)],
          [
            [0x1000, 60],
            [0x1020, 200],
          ],
        ),
      ],
      ["no code", program([{ name: ".data", flags: 3, data: Buffer.alloc(100), addr: 0x1000n }], [])],
      ["code of no size", program([code(0)], [])],
    ] as [string, Buffer][])
      await agree(run, b, "complete", [], what);
    const NOTE = "this is an object file: an address is an offset in the symbol's section";
    await agree(run, program([code(100, 0n)], [[0, 1]], REL), "complete", [NOTE], "an object file");
  });
});

test("[-RX-1/coverage-overview] a Go library without .symtab is partial, and names Go's function table, however many functions the C code in it exports; a table that counts no function adds nothing", async () => {
  // .dynsym has the three functions of the C code
  const library = (count: number) => strip(elf(DYN, [TEXT, { name: ".gopclntab", data: table(count) }], three));
  await withDir(async (run) => {
    for (const count of [1, 3, 4])
      await agree(run, library(count), "partial", [GO(".gopclntab") + LISTED, STRIPPED], `${count} functions of Go`);
    await agree(run, library(0), "complete", [STRIPPED], "none");
  });
});

test("[+RX-1/coverage-overview] a Go program whose symbol table names every function is complete, and says nothing of Go's own table", async () => {
  for (const [f, notes] of [
    ["go-symtab-x86_64-linux", []],
    ["go-symtab-aarch64-macos", [STARTS]],
  ] as const) {
    const b = extra(f);
    await withDir(async (run) => {
      await agree(run, b, "complete", [...notes], f);
      const { page } = (await run("inventory.procedures", b)).data;
      assert.ok(page.total >= (await run("inventory.go", b, { limit: 1 })).data.page.total, f);
    });
  }
});

/** Parts of a WebAssembly module: a name, a section, and the start of every module. */
const name = (s: string) => [...leb(s.length), ...Buffer.from(s, "latin1")];
const part = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
const WASM = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
/** A WebAssembly object file with one function, `g`, as clang-18 --target=wasm32 -c lays it out, and this
 * content after the version of its "linking" section. */
function object(content: number[]): Buffer {
  return Buffer.from([
    ...WASM,
    ...part(1, [1, 0x60, 0, 1, 0x7f]),
    ...part(2, [1, ...name("env"), ...name("__linear_memory"), 2, 0, 0]),
    ...part(3, [1, 0]),
    ...part(10, [1, 4, 0, 0x41, 7, 0x0b]),
    ...part(0, [...name("linking"), 2, ...content]),
  ]);
}

test("[-RX-1/coverage-overview] a WebAssembly object file is partial: the names in its linking section are not read", async () => {
  // a symbol table (8) of one symbol: a function (0) without flags, index 0, "g". llvm-nm-18 on these bytes
  // prints "00000001 T g"
  const b = object([8, 6, 1, 0, 0, 0, 1, 0x67]);
  const LINKING = "this is an object file: the names in its linking section were not read";
  await withDir(async (run) => {
    for (const op of OPS) {
      const r = await run(op, b);
      assert.deepEqual([r.coverage, r.limitations[0]], ["partial", LINKING], op);
    }
    const g = await run("read.symbol", b, { name: "g" });
    assert.deepEqual([g.data.found, g.coverage], [false, "partial"]);
    // one with nothing but a version, as for a source file that defines and uses nothing, has no names
    for (const op of OPS) {
      const r = await run(op, object([]));
      assert.equal(r.coverage, "complete", op);
      assert.ok(!r.limitations.includes(LINKING), op);
    }
  });
});

test("[+RX-1/coverage-overview] a WebAssembly function's address is an offset in the file, and the note names LLVM only where llvm-nm counts the same way", async () => {
  /** A linked module that exports one function, g, with a custom section before the others or after them. */
  const linked = (first: number[] = [], last: number[] = []) =>
    Buffer.from([
      ...WASM,
      ...first,
      ...part(1, [1, 0x60, 0, 1, 0x7f]),
      ...part(3, [1, 0]),
      ...part(7, [1, ...name("g"), 0, 0]),
      ...part(10, [1, 4, 0, 0x41, 7, 0x0b]),
      ...last,
    ]);
  const custom = (title: string, content: number[]) => part(0, [...name(title), ...content]);
  await withDir(async (run) => {
    // the second value is what llvm-nm-18 prints for g: its offset in the file, or in the code section's contents
    for (const [b, nm, kind] of [
      [linked(), 0x1d, null],
      [linked([], custom("producers", [0])), 0x1d, null],
      [object([8, 6, 1, 0, 0, 0, 1, 0x67]), 1, "an object file"],
      [linked(custom("dylink.0", [1, 4, 0, 0, 0, 0])), 1, "a module for dynamic linking"],
      [linked(custom("dylink", [0, 0, 0, 0, 0])), 1, "a module for dynamic linking"],
    ] as const) {
      const contents = b.lastIndexOf(Buffer.from([1, 4, 0, 0x41, 7, 0x0b])); // a count of functions, then g
      const r = await run("inventory.procedures", b);
      assert.deepEqual(
        r.data.items.map((x: Any) => [x.addr, x.size]),
        [[`0x${(contents + 1).toString(16)}`, 5]],
      );
      assert.equal(contents + 1, kind ? contents + nm : nm);
      const llvm = kind
        ? `; in ${kind} llvm-nm counts from the start of that section's contents`
        : ", as LLVM places them";
      assert.equal(
        r.limitations.at(-1),
        `wasm addresses are file offsets of each function's entry in the code section (its size field${llvm}); data symbols have no address`,
      );
    }
  });
});

test("[+RX-1/coverage-overview] [+rea.tool/list_names] a delay-load table whose descriptors have attributes 0 is read whole: they hold addresses for an image below 4 GiB, and RVAs for one above, whose addresses do not fit them", async () => {
  /** A PE32+ file, in whose second section (at RVA 0x2000, file offset 0x400) a delay-load directory names
   * one.dll, with a function and an ordinal, by fields that have `add` added to their RVA. */
  const delayed = (image: bigint, attributes: number, add: number): Buffer => {
    const b = Buffer.from(makePe64());
    const at = 0x2000 + b.length - 0x400;
    const field = (o: number) => at + o + add;
    const data = Buffer.concat([
      words(attributes, field(64), 0, field(80), field(80), 0, 0, 0),
      Buffer.alloc(32),
      Buffer.from("one.dll\0\0\0First\0", "latin1"),
      words(field(72), 0, 77, 0x80000000, 0, 0),
    ]);
    const out = Buffer.concat([b, data]);
    out.writeBigUInt64LE(image, 0x70);
    for (const o of [0x170 + 8, 0x170 + 16]) out.writeUInt32LE(out.length - 0x400, o);
    words(at, 64).copy(out, 0xc8 + 13 * 8);
    return out;
  };
  await withDir(async (run) => {
    for (const [what, b] of [
      ["RVAs, above 4 GiB", delayed(0x140000000n, 0, 0)],
      ["RVAs, at 4 GiB", delayed(0x100000000n, 0, 0)],
      ["addresses, below 4 GiB", delayed(0x10000000n, 0, 0x10000000)],
      ["RVAs, and attributes 1", delayed(0x10000000n, 1, 0)],
    ] as const) {
      const { data } = await run("inventory.symbols", b);
      const names = data.items.filter((x: Any) => x.source === "delay-import").map((x: Any) => [x.library, x.name]);
      assert.deepEqual(
        names,
        [
          ["one.dll", "First"],
          ["one.dll", "#77"],
        ],
        what,
      );
      await agree(run, b, "complete", [NO_PDATA], what);
      const native = await run("inventory.native", b);
      assert.deepEqual([native.coverage, native.limitations], ["complete", []], what);
      assert.deepEqual(native.data.slices[0].links, ["KERNEL32.dll", "one.dll"], what);
    }
  });
});
