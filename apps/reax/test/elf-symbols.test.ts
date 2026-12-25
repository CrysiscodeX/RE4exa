// Which name an address has, and where a function starts and ends, in ELF files built field by field, so
// that what they hold is known without reading them: symbols that hold an address and symbols that do not
// reach it, mapping symbols, Thumb functions, functions without a recorded size, and what .eh_frame holds
// besides its entries.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "../src/ops/registry.ts";
import {
  AARCH64,
  ABS,
  ARM,
  DATA,
  DYN,
  type ElfSection,
  type ElfSymbol,
  EXEC,
  elf,
  GLOBAL,
  LOCAL,
  NOTYPE,
  REL,
  RISCV,
  stripped,
  WEAK,
  X86_64,
  XINDEX,
} from "./elf-file.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; text: string; coverage: string; limitations: string[] };
type Run = (op: string, b: Buffer, args?: Any) => Promise<Result>;

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-elf-"));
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

const IFUNC = 10;
const [LOADED, CODE] = [2, 6]; // SHF_ALLOC, and SHF_ALLOC with SHF_EXECINSTR
const OFFSETS = "this is an object file: an address is an offset in the symbol's section";
const UNWIND = "this is an object file: its unwind table (.eh_frame) needs the linker's relocations and was not read";
const bytes = (n: number) => Buffer.alloc(n, 0x90);
/** A section of code; in a linked file it has an address. */
const code = (size: number, addr?: number, name = ".text"): ElfSection => ({
  name,
  flags: CODE,
  data: bytes(size),
  ...(addr === undefined ? {} : { addr: BigInt(addr) }),
});
const data = (size: number, addr?: number, name = ".data"): ElfSection => ({
  ...code(size, addr, name),
  flags: LOADED,
});
/** A symbol: a function, unless `more` says otherwise. */
const sym = (name: string, section: number, value: number, size = 0, more: Partial<ElfSymbol> = {}): ElfSymbol => ({
  name,
  section,
  value,
  size,
  ...more,
});
const LABEL = { type: NOTYPE };
const sizes = (r: Result) => r.data.items.map((p: Any) => [p.name, p.addr, p.size]);
/** What read.symbol says about an address: its label, and the symbol with whether it holds the address. */
const at = async (run: Run, b: Buffer, address: number) => {
  const { data: d } = await run("read.symbol", b, { address: `0x${address.toString(16)}` });
  return [d.label, d.symbol?.name ?? null, d.symbolCovers];
};

test("[+RX-1/object-files] an address is named after the symbol that holds it, not after a nearer one that has ended: in each section of an object file that has one, and in a linked file", async () => {
  const symbols = (section: number, base: number) => [
    sym("small", section, base, 4, { type: DATA }),
    sym("big", section, base, 64, { type: DATA }),
    sym("inner", section, base + 0x20, 4, { type: DATA }),
  ];
  await withDir(async (run) => {
    const one = elf(REL, [data(128)], symbols(1, 0));
    assert.deepEqual(await at(run, one, 0x10), ["big+0x10", "big", true]);
    assert.deepEqual(await at(run, one, 0x21), ["inner+0x1", "inner", true]);
    assert.deepEqual(await at(run, one, 0x28), ["big+0x28", "big", true]);
    assert.deepEqual(await at(run, one, 0x40), [null, null, null], "past all of them");
    // the same offsets in another section: both are named
    const two = elf(
      REL,
      [data(128), data(64, undefined, ".rodata")],
      [...symbols(1, 0), sym("other", 2, 0, 64, { type: DATA })],
    );
    for (const address of [0x10, 0x28]) {
      const offset = `0x${address.toString(16)}`;
      const r = await run("read.symbol", two, { address: offset });
      assert.deepEqual([r.data.label, r.data.symbol], [null, null]);
      assert.deepEqual(r.limitations, [
        OFFSETS,
        `${offset} is an offset in a section, and 2 sections have a symbol there: big+${offset} (.data), other+${offset} (.rodata); none is picked: ask by name`,
      ]);
    }
    const linked = elf(EXEC, [data(128, 0x2000)], symbols(1, 0x2000));
    assert.deepEqual(await at(run, linked, 0x2010), ["big+0x10", "big", true]);
    assert.deepEqual(await at(run, linked, 0x2028), ["big+0x28", "big", true]);
    assert.deepEqual(await at(run, linked, 0x2048), ["inner+0x28 (past its end)", "inner", false]);
  });
});

/** An .eh_frame: a CIE for absolute addresses of 8 bytes, then an entry for each range, or a zero length for null. */
const unwind = (...ranges: ([start: number, size: number] | null)[]) => {
  const parts = [Buffer.from([12, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0x78, 16, 0, 0, 0])];
  let length = 16;
  for (const range of ranges) {
    const b = Buffer.alloc(range ? 24 : 4);
    if (range) {
      b.writeUInt32LE(20, 0);
      b.writeUInt32LE(length + 4, 4);
      range.forEach((v, i) => {
        b.writeBigUInt64LE(BigInt(v), 8 + i * 8);
      });
    }
    parts.push(b);
    length += b.length;
  }
  return Buffer.concat(parts);
};
const ehFrame = (table: Buffer): ElfSection => ({ name: ".eh_frame", data: table, addr: 0x3000n });

test("[-RX-1/procedure-sizes] a symbol without a size names no address past the start of the next function that the file lists", async () => {
  // the unwind table lists two functions that no symbol names
  const table = unwind([0x1020, 0x10], [0x1040, 0x10]);
  const b = elf(
    EXEC,
    [code(0x100, 0x1000), ehFrame(table)],
    [sym("label", 1, 0x1000, 0, LABEL), sym("late", 1, 0x1080, 0, LABEL)],
  );
  await withDir(async (run) => {
    assert.deepEqual(await at(run, b, 0x101f), ["label+0x1f", "label", null]);
    assert.deepEqual(await at(run, b, 0x1024), ["sub_1020+0x4", null, null]);
    for (const gap of [0x1030, 0x103f, 0x1050, 0x107f]) assert.deepEqual(await at(run, b, gap), [null, null, null]);
    assert.deepEqual(await at(run, b, 0x1084), ["late+0x4", "late", null]);
    const none = await run("read.symbol", b, { address: "0x1038" });
    assert.match(none.text, /0x1038 is in no known procedure or symbol$/);
    assert.equal(none.coverage, "complete");
    // the bytes after a function that has a symbol are still named after it
    const named = elf(EXEC, [code(0x100, 0x1000), ehFrame(table)], [sym("f", 1, 0x1020, 0, LABEL)]);
    assert.deepEqual(await at(run, named, 0x1034), ["f+0x14", "f", null]);
    // in an object file a function without a name is listed too
    const object = elf(REL, [code(0x40)], [sym("label", 1, 0, 0, LABEL), sym("", 1, 0x10, 0x10)]);
    assert.deepEqual(await at(run, object, 0x8), ["label+0x8", "label", null]);
    assert.deepEqual(await at(run, object, 0x28), [null, null, null]);
  });
});

test("[+RX-1/coverage-symbol] a mapping symbol of an ARM, AArch64 or RISC-V file is listed, but an address that only one lies before is in no known symbol, and the result is complete", async () => {
  await withDir(async (run) => {
    for (const [machine, marks, names] of [
      [ARM, ["$a", "$t", "$d", "$a.0", "$t.12", "$d.realdata"], ["$x", "$dx", "$data", "a$d", "$"]],
      [AARCH64, ["$x", "$d", "$x.0", "$d.12"], ["$a", "$xzr", "$x1", "$D", "x$x.0"]],
      [RISCV, ["$x", "$d", "$x.0", "$d.1", "$xrv64i2p1_m2p0", "$xrv32i2p1.3"], ["$t", "$xr", "$x64", "$drv64i"]],
      [X86_64, [], ["$x", "$d", "$a.0", "$xrv64i"]],
    ] as const) {
      const file = (name: string, type = NOTYPE) =>
        elf(
          EXEC,
          [code(0x40, 0x1000), data(0x40, 0x800)],
          [
            sym("f", 1, 0x1000, 0x10),
            sym(name, 1, 0x1008, 0, { type, bind: LOCAL }),
            sym(name, 2, 0x800, 0, { type, bind: LOCAL }),
          ],
          undefined,
          machine,
        );
      const object = (name: string) =>
        elf(REL, [data(0x40)], [sym(name, 1, 0, 0, { type: NOTYPE, bind: LOCAL })], undefined, machine);
      for (const name of marks) {
        const what = `${machine} ${name}`;
        const listed = await run("inventory.symbols", file(name));
        assert.deepEqual(
          listed.data.items.map((x: Any) => x.name),
          ["f", name, name],
          what,
        );
        const r = await run("read.symbol", file(name), { address: "0x804" });
        assert.deepEqual([r.data.label, r.data.symbol, r.coverage], [null, null, "complete"], what);
        assert.match(r.text, /0x804 is in no known procedure or symbol$/, what);
        assert.deepEqual(await at(run, file(name), 0x100a), ["f+0xa", "f", true], what);
        assert.deepEqual(await at(run, object(name), 4), [null, null, null], what);
        assert.equal((await run("read.symbol", file(name), { name })).data.symbols.length, 2, what);
        // with a type it is a name like any other
        assert.deepEqual((await at(run, file(name, DATA), 0x804))[1], name, what);
      }
      for (const name of names) {
        assert.deepEqual(await at(run, file(name), 0x804), [`${name}+0x4`, name, null], `${machine} ${name}`);
        assert.deepEqual(await at(run, object(name), 4), [`${name}+0x4`, name, null], `${machine} ${name}`);
      }
    }
  });
});

test("a RISC-V file is riscv64 or riscv32 by its word size, and an arch argument finds it by either name and by riscv", async () => {
  await withDir(async (run) => {
    const symbols: ElfSymbol[] = [{ name: "main", value: 0x1000, size: 16, section: 1 }];
    // elf() makes 32-bit files for ARM only
    const narrow = elf(EXEC, [code(16, 0x1000)], symbols, undefined, ARM);
    narrow.writeUInt16LE(RISCV, 18);
    for (const [file, name] of [
      [elf(EXEC, [code(16, 0x1000)], symbols, undefined, RISCV), "riscv64"],
      [narrow, "riscv32"],
    ] as const) {
      for (const op of ["inventory.native", "inventory.overview", "inventory.segments"])
        assert.deepEqual(
          (await run(op, file)).data.slices.map((s: Any) => s.arch),
          [name],
          op,
        );
      for (const arch of [undefined, "riscv", "riscv64", "riscv32", "RISCV"]) {
        const { data } = await run("inventory.symbols", file, { arch });
        assert.deepEqual([data.arch, data.items.map((x: Any) => x.name)], [name, ["main"]], arch);
      }
      await assert.rejects(
        run("inventory.symbols", file, { arch: "arm64" }),
        (e: Any) => e.detail.why === `one of ${name}`,
      );
    }
  });
});

test("[+RX-1/procedure-sizes] in an ARM file bit 0 of a function symbol's value marks Thumb code and is no part of its address or its size", async () => {
  const symbols = [
    sym("thumb", 1, 0x10001, 6),
    sym("plain", 1, 0x10008, 8),
    sym("open", 1, 0x10011),
    sym("chosen", 1, 0x10021, 4, { type: IFUNC }),
    sym("odd", 2, 0x20001, 3, { type: DATA }),
    sym("label", 2, 0x20005, 0, LABEL),
  ];
  const sections = [code(0x40, 0x10000), data(0x10, 0x20000)];
  await withDir(async (run) => {
    const b = elf(EXEC, sections, symbols, undefined, ARM);
    const procedures = await run("inventory.procedures", b);
    assert.deepEqual(sizes(procedures), [
      ["thumb", "0x10000", 6],
      ["plain", "0x10008", 8],
      ["open", "0x10010", 0x10],
      ["chosen", "0x10020", 4],
    ]);
    assert.deepEqual([procedures.data.arch, procedures.coverage], ["arm", "complete"]);
    const listed = (await run("inventory.symbols", b)).data.items.map((x: Any) => [x.name, x.addr]);
    assert.deepEqual(listed, [
      ["thumb", "0x10000"],
      ["plain", "0x10008"],
      ["open", "0x10010"],
      ["chosen", "0x10020"],
      ["odd", "0x20001"],
      ["label", "0x20005"],
    ]);
    assert.deepEqual(await at(run, b, 0x10010), ["open+0x0", "open", null]);
    assert.deepEqual(await at(run, b, 0x10020), ["chosen+0x0", "chosen", true]);
    assert.deepEqual(await at(run, b, 0x1000f), ["plain+0x7", "plain", true]);
    // its first byte in the file
    const thumb = (await run("read.symbol", b, { name: "thumb" })).data;
    const start = Number(b.readUInt32LE(52 + 40 + 16)); // sh_offset of the first section
    assert.deepEqual([thumb.symbols[0].offset, thumb.procedure.addr], [start, "0x10000"]);
    // an object file: a function as long as its section does not run past it
    const object = elf(REL, [code(6)], [sym("thumb", 1, 1, 6)], undefined, ARM);
    const r = await run("inventory.procedures", object);
    assert.deepEqual([sizes(r), r.coverage, r.limitations], [[["thumb", "0x0", 6]], "complete", [OFFSETS]]);
    // on another machine an address may be odd
    const other = elf(EXEC, [code(0x40, 0x1000)], [sym("f", 1, 0x1001, 6)]);
    assert.deepEqual(sizes(await run("inventory.procedures", other)), [["f", "0x1001", 6]]);
  });
});

test("[+RX-1/procedure-sizes] a function without a recorded size ends at the next global or weak symbol without a type in its section of code, and one with a size, or before another kind of symbol, does not", async () => {
  await withDir(async (run) => {
    const label = (name: string, section: number, value: number, bind = GLOBAL) =>
      sym(name, section, value, 0, { ...LABEL, bind });
    const b = elf(
      EXEC,
      [code(0x100, 0x1000), code(0x40, 0x1100, ".other"), data(0x40, 0x2000)],
      [
        sym("a", 1, 0x1000),
        label("inside", 1, 0x1008, LOCAL),
        label("next", 1, 0x1010),
        label("after", 1, 0x1018),
        sym("b", 1, 0x1020),
        label("weak", 1, 0x1028, WEAK),
        sym("c", 1, 0x1040),
        label("same", 1, 0x1040),
        sym("table", 1, 0x1048, 4, { type: DATA }),
        sym("sized", 1, 0x1060, 0x10),
        label("within", 1, 0x1064),
        sym("last", 1, 0x1080),
        label("", 1, 0x1090),
        label("elsewhere", 2, 0x1098),
        label("value", ABS, 0x10a0),
        label("end", 1, 0x1100),
        sym("d", 2, 0x1108),
        sym("in_data", 3, 0x2000),
        label("mark", 3, 0x2010),
      ],
    );
    const r = await run("inventory.procedures", b);
    assert.deepEqual(sizes(r), [
      ["a", "0x1000", 0x10],
      ["b", "0x1020", 8],
      ["c", "0x1040", 0x20],
      ["sized", "0x1060", 0x10],
      ["last", "0x1080", 0x80],
      ["d", "0x1108", 0x38],
      ["in_data", "0x2000", 0x40],
    ]);
    assert.equal(r.coverage, "complete");
    // what follows the function is named after the symbol that ends it
    assert.deepEqual(await at(run, b, 0x100f), ["a+0xf", "inside", null]);
    assert.deepEqual(await at(run, b, 0x1010), ["next+0x0", "next", null]);
    assert.deepEqual(await at(run, b, 0x101c), ["after+0x4", "after", null]);
    assert.equal((await run("read.symbol", b, { name: "next" })).data.procedure, null);
    // an object file: in each section its own
    const object = elf(
      REL,
      [code(16, undefined, ".text.a"), code(16, undefined, ".text.b"), data(16)],
      [
        sym("a", 1, 0),
        label("next", 1, 8),
        sym("b", 2, 0),
        label("inside", 2, 4, LOCAL),
        sym("c", 3, 0),
        label("mark", 3, 4),
      ],
    );
    assert.deepEqual(sizes(await run("inventory.procedures", object)), [
      ["a", "0x0", 8],
      ["b", "0x0", 16],
      ["c", "0x0", 16],
    ]);
    assert.deepEqual((await run("read.symbol", object, { name: "next" })).data.procedure, null);
  });
});

test("[+RX-1/procedure-sizes] the entries after a zero length in .eh_frame are read too", async () => {
  const text = code(0x100, 0x1000);
  const listed = [
    [null, "0x1000", 0x10],
    [null, "0x1020", 0x20],
  ];
  await withDir(async (run) => {
    for (const [why, table] of [
      ["no end marker", unwind([0x1000, 0x10], [0x1020, 0x20])],
      ["one at the end", unwind([0x1000, 0x10], [0x1020, 0x20], null)],
      ["one between them", unwind([0x1000, 0x10], null, [0x1020, 0x20])],
      ["several", unwind(null, [0x1000, 0x10], null, null, [0x1020, 0x20], null, null)],
      ["two tables joined", Buffer.concat([unwind([0x1000, 0x10], null), unwind([0x1020, 0x20], null)])],
    ] as const) {
      const r = await run("inventory.procedures", elf(EXEC, [text, ehFrame(table)]));
      assert.deepEqual([sizes(r), r.coverage], [listed, "complete"], why);
    }
    // what follows and is no entry is not passed over in silence
    const cut = Buffer.concat([unwind([0x1000, 0x10], null), Buffer.from([0x40, 0, 0, 0, 1, 0, 0, 0])]);
    const r = await run("inventory.procedures", elf(EXEC, [text, ehFrame(cut)]));
    assert.deepEqual([sizes(r), r.coverage], [listed.slice(0, 1), "partial"]);
    assert.match(r.limitations.join("\n"), /^\.eh_frame could not be read to its end: /m);
  });
});

test("[-RX-1/procedure-sizes] where .eh_frame cannot be read to its end, it does not list every start, and a function without a recorded size has none", async () => {
  // as in a library without .symtab: two dynamic symbols without a size, and an unwind entry for a third function
  const file = (table: Buffer) =>
    stripped(elf(DYN, [code(0x100, 0x1000), ehFrame(table)], [sym("one", 1, 0x1000), sym("two", 1, 0x1020)]));
  const table = unwind([0x1040, 0x10]);
  await withDir(async (run) => {
    const whole = await run("inventory.procedures", file(table));
    assert.deepEqual(sizes(whole), [
      ["one", "0x1000", 0x20],
      ["two", "0x1020", 0x20],
      [null, "0x1040", 0x10],
    ]);
    assert.equal(whole.coverage, "complete");
    // then an entry that runs past the section
    const cut = Buffer.concat([table, Buffer.from([0x40, 0, 0, 0, 1, 0, 0, 0])]);
    const r = await run("inventory.procedures", file(cut));
    assert.deepEqual(sizes(r), [
      ["one", "0x1000", null],
      ["two", "0x1020", null],
      [null, "0x1040", 0x10],
    ]);
    assert.equal(r.coverage, "partial");
    assert.match(r.limitations.join("\n"), /^\.eh_frame could not be read to its end: /m);
    assert.match(r.limitations.join("\n"), /^the file records no size for 2 functions, /m);
  });
});

test("[+RX-1/procedure-sizes] a function at address 0 is listed like any other where a loaded section holds that address, as in firmware; elsewhere it has no place and is left out", async () => {
  await withDir(async (run) => {
    for (const [what, machine, thumb] of [
      ["x86-64", X86_64, 0],
      ["ARM", ARM, 0],
      ["Thumb", ARM, 1],
    ] as const) {
      const symbols = (base: number) => [
        sym("start", 1, base + thumb, 6),
        sym("run", 1, base + 6 + thumb, 6),
        sym("open", 1, base + 12 + thumb),
      ];
      const b = elf(EXEC, [code(0x20, 0)], symbols(0), undefined, machine);
      const r = await run("inventory.procedures", b);
      const listed = [
        ["start", "0x0", 6],
        ["run", "0x6", 6],
        ["open", "0xc", 0x14],
      ];
      assert.deepEqual([sizes(r), r.coverage, r.limitations], [listed, "complete", []], what);
      const start = (await run("read.symbol", b, { address: "0x4" })).data;
      assert.deepEqual([start.label, start.procedure?.addr], ["start+0x4", "0x0"], what);
      // no section at 0, and one that is not loaded, whose address is always 0
      const note: ElfSection = { name: ".comment", data: bytes(0x20) };
      for (const sections of [[code(0x20, 0x1000)], [code(0x20, 0x1000), note]]) {
        const all = [...symbols(0x1000), sym("nowhere", 1, thumb, 6)];
        const other = await run("inventory.procedures", elf(EXEC, sections, all, undefined, machine));
        const names = sizes(other).map(([name]: Any) => name);
        assert.deepEqual([names, other.coverage], [["start", "run", "open"], "complete"], what);
      }
    }
  });
});

test("[-RX-1/object-files] an unwind table that is only its end marker leaves nothing out of an object file; one with anything else does", async () => {
  await withDir(async (run) => {
    for (const [table, coverage, limitations] of [
      [Buffer.alloc(4), "complete", [OFFSETS]],
      [Buffer.from([16, 0, 0, 0]), "partial", [UNWIND, OFFSETS]],
      [unwind([0, 16], null), "partial", [UNWIND, OFFSETS]],
    ] as const)
      for (const op of ["inventory.procedures", "inventory.symbols", "inventory.overview"]) {
        const r = await run(op, elf(REL, [code(16), { name: ".eh_frame", data: table }], [sym("f", 1, 0, 16)]));
        assert.deepEqual([r.coverage, r.limitations], [coverage, limitations], `${op} ${table.length}`);
      }
    // four bytes that the file does not have are not known to be the end marker
    const cut = elf(REL, [code(16), { name: ".eh_frame", offset: 0x7ffffff0, size: 4 }], [sym("f", 1, 0, 16)]);
    const r = await run("inventory.procedures", cut);
    assert.deepEqual([r.coverage, r.limitations.includes(UNWIND)], ["partial", true]);
  });
});

test("[-RX-1/object-files] a table of section numbers that ends past the file, and a value past its section, lead to no place in the file", async () => {
  await withDir(async (run) => {
    // the number of the second symbol's section would be past the end of the file
    const b = elf(REL, [code(16), code(16)], [sym("a", 1, 0, 4), sym("b", XINDEX, 0, 4)], [0, 0, 2]);
    const header = 64 + 5 * 64; // of .symtab_shndx, the fifth section
    assert.equal(b.readUInt32LE(header + 4), 18);
    b.writeBigUInt64LE(BigInt(b.length - 8), header + 24);
    const r = await run("inventory.procedures", b);
    assert.deepEqual([sizes(r), r.coverage], [[["a", "0x0", 4]], "partial"]);
    assert.ok(r.limitations.some((l) => l.startsWith("1 symbols are in a section whose number could not be found")));
    // bytes of the next section are not those of a symbol of this one
    const far = elf(REL, [code(16), data(4096)], [sym("in", 1, 15, 1), sym("past", 1, 16, 4), sym("far", 1, 1000, 4)]);
    const offset = async (name: string) => (await run("read.symbol", far, { name })).data.symbols[0].offset;
    const start = Number(far.readBigUInt64LE(64 + 64 + 24)); // sh_offset of the first section
    assert.ok(start + 1000 < far.length);
    assert.deepEqual([await offset("in"), await offset("past"), await offset("far")], [start + 15, null, null]);
  });
});
