// inventory.native drops no library and no function without saying so: a record that cannot be read,
// or a list that is cut, leaves the list's flag false and has a limitation of its own.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { elfInfo } from "@re4exa/core/probes/builtin/elf";
import { machoInfo } from "@re4exa/core/probes/builtin/macho";
import { peInfo } from "@re4exa/core/probes/builtin/pe";
import { wasmInfo } from "@re4exa/core/probes/builtin/wasm";
import { makeElf64, makePe64, makeWasm } from "@re4exa/core/testing/gen";
import { runOn } from "@re4exa/core/testing/harness";
import { EXTRA, FACTS_MACHO } from "../scripts/extra-fixtures.ts";
import { runOperation } from "../src/ops/registry.ts";
import { layout } from "../src/readers/layout.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Run = (op: string, b: Uint8Array, args?: Any) => Promise<{ data: Any; coverage: string; limitations: string[] }>;

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-records-"));
  try {
    await body(async (op, b, args = {}) => {
      writeFileSync(join(ws, "target.bin"), b);
      return runOperation(op, { path: "target.bin", ...args }, { workspace: ws, home: join(ws, "home") });
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

interface Want {
  links?: string[];
  linksComplete?: boolean;
  /** Whether each list is complete. */
  exports?: boolean;
  imports?: boolean;
  /** Each matches the limitations. */
  says: RegExp[];
}

/** inventory.native's answer for a file is partial, for these reasons, on these lists only. */
async function partial(run: Run, name: string, b: Uint8Array, want: Want, slice = 0): Promise<Any> {
  const r = await run("inventory.native", b);
  const s = r.data.slices[slice];
  const text = r.limitations.join("\n");
  assert.equal(r.coverage, "partial", name);
  for (const re of want.says) assert.match(text, re, name);
  assert.deepEqual(
    [s.linksComplete, s.exports.complete, s.imports.complete],
    [want.linksComplete ?? true, want.exports ?? true, want.imports ?? true],
    `${name}: ${text}`,
  );
  if (want.links) assert.deepEqual(s.links, want.links, name);
  return s;
}

/** An ELF file from core's generator, and the file offset of its dynamic section's entry `i`. */
function elf(o: Parameters<typeof makeElf64>[0], change: (b: Buffer, entry: (i: number) => number) => void): Buffer {
  const b = Buffer.from(makeElf64(o));
  const dynamic = Number(b.readBigUInt64LE(64 + 2 * 56 + 8)); // the third program header
  change(b, (i) => dynamic + i * 16);
  return b;
}
/** The file offset of section header `i`. */
const section = (b: Buffer, i: number) => Number(b.readBigUInt64LE(40)) + i * 64;
const DYNSTR = 2;
const DYNSYM = 3;
const TEXT = 4;
const DYNAMIC = 5;
const SHSTRTAB = 6;

test("[-RX-1/native-records] ELF: a library or symbol that cannot be read is counted, and its list is not complete", async () => {
  const two = { needed: ["liba.so", "libb.so"] };
  await withDir(async (run) => {
    const lost = {
      links: ["libb.so"],
      linksComplete: false,
      says: [/^1 library names could not be read and are not/m],
    };
    for (const [name, value] of [
      ["outside the file", 0x7fffffffn],
      ["above 2^53", 2n ** 60n],
      ["past the string table, inside the file", 0x200n],
    ] as const)
      await partial(
        run,
        name,
        elf(two, (b, e) => b.writeBigUInt64LE(value, e(0) + 8)),
        lost,
      );

    const cut = elf(two, (b, e) => b.writeBigUInt64LE(4n, e(4) + 8)); // DT_STRSZ: "lib" is left of liba.so
    await partial(run, "a name cut by the string table", cut, {
      links: ["lib"],
      linksComplete: false,
      says: [/^1 library names are cut/m, /^1 library names could not be read/m],
    });
    const long = Buffer.from(makeElf64({ needed: ["l".repeat(4097)] }));
    await partial(run, "a long name", long, { linksComplete: false, says: [/^1 library names are cut/m] });

    // DT_FILTER in place of the second DT_NEEDED
    const filter = elf(two, (b, e) => b.writeBigUInt64LE(0x7fffffffn, e(1)));
    await partial(run, "a filter library", filter, { links: ["liba.so"], linksComplete: false, says: [/DT_FILTER/] });
    const endless = elf(two, (b) => b.writeBigUInt64LE(16n, 64 + 2 * 56 + 32)); // the segment holds one entry
    await partial(run, "no end mark", endless, { links: ["liba.so"], linksComplete: false, says: [/has no end mark/] });
    const none0 = elf(two, (b) => b.writeBigUInt64LE(0n, 64 + 2 * 56 + 32));
    const says = [/^library names unavailable: the dynamic section has no bytes in this file$/m];
    await partial(run, "a dynamic segment of no bytes", none0, { links: [], linksComplete: false, says });
    const twice = elf(two, (b) => b.copy(b, 64 + 56, 64 + 2 * 56, 64 + 3 * 56));
    await partial(run, "two dynamic segments", twice, { linksComplete: false, says: [/^.*2 dynamic segments/m] });

    const none = { exports: false, imports: false };
    const symbols = elf({}, (b) => b.writeUInt32LE(1, section(b, DYNSYM) + 4)); // no longer SHT_DYNSYM
    await partial(run, "a symbol table no section describes", symbols, { ...none, says: [/no section header desc/] });
    const tables = elf({}, (b) => b.copy(b, section(b, DYNSTR), section(b, DYNSYM), section(b, DYNSYM) + 64));
    await partial(run, "two symbol tables", tables, { ...none, says: [/2 dynamic symbol tables, of which/] });
    // five names in the first 10 bytes of .dynstr; those of .text hold no name
    const five = { needed: [], imports: [], exports: ["a", "b", "c", "d", "e"] };
    const link = (from: number, to: number) => (b: Buffer) => b.writeUInt32LE(to, section(b, from) + 40);
    const text = await partial(run, "symbol names in .text", elf(five, link(DYNSYM, TEXT)), {
      ...none,
      says: [/^the dynamic symbol table names no string table: .* unavailable$/m],
    });
    assert.deepEqual(text.exports, { count: 0, names: [], complete: false });
    const other = elf(five, link(DYNSYM, SHSTRTAB));
    await partial(run, "symbol names in .shstrtab", other, { ...none, says: [/^the dynamic section places the dyn/m] });
    const moved = elf(five, (b, e) => b.writeBigUInt64LE(64n, e(1) + 8)); // DT_SYMTAB
    await partial(run, "symbols elsewhere", moved, { ...none, says: [/^the dynamic section places the dynamic sym/m] });
    const empty = elf(five, (b) => b.writeBigUInt64LE(0n, section(b, DYNSYM) + 32));
    await partial(run, "a symbol table of no bytes", empty, { ...none, says: [/no section header describes/] });
    const libraries = elf(two, (b, e) => {
      b.writeBigUInt64LE(2n ** 40n, e(2) + 8); // DT_STRTAB: not in any segment
      link(DYNAMIC, TEXT)(b);
    });
    await partial(run, "library names in .text", libraries, {
      ...none,
      links: [],
      linksComplete: false,
      says: [/^dynamic string table not mapped: library names unavailable$/m],
    });
    const sections = elf({}, (b) => b.writeUInt16LE(TEXT, 62));
    await partial(run, "section names in .text", sections, { says: [/^6 section names could not be read/m] });
    const names = elf({ exports: ["a", "b"] }, (b) =>
      b.writeUInt32LE(0xffffff, Number(b.readBigUInt64LE(section(b, DYNSYM) + 24)) + 2 * 24),
    );
    const s = await partial(run, "a symbol's name", names, { ...none, says: [/^1 dynamic symbols have a name/m] });
    assert.deepEqual(s.exports.names, ["b"]);
  });
});

/** The bytes section header `i` describes. */
function held(b: Buffer, i: number): Buffer {
  const at = Number(b.readBigUInt64LE(section(b, i) + 24));
  return b.subarray(at, at + Number(b.readBigUInt64LE(section(b, i) + 32)));
}
/** An ELF file that has table `i` twice: the dynamic section leads to the first, the section header to a
 * second one at the end of the file, which `change` is given. */
function twice(i: number, change: (copy: Buffer) => void = () => {}): Buffer {
  const b = Buffer.from(makeElf64({ exports: ["one", "two"] }));
  const copy = Buffer.from(held(b, i));
  change(copy);
  b.writeBigUInt64LE(BigInt(b.length), section(b, i) + 24);
  return Buffer.concat([b, copy]);
}
/** An ELF file that is mapped in two segments, which meet inside .dynstr. The second one's bytes are a
 * copy at the end of the file, which `change` is given with the place in it where "two" starts. */
function parted(change: (copy: Buffer, two: number) => void = () => {}): Buffer {
  const b = Buffer.from(makeElf64({ exports: ["one", "two"] }));
  const at = Number(b.readBigUInt64LE(section(b, DYNSTR) + 24)) + 3;
  const copy = Buffer.from(b.subarray(at));
  change(copy, held(b, DYNSTR).indexOf("two") - 3);
  b.writeBigUInt64LE(BigInt(at), 64 + 32); // the first segment ends there
  b.writeUInt32LE(1, 64 + 56); // the second program header: PT_LOAD instead of PT_INTERP
  [b.length, at, at, copy.length].forEach((v, i) => {
    b.writeBigUInt64LE(BigInt(v), 64 + 56 + 8 + i * 8);
  });
  return Buffer.concat([b, copy]);
}

test("[+RX-1/native-records] ELF: two equal copies of a table are one, wherever the segments place their parts", async () => {
  await withDir(async (run) => {
    for (const [name, b] of [
      ["names", twice(DYNSTR)],
      ["symbols", twice(DYNSYM)],
      ["two segments", parted()],
    ] as const) {
      const r = await run("inventory.native", b);
      const s = r.data.slices[0];
      assert.deepEqual([r.coverage, r.limitations.length], ["complete", 1], `${name}: ${r.limitations.join("\n")}`);
      assert.deepEqual([s.exports.names, s.imports.names, s.linksComplete], [["one", "two"], ["puts"], true], name);
      assert.equal((await run("inventory.overview", b)).coverage, "complete", name);
    }
  });
});

test("[-RX-1/native-records] ELF: a second copy of a table that differs in one name, or is not all there, leaves the lists in doubt", async () => {
  const says = [/^the dynamic section places the dynamic symbols or their names elsewhere than the section headers/m];
  const none = { exports: false, imports: false, says };
  await withDir(async (run) => {
    const names = twice(DYNSTR, (copy) => copy.write("x", copy.indexOf("two")));
    assert.deepEqual((await partial(run, "one name", names, none)).exports.names, ["one", "xwo"]);
    const symbols = twice(DYNSYM, (copy) => copy.writeUInt32LE(0, 3 * 24)); // the name of "two"
    assert.deepEqual((await partial(run, "one symbol", symbols, none)).exports.names, ["one"]);
    const second = parted((copy, two) => copy.write("x", two));
    await partial(run, "one name in the second segment", second, none);
    const short = parted();
    short.writeBigUInt64LE(8n, 64 + 56 + 32); // the second segment ends inside .dynstr too
    await partial(run, "names in no segment", short, none);
    const first = makeElf64({ exports: ["one", "two"] }).length;
    const past = parted().subarray(0, first + 8); // a segment past the end of the file can name libraries too
    await partial(run, "names past the end of the file", past, { ...none, linksComplete: false });
  });
});

const PE_DIRS = 0x44 + 20 + 112;
const PE_SECTION = 0x44 + 20 + 240 + 40; // .idata: RVA 0x2000, file offset 0x400

/** A PE32+ file whose data directory `dir` leads to `data`, which is told its own RVA. */
function peWith(dir: number, data: (at: number) => Buffer, o: Parameters<typeof makePe64>[0] = {}): Buffer {
  const b = Buffer.from(makePe64(o));
  const at = 0x2000 + b.length - 0x400;
  const out = Buffer.concat([b, data(at)]);
  out.writeUInt32LE(out.length - 0x400, PE_SECTION + 8);
  out.writeUInt32LE(out.length - 0x400, PE_SECTION + 16);
  out.writeUInt32LE(at, PE_DIRS + dir * 8);
  return out;
}
const u32s = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  v.forEach((x, i) => {
    b.writeUInt32LE(x >>> 0, i * 4);
  });
  return b;
};

test("[-RX-1/native-records] PE: a DLL or function that cannot be read is counted, and its list is not complete", async () => {
  await withDir(async (run) => {
    const lost = { linksComplete: false, imports: false };
    // a delay-load directory of two descriptors, its zero one, then d.dll and a table of one function
    const delayed = (name: number, fn: number) =>
      peWith(13, (at) =>
        Buffer.concat([
          u32s(1, name || at + 96, 0, 0, at + 104, 0, 0, 0),
          u32s(1, at + 96, 0, 0, at + 104, 0, 0, 0),
          Buffer.alloc(32),
          Buffer.from("d.dll\0\0\0"),
          u32s(fn || at + 120, 0, 0, 0),
          Buffer.from("\0\0late\0\0"),
        ]),
      );
    const whole = await run("inventory.native", delayed(0, 0));
    assert.deepEqual([whole.coverage, whole.limitations], ["complete", []]);
    assert.equal(whole.data.slices[0].imports.names.filter((n: string) => n === "d.dll!late").length, 2);

    const dll = await partial(run, "a DLL's name", delayed(0x7ffffff, 0), {
      ...lost,
      says: [/loading: 1 descriptors/],
    });
    assert.deepEqual(dll.links, ["d.dll", "KERNEL32.dll"]);
    const fn = await partial(run, "a function's name", delayed(0, 0x7ffffff), {
      links: ["d.dll", "KERNEL32.dll"],
      imports: false,
      says: [/^import names: 2 could/m],
    });
    assert.deepEqual(fn.imports.names, ["KERNEL32.dll!ExitProcess"]);
    const table = Buffer.from(makePe64());
    table.writeUInt32LE(0x7ffffff, 0x400);
    await partial(run, "a function table", table, {
      links: ["KERNEL32.dll"],
      imports: false,
      says: [/^import tables: the functions of 1 DLLs/m],
    });
    const long = makePe64({ imports: { ["d".repeat(257)]: ["f"] } });
    await partial(run, "a long DLL name", long, { ...lost, says: [/^import names: 1 are cut/m] });
    const directory = Buffer.from(makePe64());
    directory.writeUInt32LE(0x7ffffff, PE_DIRS + 13 * 8);
    await partial(run, "the delay-load directory", directory, { ...lost, says: [/for delay loading not mapped/] });
  });
});

/** An export directory with `tables`: ordinal base 5, then the function, name and index tables. */
const exportsOf = (functions: number, names: number, tables: (at: number) => [number, number, number], data: Buffer) =>
  peWith(0, (at) =>
    Buffer.concat([u32s(0, 0, 0, at + 40, 5, functions, names, ...tables(at)), Buffer.from("own\0"), data]),
  );

test("[+RX-1/native-records] PE: a function exported without a name is listed by its ordinal", async () => {
  await withDir(async (run) => {
    // functions 5, 6 (an ordinal nothing uses), 7 and 8; the one name's index leads to 7
    const data = (at: number) =>
      Buffer.concat([
        u32s(0x1000, 0, 0x1000, 0x1000),
        u32s(at + 68),
        Buffer.from([2, 0, 0, 0]),
        Buffer.from("seven\0\0\0"),
      ]);
    const build = (n: number, index = 0) => {
      const at = 0x2000 + makePe64().length - 0x400;
      return exportsOf(4, n, () => [at + 44, at + 60, index || at + 64], data(at));
    };
    const r = await run("inventory.native", build(1));
    assert.deepEqual([r.coverage, r.limitations], ["complete", []]);
    assert.equal(r.data.slices[0].ownName, "own");
    assert.deepEqual(r.data.slices[0].exports, { count: 3, names: ["#5", "#8", "seven"], complete: true });

    const s = await partial(run, "the index table", build(1, 0x7ffffff), {
      exports: false,
      says: [/^export tables: not all/m],
    });
    assert.deepEqual(s.exports.names, ["seven"]);
    const lost = build(1);
    lost.writeUInt32LE(0x7ffffff, makePe64().length + 60); // the name's address
    const l = await partial(run, "an export's name", lost, {
      exports: false,
      says: [/^export names: 1 could not be read/m],
    });
    assert.deepEqual([l.exports.count, l.exports.names], [3, ["#5", "#8"]]);
  });
});

test("[-RX-1/native-records] PE: an index table that the end of the file cuts leaves the exports in doubt, not the read", async () => {
  // functions 5 to 8, of which three have names; the index table is the last thing in the file
  const build = (at: number) =>
    Buffer.concat([
      u32s(0x1000, 0x1000, 0x1000, 0x1000),
      u32s(at + 72, at + 76, at + 80),
      Buffer.from("a\0\0\0b\0\0\0c\0\0\0"),
      Buffer.from([0, 0, 2, 0, 3, 0]),
    ]);
  const at = 0x2000 + makePe64().length - 0x400;
  const b = exportsOf(4, 3, () => [at + 44, at + 60, at + 84], build(at));
  await withDir(async (run) => {
    const whole = await run("inventory.native", b);
    assert.deepEqual([whole.coverage, whole.data.slices[0].exports.names], ["complete", ["#6", "a", "b", "c"]]);
    const cut = await partial(run, "the last index", b.subarray(0, -1), {
      exports: false,
      says: [/^export tables: not all in the file: functions exported without a name may be missing$/m],
    });
    assert.deepEqual(cut.exports.names, ["a", "b", "c"]);
  });
});

const names = (n: number, p = "f") => Array.from({ length: n }, (_, i) => `${p}${i}`);
/** The whole of what is said when lists are cut and nothing else is missing. */
const CUT =
  /^(exports and imports are the dynamic sy.*\n)?not every name is listed: the lists whose complete field is false are cut$/;
/** Files with more names in a list than core gives (100,000; 10,000 in WebAssembly), all of them read. */
const PAST = 100_001;
const past = {
  elf: () => makeElf64({ exports: names(PAST), imports: names(PAST, "i") }),
  pe: () => makePe64({ exports: names(PAST) }),
  macho: () => machO([symtab(PAST), trie()], symbolData(PAST), trieOf(101, 100, 10)),
  wasmExports: () => makeWasm({ exports: names(10_000) }), // the generator adds an export of its own
  wasmImports: () => wasmImporting(10_001, () => "m"),
};

test("[-RX-1/native-records] a list past 100,000 names says how many there are, in each format", async () => {
  const n = PAST;
  await withDir(async (run) => {
    const e = await partial(run, "elf", past.elf(), { exports: false, imports: false, says: [CUT] });
    assert.deepEqual([e.exports.count, e.imports.count], [n, n]);
    const p = await partial(run, "pe", past.pe(), { exports: false, says: [CUT] });
    assert.equal(p.exports.count, n);
    await partial(run, "pe imports", makePe64({ imports: { "a.dll": names(n), "b.dll": ["g"] } }), {
      links: ["a.dll", "b.dll"],
      imports: false,
      says: [/^import function cap reached: the first 100000 were read$/m],
    });
    const m = await partial(run, "macho", past.macho(), { exports: false, imports: false, says: [CUT] });
    assert.deepEqual([m.exports.count, m.imports.count], [101_000, n]);
    const w = await partial(run, "wasm exports", past.wasmExports(), { exports: false, says: [CUT] });
    assert.equal(w.exports.count, 10_001);
    const i = await partial(run, "wasm imports", past.wasmImports(), { links: ["m"], imports: false, says: [CUT] });
    assert.equal(i.imports.count, 10_001);
  });
});

test("[-RX-1/native-records] a list that is cut is said beside what could not be read", async () => {
  // DT_FILTER in place of DT_NEEDED, and one export more than are listed
  const b = elf({ exports: names(6) }, (f, e) => f.writeBigUInt64LE(0x7fffffffn, e(0)));
  const cut = /^not every name is listed: the lists whose complete field is false are cut$/m;
  await withDir(async (run) => {
    const all = await run("inventory.native", b, { limit: 6 });
    assert.match(all.limitations.join("\n"), /DT_FILTER/);
    assert.doesNotMatch(all.limitations.join("\n"), cut);
    const some = await run("inventory.native", b, { limit: 5 });
    assert.match(some.limitations.join("\n"), /DT_FILTER/);
    assert.match(some.limitations.join("\n"), cut);
    assert.deepEqual(some.data.slices[0].exports, { count: 6, names: names(5), complete: false });
  });
});

test("[-RX-1/native-records] core's probes say how many names they leave out, and of which list", async () => {
  const cut = (n: number, list: string, first: number) => `${n} ${list}, of which the first ${first} are listed`;
  const elfCut = (n: number, list: string, first: number) =>
    `${n} ${list}, of which only the first ${first} are listed`;
  for (const [probe, b, said, lists] of [
    [elfInfo, makeElf64({ imports: names(64) }), [], undefined],
    [elfInfo, makeElf64({ imports: names(120) }), [elfCut(120, "imported symbols", 64)], ["imports"]],
    [
      elfInfo,
      past.elf(),
      [elfCut(PAST, "exported symbols", 100_000), elfCut(PAST, "imported symbols", 64)],
      ["exports", "imports"],
    ],
    [peInfo, past.pe(), ["export names: 100001, of which the first 100000 are listed"], ["exports"]],
    [
      machoInfo,
      past.macho(),
      [`slice arm64: ${cut(101_000, "exports", 100_000)}`, `slice arm64: ${cut(PAST, "imports", 100_000)}`],
      ["exports", "imports"],
    ],
    [wasmInfo, past.wasmExports(), [cut(10_001, "exports", 10_000)], undefined],
    [wasmInfo, past.wasmImports(), [cut(10_001, "imports", 10_000)], undefined],
  ] as const) {
    const { result, limitations = [] } = await runOn(probe, b);
    const r = result as Any;
    assert.deepEqual(
      limitations.filter((l) => /of which/.test(l)),
      said,
      probe.id,
    );
    assert.deepEqual((r.slices?.[0] ?? r).incomplete, lists, probe.id);
  }
});

test("[+RX-1/coverage-overview] a file with more names than core lists is complete in overview, which gives how many there are; it says when names of a Mach-O file are only in its exports trie", async () => {
  await withDir(async (run) => {
    for (const [name, b, defined, undef, links] of [
      ["elf", past.elf(), PAST, PAST, ["libc.so.6"]],
      ["pe", past.pe(), PAST, 1, ["KERNEL32.dll"]],
      ["macho", past.macho(), null, PAST, []], // the names its trie exports have no symbol
      ["wasm exports", past.wasmExports(), 10_001, 1, ["env"]],
      ["wasm imports", past.wasmImports(), 0, 10_001, ["m"]],
      ["wasm modules", wasmImporting(10_002, (i) => (i < 10_001 ? "m" : "late")), 0, 10_002, ["late", "m"]],
    ] as const) {
      const r = await run("inventory.overview", b);
      const { symbols, links: got } = r.data.slices[0];
      const only =
        "101000 exported names are only in the exports trie and are not listed here: inventory.native lists exported names, up to 5000 with limit";
      const said = name === "macho" ? r.limitations : r.limitations.filter((l) => l.includes("exports trie"));
      assert.deepEqual(
        [r.coverage, said],
        name === "macho" ? ["partial", [only]] : ["complete", []],
        `${name}: ${r.limitations.join("\n")}`,
      );
      assert.doesNotMatch(r.limitations.join("\n"), /of which|not every/, name);
      assert.deepEqual([defined === null || symbols.defined, symbols.undefined, got], [defined ?? true, undef, links]);
    }
  });
});

test("[-RX-1/coverage-overview] a file whose libraries or functions were not all read or counted is partial in overview", async () => {
  // core reads the modules of a million imports, and gives at most 10,000 modules
  const million = 1_000_001;
  const records = Buffer.alloc(million * 6, Buffer.from([1, 0x6d, 1, 0x66, 0, 0])); // function m.f
  const size = records.length + 3;
  const section = Buffer.from([2, 0x80 | (size & 0x7f), 0x80 | ((size >> 7) & 0x7f), ...leb3(size >> 14)]);
  await withDir(async (run) => {
    for (const [name, b, said] of [
      ["pe imports", makePe64({ imports: { "a.dll": names(PAST) } }), /^import function cap reached: the first/m],
      ["wasm modules", wasmImporting(10_001, (i) => `m${i}`), /^the links could not all be read$/m],
      [
        "wasm imports",
        Buffer.concat([makeWasm().subarray(0, 8), section, Buffer.from(leb3(million)), records]),
        /^the links could not all be read$/m,
      ],
    ] as const) {
      const r = await run("inventory.overview", b);
      assert.equal(r.coverage, "partial", name);
      assert.match(r.limitations.join("\n"), said, name);
    }
  });
});

const LC_SYMTAB = 2;
const LC_LOAD_DYLIB = 0xc;
const LC_DYLD_INFO_ONLY = 0x80000022;
const LC_DYLD_EXPORTS_TRIE = 0x80000033;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;

/** A thin arm64 Mach-O file. Each command is given the file offsets of the blocks of `data`. */
function machO(commands: ((at: number[]) => number[])[], ...data: Buffer[]): Buffer {
  const place = (at: number[]) => Buffer.concat(commands.map((c) => u32s(...c(at))));
  const size = place(data.map(() => 0)).length;
  let end = 32 + size;
  const at = data.map((d) => {
    end += d.length;
    return end - d.length;
  });
  return Buffer.concat([u32s(0xfeedfacf, 0x100000c, 0, 6, commands.length, size, 0, 0), place(at), ...data]);
}
/** LC_SYMTAB for `n` symbols in block 0, whose string table follows them. */
const symtab =
  (n: number, strings = 4) =>
  (at: number[]) => [LC_SYMTAB, 24, at[0]!, n, at[0]! + n * 16, strings];
/** `n` symbols of one type and name, then the string table: "", "f". */
const symbolData = (n: number, type = 1, name = 1) =>
  Buffer.concat([
    Buffer.alloc(n * 16, Buffer.from([name, 0, 0, 0, type, ...Array(11).fill(0)])),
    Buffer.from("\0f\0\0"),
  ]);
const trie =
  (block = 1, size = 879_409) =>
  (at: number[]) => [LC_DYLD_EXPORTS_TRIE, 16, at[block]!, size];

/** A LEB128 number of three bytes. */
const leb3 = (v: number) => [(v & 0x7f) | 0x80, ((v >> 7) & 0x7f) | 0x80, v >> 14];

/** A WebAssembly module that imports `n` functions named f, each from the module `from` gives. */
function wasmImporting(n: number, from: (i: number) => string): Buffer {
  const record = (m: string) => Buffer.concat([Buffer.from([m.length]), Buffer.from(m), Buffer.from([1, 0x66, 0, 0])]);
  const records = Buffer.concat(Array.from({ length: n }, (_, i) => record(from(i))));
  const section = Buffer.from([2, ...leb3(records.length + 3), ...leb3(n)]);
  return Buffer.concat([makeWasm().subarray(0, 8), section, records]);
}

/** An exports trie of fan[0] * fan[1] * ... names: a node of level k has fan[k] edges. */
function trieOf(...fan: number[]): Buffer {
  const sizes = [...fan.map((n) => 2 + n * 5), 3];
  const counts = [1];
  for (const n of fan) counts.push(counts.at(-1)! * n);
  const starts = [0];
  sizes.forEach((s, k) => {
    starts.push(starts[k]! + s * counts[k]!);
  });
  const edge = (label: number, to: number) => [label, 0, ...leb3(to)];
  const nodes = fan.flatMap((n, k) =>
    Array.from({ length: counts[k]! }, (_, i) =>
      Buffer.from([
        0,
        n,
        ...Array.from({ length: n }, (_, j) => edge(j + 1, starts[k + 1]! + (i * n + j) * sizes[k + 1]!)).flat(),
      ]),
    ),
  );
  return Buffer.concat([...nodes, Buffer.alloc(counts.at(-1)! * 3, Buffer.from([1, 0, 0]))]);
}

test("[-RX-1/native-records] Mach-O: what is not read of a slice is said, for the list it leaves short", async () => {
  await withDir(async (run) => {
    const n = 3;
    const DEFINED = 0x0f;
    const leaf = Buffer.from([1, 0, 0]);
    const one = trieOf(1);
    const file = (size: number, ...t: Buffer[]) => machO([symtab(n), trie(1, size)], symbolData(n), ...t);
    const whole = await run("inventory.native", file(one.length, one));
    assert.deepEqual([whole.coverage, whole.limitations], ["complete", []]);
    assert.deepEqual(whole.data.slices[0].exports, { count: 1, names: ["\x01"], complete: true });

    const noExports = { exports: false };
    const noImports = { imports: false };
    await partial(run, "a trie past the end", file(9_999, one), {
      ...noExports,
      says: [/trie runs past the end of the f/],
    });
    const loop = Buffer.concat([one.subarray(0, 4), Buffer.from([0x80, 0x80, 0]), leaf]); // an edge to the root
    await partial(run, "a loop", file(loop.length, loop), {
      ...noExports,
      says: [/may be missing: 1 nodes of the exports/],
    });
    const cut = file(one.length - 1, one); // the leaf's last byte, its number of edges
    await partial(run, "a cut node", cut, { ...noExports, says: [/may be missing: 1 nodes of the exports/] });
    const tries = machO([symtab(n), trie(1, one.length), trie(1, one.length)], symbolData(n), one);
    await partial(run, "two tries", tries, { ...noExports, says: [/2 exports tries, of which only the last/] });
    const old = machO([symtab(n)], symbolData(n, DEFINED));
    await partial(run, "no trie", old, { ...noExports, says: [/3 external symbols are defined, but without/] });
    const hidden = await run("inventory.native", machO([symtab(n)], symbolData(n, DEFINED | 0x10)));
    assert.equal(hidden.coverage, "complete", "private external symbols are not exports");

    const past = machO([symtab(n, 9_999)], symbolData(n));
    await partial(run, "a symbol table past the end", past, { ...noImports, says: [/symbol table runs past the end/] });
    const outside = machO([symtab(n)], symbolData(n, 1, 99));
    const s = await partial(run, "names", outside, {
      ...noImports,
      says: [/3 imports have a name outside the string/],
    });
    assert.deepEqual(s.imports.names, []);
    const open = machO([symtab(n, 2)], symbolData(n)); // the string table ends inside the name
    await partial(run, "names that are cut", open, { ...noImports, says: [/names of 3 imports are cut/] });
    const tables = machO([symtab(n), symtab(n)], symbolData(n));
    await partial(run, "two symbol tables", tables, {
      ...noImports,
      says: [/2 symbol tables, of which only the last/],
    });
    const prebound = await run("inventory.native", machO([symtab(n)], symbolData(n, 0x0d)));
    assert.equal(prebound.data.slices[0].imports.count, n, "undefined symbols of a prebound file");

    const unbound = await run("inventory.native", machO([() => [LC_DYLD_CHAINED_FIXUPS, 16, 0, 0]]));
    const nothing = { count: 0, names: [], complete: true };
    assert.deepEqual([unbound.coverage, unbound.data.slices[0].imports], ["complete", nothing], "no fixups");
    for (const [field, table] of [
      [5, "bind"],
      [9, "lazy bind"],
    ] as const) {
      const says = [new RegExp(`the ${table} table could not be read past byte 0 of 8: a bind has no name$`, "m")];
      const info: number[] = Array.from({ length: 12 }, (_, i) => (i === field ? 8 : 0));
      info.splice(0, 2, LC_DYLD_INFO_ONLY, 48);
      await partial(run, `bind opcodes, field ${field}`, machO([() => info]), { ...noImports, says });
    }
    const library = machO([() => [LC_LOAD_DYLIB, 28, 24, 0, 0, 0, 0x61616161]]); // no NUL in the command
    await partial(run, "a library's name", library, {
      linksComplete: false,
      says: [/1 library names or paths are cut/],
    });
  });
});

/** An exports trie whose first node has these edges, each to an export or to a node of more edges. */
type Edges = readonly (readonly [label: string | Buffer, to: Edges | "export"])[];
function trieWith(edges: Edges, start = 0): Buffer {
  const labels = edges.map(([label]) => Buffer.concat([Buffer.from(label as string), Buffer.alloc(1)]));
  let at = start + 2 + labels.reduce((n, l) => n + l.length + 3, 0);
  const below = edges.map(([, to]) => {
    const node = to === "export" ? Buffer.from([1, 0, 0]) : trieWith(to, at);
    at += node.length;
    return node;
  });
  let next = at - below.reduce((n, b) => n + b.length, 0);
  const heads = labels.flatMap((l, i) => {
    const here = next;
    next += below[i]!.length;
    return [l, Buffer.from(leb3(here))];
  });
  return Buffer.concat([Buffer.from([0, edges.length]), ...heads, ...below]);
}

test("[-RX-1/native-records] Mach-O: the exports after a name that is too long are listed, and the long ones are cut and counted", async () => {
  const exportsOf = async (run: Run, edges: Edges) => {
    const t = trieWith(edges);
    const r = await run("inventory.native", machO([symtab(1), trie(1, t.length)], symbolData(1), t));
    return { ...r.data.slices[0].exports, limitations: r.limitations, coverage: r.coverage };
  };
  const cut = (n: number) => `slice aarch64: the names of ${n} exports are cut: they are longer than 4096 bytes`;
  await withDir(async (run) => {
    const x = (n: number) => "x".repeat(n);
    // the long label first, as in the program that lost the exports after it
    const first = await exportsOf(run, [
      [`_${x(5000)}`, "export"],
      ["_a", "export"],
      [
        "_b",
        [
          ["c", "export"],
          ["d", "export"],
        ],
      ],
    ]);
    assert.deepEqual(first, {
      ...{ count: 4, complete: false, names: ["_a", "_bc", "_bd", `_${x(4095)}`] },
      ...{ coverage: "partial", limitations: [cut(1)] },
    });
    // a name is too long by the sum of its labels, and with it every name below
    const sum = await exportsOf(run, [
      [
        x(4000),
        [
          [x(96), "export"],
          [
            x(97),
            [
              ["y", "export"],
              ["z", "export"],
            ],
          ],
        ],
      ],
      ["_a", "export"],
    ]);
    assert.deepEqual([sum.names, sum.complete], [["_a", x(4096), x(4096), x(4096)], false]);
    assert.deepEqual(sum.limitations, [cut(2)]);
    // the longest name that is kept is not cut
    const most = await exportsOf(run, [
      [x(4096), "export"],
      ["_a", "export"],
    ]);
    assert.deepEqual([most.names, most.complete, most.coverage], [["_a", x(4096)], true, "complete"]);
  });
});

test("[+RX-1/native-records] Mach-O: a character whose bytes two labels share, and a library of macOS 15's command, are listed whole", async () => {
  await withDir(async (run) => {
    const [first = 0, ...rest] = Buffer.from("\u00e8\u00e9").filter((_, i) => i !== 2);
    const t = trieWith([[Buffer.from([0x5f, first]), rest.map((b) => [Buffer.from([b]), "export"] as const)]]);
    const name = Buffer.from("/usr/lib/libx.dylib\0");
    // dylib_use_command in mach-o/loader.h: the name starts at 28, after the flags
    const library = (cmd: number) => () => [
      cmd,
      48,
      28,
      0x1a741800,
      0x10203,
      0x10000,
      9,
      ...new Uint32Array(Uint8Array.from(name).buffer),
    ];
    const file = machO([library(LC_LOAD_DYLIB), library(0x80000018), symtab(1), trie(1, t.length)], symbolData(1), t);
    const r = await run("inventory.native", file);
    assert.deepEqual([r.coverage, r.limitations], ["complete", []]);
    const { exports, links, linksComplete } = r.data.slices[0];
    assert.deepEqual(exports, { count: 2, complete: true, names: ["_\u00e8", "_\u00e9"] });
    assert.deepEqual([links, linksComplete], [["/usr/lib/libx.dylib", "/usr/lib/libx.dylib"], true]);
  });
});

test("[-RX-1/native-records] WebAssembly: only the list that was cut is not complete", async () => {
  await withDir(async (run) => {
    const custom = Buffer.concat([makeWasm(), ...Array.from({ length: 300 }, () => Buffer.from([0, 2, 1, 0x61]))]);
    const w = await partial(run, "custom sections", custom, {
      says: [/^\d+ custom sections; the markers name the f/m],
    });
    assert.equal(w.markers.length, 256);
  });
});

test("[-RX-1/native-records] WebAssembly: a module that ends before its code section is not a complete one without exports", async () => {
  const module = Buffer.from(makeWasm({ exports: ["run"] }));
  const says = "the function section lists 1 functions, but there is no code section: the file is cut or damaged";
  await withDir(async (run) => {
    const whole = await run("inventory.native", module);
    assert.deepEqual([whole.coverage, whole.limitations], ["complete", []]);
    // cut where its memory section starts, after the function section: type, import and function are left
    const cut = await run("inventory.native", module.subarray(0, module.indexOf(Buffer.from([5, 3, 1, 0, 1]))));
    assert.deepEqual([cut.data.slices[0].exports.count, cut.coverage, cut.limitations], [0, "partial", [says]]);
  });
});

test("[-RX-1/native-records] WebAssembly: the section list's own limits are not said of inventory.native, which gives a long name whole and reads what comes after 65,536 sections", async () => {
  const custom = (name: Buffer) =>
    Buffer.concat([Buffer.from([0, ...leb3(name.length + 3), ...leb3(name.length)]), name]);
  const long = custom(Buffer.alloc(5000, "x"));
  const module = Buffer.from(makeWasm({ exports: ["run"] }));
  await withDir(async (run) => {
    const notes = (b: Buffer) => layout(b, "wasm")[0]!.notes.join("\n");
    const named = Buffer.concat([module, long]);
    assert.match(notes(named), /^1 names are cut: /m);
    const whole = await run("inventory.native", named);
    assert.equal(whole.data.slices[0].markers.at(-1), `custom:${"x".repeat(5000)}`);
    assert.deepEqual([whole.coverage, whole.limitations], ["complete", []]);
    // the module's own sections come after 65,537 others
    const many = Buffer.concat([
      module.subarray(0, 8),
      Buffer.alloc(65_537 * 4, Buffer.from([0, 2, 1, 0x61])),
      module.subarray(8),
    ]);
    assert.match(notes(many), /^more than 65536 sections; /m);
    const late = await run("inventory.native", many);
    const markers = late.limitations.map((l) => l.replace(/^\d+/, "n"));
    assert.deepEqual(markers, [
      "not checked whether a section is missing: more than 65536 sections",
      "n custom sections; the markers name the first 256",
    ]);
    assert.ok(late.data.slices[0].exports.names.includes("run"));
    // what is wrong with the file is still said beside it
    const cut = module.subarray(0, module.indexOf(Buffer.from([5, 3, 1, 0, 1])));
    const short = await run("inventory.native", Buffer.concat([cut, long]));
    const says = "the function section lists 1 functions, but there is no code section: the file is cut or damaged";
    assert.deepEqual([short.coverage, short.limitations], ["partial", [says]]);
  });
});

test("[+RX-1/native-records] section names that are properties of every object are read as names", async () => {
  await withDir(async (run) => {
    const extraSections = ["constructor", "toString", "hasOwnProperty", "__proto__", "valueOf", ".rustc"];
    const r = await run("inventory.native", makeElf64({ extraSections }));
    assert.deepEqual([r.coverage, r.data.slices[0].markers], ["complete", ["rust"]]);
  });
});

const BASE = 0x400000;

/** A PE32 file with one section, at RVA 0x1000 and file offset 0x200, and the given data directories. */
function pe32(dirs: Record<number, number>, data: Buffer): Buffer {
  const b = Buffer.alloc(0x200);
  const opt = 0x58;
  b.write("MZ", 0);
  b.writeUInt32LE(0x40, 0x3c);
  b.write("PE\0\0", 0x40);
  const halves = [0x44, 0x14c, 0x46, 1, 0x54, 224, 0x56, 0x102, opt, 0x10b, opt + 68, 3];
  for (let i = 0; i < halves.length; i += 2) b.writeUInt16LE(halves[i + 1]!, halves[i]!);
  const fields = [28, BASE, 32, 0x1000, 36, 0x200, 56, 0x3000, 60, 0x200, 92, 16];
  for (let i = 0; i < fields.length; i += 2) b.writeUInt32LE(fields[i + 1]!, opt + fields[i]!);
  for (const [i, rva] of Object.entries(dirs)) b.writeUInt32LE(rva, opt + 96 + Number(i) * 8);
  b.write(".rdata", opt + 224);
  u32s(data.length, 0x1000, data.length, 0x200).copy(b, opt + 224 + 8);
  return Buffer.concat([b, data]);
}

test("[+RX-1/native-records] PE32 delay-load functions have the names inventory.symbols gives, by address or by RVA", async () => {
  // old.dll's descriptor has attributes 0: its fields, and the entries of its name table, are addresses
  const dlls = [
    { dll: "old.dll", attributes: 0, base: BASE, names: ["OldOne", "OldTwo"] },
    { dll: "new.dll", attributes: 1, base: 0, names: ["NewOne"] },
  ];
  const parts: Buffer[] = [Buffer.alloc((dlls.length + 1) * 32)];
  let end = 0x1000 + parts[0]!.length;
  const put = (d: Buffer): number => {
    const at = end;
    const pad = -d.length & 3;
    parts.push(d, Buffer.alloc(pad));
    end += d.length + pad;
    return at;
  };
  dlls.forEach(({ dll, attributes, base, names }, i) => {
    const entries = names.map((n) => base + put(Buffer.from(`\0\0${n}\0`)));
    const table = base + put(u32s(...entries, 0x80000007, 0));
    u32s(attributes, base + put(Buffer.from(`${dll}\0`)), 0, table, table).copy(parts[0]!, i * 32);
  });
  const file = pe32({ 13: 0x1000 }, Buffer.concat(parts));
  const wanted = dlls.flatMap(({ dll, names }) => [...names, "#7"].map((n) => `${dll}!${n}`)).sort();
  await withDir(async (run) => {
    const r = await run("inventory.native", file);
    const s = r.data.slices[0];
    assert.deepEqual([r.coverage, r.limitations, s.linksComplete], ["complete", [], true]);
    assert.deepEqual([s.links, s.imports.names], [["new.dll", "old.dll"], wanted]);
    const y = await run("inventory.symbols", file, { limit: 100 });
    const delayed = y.data.items.filter((x: Any) => x.source === "delay-import");
    assert.deepEqual(delayed.map((x: Any) => `${x.library}!${x.name}`).sort(), s.imports.names);
  });
});

test("[+RX-1/native-records] an object file of macOS: its exports are counted as llvm-nm does and none is named, which inventory.native says and the overview, which does not show them, does not", async () => {
  const key = JSON.parse(readFileSync(join(EXTRA, "..", "..", "bench", "oracle", "machofacts.json"), "utf8"));
  const symbols: { where: string; bind: string }[] = key.macho[FACTS_MACHO].symbols;
  const count = symbols.filter((x) => x.where !== "undefined" && /^(weak )?external/.test(x.bind)).length;
  assert.ok(count > 3);
  const said = `slice aarch64: ${count} external symbols are defined, but without an exports trie are not listed`;
  await withDir(async (run) => {
    const file = readFileSync(join(EXTRA, FACTS_MACHO));
    const r = await run("inventory.native", file);
    assert.deepEqual([r.coverage, r.limitations], ["partial", [said]]);
    assert.deepEqual(r.data.slices[0].exports, { count, names: [], complete: false });
    // that is not a list cut at the limit, as the three imports are when only two are asked for
    const cut = "not every name is listed: the lists whose complete field is false are cut";
    for (const [limit, also] of [
      [count - 1, []],
      [2, [cut]],
    ] as const) {
      const { data, limitations } = await run("inventory.native", file, { limit });
      assert.equal(data.slices[0].imports.count, 3);
      assert.deepEqual(limitations, [said, ...also], `${limit}`);
    }
    const [overview, listed] = [await run("inventory.overview", file), await run("inventory.symbols", file)];
    assert.deepEqual([overview.coverage, overview.limitations], [listed.coverage, listed.limitations]);
  });
});
