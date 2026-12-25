// Every name a function has in a file's tables finds it in inventory.procedures, which lists the names
// beside the procedure's own as `aliases`. The committed files are compared with the names LLVM and
// GNU readelf read in them (bench/oracle/symbols.json and functions.json, written by scripts/oracle.ts);
// the others are built field by field, so what they hold is known without reading them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { makePe64 } from "@re4exa/core/testing/gen";
import { EXPORTS_FIXTURE, OBJECT_FIXTURE } from "../scripts/extra-fixtures.ts";
import { ARM64, base, buildMacho, type SynthSymbol, X86_64 } from "../scripts/macho-synth.ts";
import { runOperation } from "../src/ops/registry.ts";
import {
  AARCH64,
  ABS,
  ARM,
  COMMON,
  DATA,
  DYN,
  type ElfSection,
  type ElfSymbol,
  EXEC,
  elf,
  LOCAL,
  NOTYPE,
  REL,
  SECTION,
  stripped,
  WEAK,
  XINDEX,
} from "./elf-file.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data and keys are JSON
type Any = any;
type Result = { data: Any; text: string; coverage: string; limitations: string[] };
type Run = (b: Uint8Array, args?: Any) => Promise<Result>;

const REAX = join(import.meta.dirname, "..");
const key = (name: string): Any => JSON.parse(readFileSync(join(REAX, "bench", "oracle", name), "utf8")).files;

/** Calls `body` with a function that runs inventory.procedures on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-names-"));
  try {
    await body(async (b, args = {}) => {
      writeFileSync(join(ws, "target.bin"), b);
      const ctx = { workspace: ws, home: join(ws, "home") };
      return (await runOperation(
        "inventory.procedures",
        { path: "target.bin", limit: 10_000, ...args },
        ctx,
      )) as Result;
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

const TEXT: ElfSection = { name: ".text", flags: 6, addr: 0x1000n, data: Buffer.alloc(0x100, 0x90) };
/** The same with no more code than functions of 8 bytes up to `last` take: a file whose functions cover little of its
 * code has a note about that. */
const upTo = (last: number): ElfSection => ({ ...TEXT, data: Buffer.alloc(last - 0x1000 + 8, 0x90) });
const f = (name: string, value: number, more: Partial<ElfSymbol> = {}): ElfSymbol => ({
  ...{ name, value, size: 8, section: 1 },
  ...more,
});
/** A dynamic symbol table with functions of these names at one address, and its string table, for sections 2 and 3. */
function dynamic(names: string[], value: bigint): ElfSection[] {
  const table = Buffer.alloc((names.length + 1) * 24);
  let end = 1;
  names.forEach((name, i) => {
    const o = (i + 1) * 24;
    table.writeUInt32LE(end, o);
    table[o + 4] = 0x12; // a global function
    table.writeUInt16LE(1, o + 6);
    table.writeBigUInt64LE(value, o + 8);
    table.writeBigUInt64LE(8n, o + 16);
    end += name.length + 1;
  });
  return [
    { name: ".dynsym", type: 11, data: table, link: 3, entsize: 24 },
    { name: ".dynstr", type: 3, data: Buffer.from(`\0${names.map((n) => `${n}\0`).join("")}`, "latin1") },
  ];
}
const names = (r: Result) => r.data.items.map((p: Any) => [p.addr, p.name, ...("aliases" in p ? [p.aliases] : [])]);
const total = async (run: Run, b: Uint8Array, search: string, more = {}) =>
  (await run(b, { search, ...more })).data.page.total;

test("[+rea.tool/list_procedures] [+rea.tool/search_procedures] a search for each name LLVM or readelf gives a function finds the procedure at its address, and the names listed there are theirs", async () => {
  /** Each committed file's functions: section (object files only), address and name. */
  const functions = new Map<string, { arch?: string; rows: [string, string, string][] }[]>();
  const layouts = key("layout.json");
  for (const [file, { slices }] of Object.entries<Any>(key("symbols.json"))) {
    const { format, slices: laid } = layouts[file];
    const of = (k: Any, i: number): [string, string, string][] => {
      const code = laid[i].sections.find((x: Any) => /^(__|\.)text$/.test(x.name));
      const inCode = (a: string) => {
        const [from, size] = format === "pe" ? [code.rva, code.vsize] : [code.addr, code.size];
        return BigInt(a) >= BigInt(from) && BigInt(a) < BigInt(from) + BigInt(size);
      };
      if (format === "elf")
        return [...k.dynsym, ...k.symtab]
          .filter((s) => /^I?FUNC$/.test(s.type) && s.addr)
          .map((s) => ["", s.addr, s.name.replace(/@.*/, "")]);
      if (format === "pe")
        return k.exports
          .filter((e: Any) => inCode(e.rva))
          .map((e: Any) => {
            const addr = BigInt(k.imageBase) + BigInt(e.rva);
            return ["", `0x${addr.toString(16)}`, e.name ?? `#${e.ordinal}`];
          });
      return k.nm
        .filter((x: Any) => /^t$/i.test(x.cls) && x.addr && (format === "wasm" || inCode(x.addr)))
        .map((x: Any) => ["", x.addr, x.name]);
    };
    functions.set(
      join("bin", file),
      slices.map((k: Any, i: number) => ({ arch: laid[i].arch, rows: of(k, i) })),
    );
  }
  const { [EXPORTS_FIXTURE]: module, [OBJECT_FIXTURE]: object } = key("functions.json");
  // llvm-nm leaves out a name that only the name section gives; reax lists it first
  const own = { "0x63": "dlfirst", "0x95": "hidden" };
  functions.set(join("extra", EXPORTS_FIXTURE), [
    { rows: [...Object.entries(own).map(([a, n]) => ["", a, n]), ...module.nm.map((x: Any) => ["", x.addr, x.name])] },
  ] as Any);
  const rows = object.symbols
    .filter((s: Any) => s.type === "FUNC")
    .map((s: Any) => [object.sections[s.section].name, s.value, s.name]);
  functions.set(join("extra", OBJECT_FIXTURE), [{ rows }]);
  let [searched, several] = [0, 0];
  await withDir(async (run) => {
    for (const [file, slices] of functions) {
      const b = readFileSync(join(REAX, "fixtures", file));
      for (const { arch, rows } of slices) {
        const args = arch ? { arch } : {};
        const at = new Map<string, Set<string>>();
        for (const [section, addr, name] of rows)
          at.set(`${section} ${addr}`, (at.get(`${section} ${addr}`) ?? new Set()).add(name));
        const place = (p: Any) => `${file.endsWith(OBJECT_FIXTURE) ? p.section : ""} ${p.addr}`;
        for (const p of (await run(b, args)).data.items) {
          const listed = [...(p.name === null ? [] : [p.name]), ...(p.aliases ?? [])];
          assert.deepEqual(listed, [...(at.get(place(p)) ?? [])], `${file} ${place(p)}`);
          if (p.aliases) several++;
        }
        for (const [section, addr, name] of rows) {
          const found = (await run(b, { ...args, search: name })).data.items.map(place);
          assert.ok(found.includes(`${section} ${addr}`), `${file}: ${name} at ${addr}`);
          assert.equal(new Set(found).size, found.length, "each once");
          searched++;
        }
      }
    }
  });
  assert.ok(searched > 60 && several === 3, `${searched} names searched, ${several} functions with several`);
});

test("[+rea.tool/list_procedures] [-rea.tool/search_procedures] the other names are in the order of the tables and each once; a label, an object, a section, a mapping symbol, one that is common or not defined here names no procedure", async () => {
  const symbols = [
    { ...f("", 0x1000), type: SECTION, bind: LOCAL },
    { ...f("$x", 0x1000), type: NOTYPE, bind: LOCAL, size: 0 },
    f("zeta", 0x1000),
    f("alpha", 0x1000, { bind: LOCAL }),
    f("label", 0x1000, { type: NOTYPE }),
    f("table", 0x1000, { type: DATA }),
    f("zeta", 0x1000),
    f("absent", 0x1000, { section: 0 }),
    f("shared", 0x1000, { section: COMMON }),
    f("mid", 0x1000, { bind: WEAK }),
    f("alpha", 0x1000),
    f("other", 0x1010),
  ];
  await withDir(async (run) => {
    const b = elf(EXEC, [upTo(0x1010)], symbols, undefined, AARCH64);
    const r = await run(b);
    assert.deepEqual(names(r), [
      ["0x1000", "zeta", ["alpha", "mid"]],
      ["0x1010", "other"],
    ]);
    assert.deepEqual([r.coverage, r.limitations], ["complete", []]);
    assert.deepEqual(r.text.split("\n").slice(1), [
      "  0x1000  8 bytes  zeta (also alpha, mid)  [symtab]",
      "  0x1010  8 bytes  other  [symtab]",
    ]);
    for (const name of ["zeta", "alpha", "mid"])
      assert.deepEqual(names(await run(b, { search: name })), [["0x1000", "zeta", ["alpha", "mid"]]], name);
    for (const name of ["$x", "label", "table", "absent", "shared"]) assert.equal(await total(run, b, name), 0, name);
    // the text is in the name and in an alias: one procedure
    assert.equal(await total(run, b, "a"), 1);

    // two tables: the first gives the name
    const both = elf(DYN, [TEXT, ...dynamic(["second", "first"], 0x1000n)], [f("first", 0x1000), f("third", 0x1000)]);
    assert.deepEqual(names(await run(both)), [["0x1000", "second", ["first", "third"]]]);
    // a stripped library has only the dynamic one
    const bare = stripped(elf(DYN, [TEXT], [f("puts", 0x1000), f("_IO_puts", 0x1000)]));
    assert.deepEqual(names(await run(bare, { search: "_IO_puts" })), [["0x1000", "puts", ["_IO_puts"]]]);
    // bit 0 of a Thumb function's value is no part of its address
    const thumb = elf(EXEC, [TEXT], [f("thumb", 0x1001), f("again", 0x1001), f("next", 0x1011)], undefined, ARM);
    assert.deepEqual(names(await run(thumb, { search: "again" })), [["0x1000", "thumb", ["again"]]]);
  });
});

test("[+rea.tool/search_procedures] case, an empty name and a page in the middle of the matches: other names count as the procedure's own does", async () => {
  await withDir(async (run) => {
    const cased = elf(EXEC, [TEXT], [f("Open", 0x1000), f("open", 0x1000), f("close", 0x1010)]);
    assert.deepEqual(names(await run(cased, { search: "OPEN", ignore_case: true })), [["0x1000", "Open", ["open"]]]);
    assert.equal(await total(run, cased, "OPEN"), 0);
    assert.equal(await total(run, cased, "open"), 1);

    // an empty name is no other name, and does not hide those there are
    const empty = elf(EXEC, [TEXT], [f("", 0x1000), f("named", 0x1000), f("one", 0x1010), f("", 0x1010)]);
    assert.deepEqual(names(await run(empty)), [
      ["0x1000", "", ["named"]],
      ["0x1010", "one"],
    ]);
    assert.equal(await total(run, empty, "named"), 1);

    const five = Array.from({ length: 5 }, (_, i) => [f(`f${i}`, 0x1000 + i * 16), f(`x_${i}`, 0x1000 + i * 16)]);
    const page = await run(elf(EXEC, [TEXT], five.flat()), { search: "x_", offset: 2, limit: 2 });
    assert.deepEqual(names(page), [
      ["0x1020", "f2", ["x_2"]],
      ["0x1030", "f3", ["x_3"]],
    ]);
    assert.deepEqual(page.data.page, { offset: 2, limit: 2, total: 5, next: 4 });
  });
});

test("[-rea.tool/list_procedures] [-rea.tool/search_procedures] in an object file a name belongs to its own section's function, also where two sections have one name and the function is at the same offset; an absolute one is in none, and one whose section cannot be found names nothing", async () => {
  const section: ElfSection = { name: ".text.f", flags: 6, data: Buffer.alloc(16, 0x90) };
  const b = elf(
    REL,
    [section, section],
    [
      ...[f("a", 0), f("b", 0, { section: 2 }), f("fixed", 0, { section: ABS })],
      ...[f("a2", 0), f("b2", 0, { section: 2 }), f("fixed2", 0, { section: ABS })],
      f("lost", 0, { section: XINDEX }),
    ],
  );
  await withDir(async (run) => {
    const r = await run(b);
    assert.deepEqual(names(r), [
      ["0x0", "fixed", ["fixed2"]],
      ["0x0", "a", ["a2"]],
      ["0x0", "b", ["b2"]],
    ]);
    assert.match(r.text, /^ {2}0x0 {2}8 bytes {2}a \(also a2\) {2}\[symtab\] {2}\(\.text\.f\)$/m);
    assert.deepEqual(names(await run(b, { search: "b2" })), [["0x0", "b", ["b2"]]]);
    assert.equal(await total(run, b, "lost"), 0);
  });
});

test("[-rea.tool/list_procedures] [-rea.tool/search_procedures] more than 20 other names are cut to 20, which the result says and is partial for, and the search still looks at all of them; 100,000 at one address take linear time", async () => {
  const cut = (n: number) => `${n} of the procedures asked for have over 20 other names; a row has the first 20`;
  const many = (n: number, at: number) => Array.from({ length: n }, (_, i) => f(`n${at}_${i}`, 0x1000 + at));
  await withDir(async (run) => {
    const b = elf(EXEC, [upTo(0x1020)], [...many(21, 0), ...many(22, 16), ...many(40, 32)]);
    const r = await run(b);
    assert.deepEqual([r.coverage, r.limitations], ["partial", [cut(2)]]);
    assert.deepEqual(
      r.data.items.map((p: Any) => p.aliases.length),
      [20, 20, 20],
    );
    // only what a page lists is cut on it
    const first = await run(b, { limit: 1 });
    assert.deepEqual([first.coverage, first.limitations], ["complete", []]);
    const last = await run(b, { search: "n32_39" });
    assert.deepEqual([last.data.page.total, last.data.items[0].name, last.limitations], [1, "n32_0", [cut(1)]]);
    assert.equal(last.data.items[0].aliases.includes("n32_39"), false);

    const all = Array.from({ length: 100_000 }, (_, i) => `f_${i}`);
    const big = elf(DYN, [TEXT, ...dynamic(all, 0x1000n)]);
    const before = process.cpuUsage();
    const found = await run(big, { search: "f_99999" });
    const { user, system } = process.cpuUsage(before);
    assert.deepEqual(names(found), [["0x1000", "f_0", all.slice(1, 21)]]);
    assert.ok(found.limitations.includes(cut(1)));
    assert.ok(JSON.stringify(found).length < 2000, "the names left out are not in the answer");
    assert.ok(user + system < 5e6 * SLOW, `${(user + system) / 1000} ms of processor time`);
  });
});

test("[+rea.tool/search_procedures] [-rea.tool/list_procedures] a Windows function exported under several names is found by each, and by the number of an export without a name", async () => {
  const NAMES = 0x18; // where an export directory counts its names
  /** Exports of one function, the last `unnamed` of them by ordinal only. */
  const dll = (exports: string[], unnamed: number) => {
    const b = Buffer.from(makePe64({ imports: {}, exports }));
    const directory = b.indexOf(".edata\0") + 20;
    const at = b.readUInt32LE(directory) + NAMES;
    assert.equal(b.readUInt32LE(at), exports.length);
    b.writeUInt32LE(exports.length - unnamed, at);
    return b;
  };
  await withDir(async (run) => {
    const b = dll(["free", "gone", "malloc"], 1);
    const r = await run(b);
    assert.deepEqual(names(r), [["0x140001000", "free", ["gone", "#3"]]]);
    for (const search of ["free", "gone", "#3"]) assert.equal(await total(run, b, search), 1, search);
    assert.equal(await total(run, b, "malloc"), 0);
    // without any name the procedure has none, and the number still finds it
    const bare = await run(dll(["free"], 1), { search: "#1" });
    assert.deepEqual(names(bare), [["0x140001000", null, ["#1"]]]);
    assert.match(
      bare.text,
      /: 1 procedures \(1 unnamed\)\n {2}0x140001000 {2}\? bytes {2}sub_140001000 \(also #1\) {2}/,
    );
    assert.doesNotMatch(bare.limitations.join("\n"), /cannot match a search/);
  });
});

test("[+rea.tool/search_procedures] in a universal Mach-O file each architecture's functions have the names of its own symbol table", async () => {
  const thin = (cpu: number, listed: string[]) => {
    const symbols: SynthSymbol[] = listed.map((name) => ({ name, type: 0xf, sect: 1, value: base(cpu) + 0xf00n }));
    return buildMacho({ cpu, symbols });
  };
  const slices = [thin(ARM64, ["_one", "_uno"]), thin(X86_64, ["_two", "_due"])] as const;
  const file = Buffer.alloc(0x10000);
  file.writeUInt32BE(0xcafebabe, 0);
  file.writeUInt32BE(2, 4);
  slices.forEach((b, i) => {
    b.copy(file, 0x4000 * (i + 1));
    [b.readUInt32LE(4), b.readUInt32LE(8), 0x4000 * (i + 1), b.length, 14].forEach((v, k) => {
      file.writeUInt32BE(v, 8 + i * 20 + k * 4);
    });
  });
  await withDir(async (run) => {
    const at = "0x100000f00";
    assert.deepEqual(names(await run(file, { search: "_uno", arch: "aarch64" })), [[at, "_one", ["_uno"]]]);
    assert.deepEqual(names(await run(file, { search: "_due", arch: "x86_64" })), [[at, "_two", ["_due"]]]);
    assert.equal(await total(run, file, "_uno", { arch: "x86_64" }), 0);
  });
});
