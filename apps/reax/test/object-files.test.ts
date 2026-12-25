// Which functions a file has, where each is and how long: ELF object files, unwind entries that cannot
// be trusted, x64 PE functions in several parts, sizes a file does not record, and a wasm function's
// names. The committed files are compared with what GNU readelf and LLVM read in them (bench/oracle/
// functions.json, written by scripts/oracle.ts). The other files are built field by field, so
// what they hold is known without reading them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CHAINED_FIXTURE, EXPORTS_FIXTURE, OBJECT_FIXTURE } from "../scripts/extra-fixtures.ts";
import { runOperation } from "../src/ops/registry.ts";
import {
  ABS,
  COMMON,
  DATA,
  type ElfSection,
  type ElfSymbol,
  EXEC,
  elf,
  FILE,
  FUNC,
  NOTYPE,
  REL,
  SECTION,
  TLS,
  XINDEX,
} from "./elf-file.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; text: string; coverage: string; limitations: string[] };
type Run = (op: string, b: Buffer, args?: Any) => Promise<Result>;

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
const EXTRA = join(REAX, "fixtures", "extra");
const KEYS: Any = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "functions.json"), "utf8")).files;
const OBJECT = readFileSync(join(EXTRA, OBJECT_FIXTURE));
const KEY = KEYS[OBJECT_FIXTURE] as {
  sections: { index: number; name: string; type: string; offset: number; size: number }[];
  symbols: { name: string; value: string; size: number; type: string; bind: string; section: number | string }[];
};
/** The constant each function of the object file holds (scripts/extra-fixtures.ts). */
const CONSTANT: Record<string, number> = {
  reax_first: 0x11111111,
  reax_alias: 0x11111111,
  reax_local: 0x22222222,
  reax_weak: 0x33333333,
  reax_pair_a: 0x44444444,
  reax_pair_b: 0x55555555,
  reax_caller: 0x66666666,
};
const UNWIND = "this is an object file: its unwind table (.eh_frame) needs the linker's relocations and was not read";
const OFFSETS = "this is an object file: an address is an offset in the symbol's section";
const STRIPPED = "hello-x86_64-linux-gnu.2.28-s";

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-object-"));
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

const code = (n: number) => Buffer.alloc(n, 0x90);
const rows = (r: Result) => r.data.items.map((p: Any) => [p.section, p.addr, p.size, p.name]);

test("[+RX-1/object-files] every function readelf gives for an object file is a procedure at its offset in its own section, and read.symbol finds its bytes there", async () => {
  const functions = KEY.symbols.filter((s) => s.type === "FUNC");
  assert.deepEqual(functions.map((f) => f.name).sort(), Object.keys(CONSTANT).sort());
  assert.ok(functions.filter((f) => f.value === "0x0").length >= 5, "most start at offset 0");
  // one procedure for each section and offset: an alias has its function's, under the first name
  const want = new Map<string, (typeof functions)[number]>();
  for (const f of functions) if (!want.has(`${f.section} ${f.value}`)) want.set(`${f.section} ${f.value}`, f);
  const sorted = [...want.values()].sort(
    (a, b) => Number(a.section) - Number(b.section) || Number(a.value) - Number(b.value),
  );
  await withDir(async (run) => {
    assert.deepEqual(
      rows(await run("inventory.procedures", OBJECT)),
      sorted.map((f) => [KEY.sections[f.section as number]!.name, f.value, f.size, f.name]),
    );
    for (const f of functions) {
      const section = KEY.sections[f.section as number]!;
      const { data } = await run("read.symbol", OBJECT, { name: f.name });
      assert.equal(data.symbols.length, 1, f.name);
      const [s] = data.symbols;
      const offset = section.offset + Number(f.value);
      assert.deepEqual([s.addr, s.size, s.section, s.offset], [f.value, f.size, section.name, offset], f.name);
      const bytes = OBJECT.subarray(s.offset, s.offset + s.size);
      assert.ok(bytes.includes(Buffer.alloc(4, CONSTANT[f.name]! & 0xff)), `${f.name} holds its constant`);
      assert.deepEqual([data.procedure.section, data.procedure.addr], [section.name, f.value], f.name);
    }
    // data: its bytes, and none for a section that has none in the file (.bss)
    const at = async (name: string) => (await run("read.symbol", OBJECT, { name })).data;
    const counter = await at("reax_counter");
    assert.equal(OBJECT.readInt32LE(counter.symbols[0].offset), 7);
    const text = await at("reax_text");
    assert.equal(OBJECT.toString("latin1", text.symbols[0].offset, text.symbols[0].offset + 19), "reax object fixture");
    assert.deepEqual(
      [(await at("reax_zeroed")).symbols[0].offset, counter.procedure, text.procedure],
      [null, null, null],
    );
    assert.equal((await at("reax_external")).symbols[0].defined, false);
    // an offset in one function only is that function
    const { data, limitations } = await run("read.symbol", OBJECT, { address: "0x20" });
    const caller = KEY.sections.find((x) => x.name === ".text.reax_caller")!;
    assert.deepEqual([data.label, data.delta, data.offset], ["reax_caller+0x20", 0x20, caller.offset + 0x20]);
    assert.deepEqual(limitations, [UNWIND, OFFSETS]);
  });
});

test("[-RX-1/object-files] the unwind table of an object file is not read and every result over it says so; without one the result is complete", async () => {
  const eh = KEY.sections.find((s) => s.name === ".eh_frame")!;
  assert.ok(eh.size > 0);
  const table = Number(OBJECT.readBigUInt64LE(40)) + eh.index * 64;
  const changed = (change: (b: Buffer) => void) => {
    const b = Buffer.from(OBJECT);
    change(b);
    return b;
  };
  const empty = changed((b) => b.writeBigUInt64LE(0n, table + 32));
  const none = elf(REL, [{ name: ".text", data: code(8) }], [{ name: "f", value: 0, size: 8, section: 1 }]);
  await withDir(async (run) => {
    for (const [op, args] of [
      ["inventory.procedures", {}],
      ["inventory.overview", {}],
      ["inventory.symbols", {}],
      ["read.symbol", { name: "reax_first" }],
      ["read.symbol", { name: "no_such_symbol" }],
    ] as const) {
      const r = await run(op, OBJECT, args);
      assert.deepEqual([r.coverage, r.limitations], ["partial", [UNWIND, OFFSETS]], op);
      for (const b of [empty, none]) {
        const whole = await run(op, b, args);
        assert.deepEqual([whole.coverage, whole.limitations], ["complete", [OFFSETS]], op);
      }
    }
    assert.deepEqual(rows(await run("inventory.procedures", none)), [[".text", "0x0", 8, "f"]]);
    // a file that keeps only its debug information has the table's header without its bytes
    const debug = await run(
      "inventory.procedures",
      changed((b) => b.writeUInt32LE(8, table + 4)),
    );
    assert.deepEqual(
      [debug.coverage, debug.limitations],
      ["partial", [".eh_frame has no bytes in this file", OFFSETS]],
    );
    // stripped: no symbols, so nothing to list
    const bare = elf(REL, [{ name: ".text", data: code(8) }]);
    bare.writeUInt32LE(1, 64 + 2 * 64 + 4); // .symtab's type
    bare.write("X", bare.lastIndexOf(".symtab"), "latin1");
    const stripped = await run("inventory.procedures", bare);
    assert.deepEqual([stripped.data.page.total, stripped.coverage], [0, "complete"]);
    assert.match(stripped.limitations.join(), /no \.symtab \(stripped\): nothing else in an object file names/);
  });
});

test("[-RX-1/object-files] [-RX-1/coverage-symbol] an offset that functions of several sections share is given to none of them; every section with a symbol there is named, the first 20 if there are more", async () => {
  await withDir(async (run) => {
    const shared = await run("read.symbol", OBJECT, { address: "0x4" });
    assert.deepEqual(
      [shared.data.label, shared.data.procedure, shared.data.symbol, shared.data.offset, shared.data.delta],
      [null, null, null, null, null],
    );
    const note = shared.limitations.at(-1)!;
    const holds = KEY.symbols.filter(
      (s) => typeof s.section === "number" && Number(s.value) <= 4 && 4 < Number(s.value) + s.size,
    );
    const sections = new Set(holds.map((s) => s.section as number));
    assert.ok(sections.size >= 6);
    assert.match(
      note,
      new RegExp(`^0x4 is an offset in a section, and ${sections.size} sections have a symbol there: `),
    );
    assert.match(note, /; none is picked: ask by name$/);
    for (const i of sections) assert.ok(note.includes(`+0x4 (${KEY.sections[i]!.name})`), KEY.sections[i]!.name);
    // the only function there is picked, and the data there is named beside it
    const one = await run("read.symbol", OBJECT, { address: "0xe" });
    assert.equal(one.data.label, "reax_caller+0xe");
    assert.match(
      one.limitations.at(-1)!,
      /^0xe is an offset in a section, and 3 sections have a symbol there: reax_caller\+0xe \(\.text\.reax_caller\), .*reax_text\+0xe \(\.rodata\).*; this result is for the first, the only function$/,
    );
    // past everything
    const far = await run("read.symbol", OBJECT, { address: "0x1000" });
    assert.deepEqual([far.data.label, far.data.offset, far.limitations], [null, null, [UNWIND, OFFSETS]]);
    assert.match(far.text, /0x1000 is in no known procedure or symbol/);
    // the names of at most 20 sections, and then the result is not whole
    const many = (n: number) =>
      elf(
        REL,
        Array.from({ length: n }, (_, i) => ({ name: `.text.${i}`, data: code(4) })),
        Array.from({ length: n }, (_, i) => ({ name: `f${i}`, value: 0, size: 4, section: i + 1 })),
      );
    const twenty = await run("read.symbol", many(20), { address: "0" });
    assert.equal(twenty.coverage, "complete");
    assert.match(
      twenty.limitations.at(-1)!,
      /20 sections have a symbol there: f0\+0x0 .*f19\+0x0 \(\.text\.19\); none/,
    );
    const more = await run("read.symbol", many(25), { address: "0" });
    assert.equal(more.coverage, "partial");
    assert.match(
      more.limitations.join("\n"),
      /25 sections have a symbol there: .*f19\+0x0 \(\.text\.19\), and 5 more;/,
    );
  });
});

test("[-RX-1/object-files] a symbol whose section cannot be told, or whose bytes are not in its section or the file, is counted", async () => {
  const sections: ElfSection[] = [
    { name: ".text", data: code(16) },
    { name: ".text", data: Buffer.alloc(16, 0xcc) },
  ];
  const f = (name: string, section: number, value = 0, size: number | bigint = 4): ElfSymbol => ({
    name,
    value,
    size,
    section,
  });
  await withDir(async (run) => {
    // the section number of .symtab_shndx, for a symbol that says it is there
    const wide = elf(REL, sections, [f("a", 1), f("b", XINDEX)], [0, 0, 2]);
    const r = await run("inventory.procedures", wide);
    assert.deepEqual(
      [r.coverage, rows(r)],
      [
        "complete",
        [
          [".text", "0x0", 4, "a"],
          [".text", "0x0", 4, "b"],
        ],
      ],
    );
    const at = (await run("read.symbol", wide, { name: "b" })).data.symbols[0].offset;
    assert.deepEqual([...wide.subarray(at, at + 2)], [0xcc, 0xcc], "two sections of one name are told apart");
    // no such table, one that is too short, and numbers of no section
    for (const [b, n] of [
      [elf(REL, sections, [f("a", 1), f("b", XINDEX)]), 1],
      [elf(REL, sections, [f("a", 1), f("b", XINDEX)], [0, 0]), 1],
      [elf(REL, sections, [f("a", 1), f("b", XINDEX)], [0, 0, 99]), 1],
      [elf(REL, sections, [f("a", 1), f("b", 99), f("c", 0xff02)]), 2],
    ] as const) {
      const lost = await run("inventory.procedures", b);
      assert.deepEqual([lost.coverage, rows(lost)], ["partial", [[".text", "0x0", 4, "a"]]]);
      assert.ok(
        lost.limitations.some((l) => l.startsWith(`${n} symbols are in a section whose number could not be found`)),
      );
      const name = await run("read.symbol", b, { name: "b" });
      assert.deepEqual(
        [name.data.symbols[0].section, name.data.symbols[0].offset, name.data.procedure],
        [null, null, null],
      );
    }
    // absolute functions have no section; a common symbol has no bytes yet
    const values = elf(REL, sections, [
      f("fixed", ABS, 0x7000),
      f("a", 1),
      { ...f("shared", COMMON, 16, 64), type: DATA },
    ]);
    const v = await run("inventory.procedures", values);
    assert.deepEqual(
      [v.coverage, rows(v)],
      [
        "complete",
        [
          ["*ABS*", "0x7000", 4, "fixed"],
          [".text", "0x0", 4, "a"],
        ],
      ],
    );
    for (const name of ["fixed", "shared"])
      assert.equal((await run("read.symbol", values, { name })).data.symbols[0].offset, null, name);
    // a range that its section does not hold, and one that ends with it
    for (const [value, size, n] of [
      [0, 16, 0],
      [8, 9, 1],
      [0, 1n << 63n, 1],
      [1000, 4, 1],
    ] as const) {
      const o = await run("read.symbol", elf(REL, sections, [f("a", 1, value, size)]), { name: "a" });
      assert.equal(o.coverage, n ? "partial" : "complete", `${value} ${size}`);
      assert.equal(o.limitations.filter((l) => /^1 functions have a range that runs past/.test(l)).length, n);
      if (value === 1000) assert.equal(o.data.symbols[0].offset, null);
    }
    // a section past the end of the file
    const cut = elf(REL, [{ name: ".text", offset: 0x7ffffff0, size: 16 }], [f("a", 1)]);
    const c = await run("read.symbol", cut, { name: "a" });
    assert.deepEqual([c.data.symbols[0].offset, c.coverage], [null, "partial"]);
    assert.match(c.limitations.join(), /1 sections run past the end of the file/);
    // functions without a size run to the next one of their own section, or to its end
    const sizes = elf(REL, sections, [f("a", 1, 0, 0), f("b", 1, 6, 0), f("c", 2, 2, 0)]);
    assert.deepEqual(
      rows(await run("inventory.procedures", sizes)).map((x: Any) => [x[3], x[2]]),
      [
        ["a", 6],
        ["b", 10],
        ["c", 14],
      ],
    );
  });
});

/** One entry of .eh_frame: its length, its CIE id or pointer, and the rest. */
const record = (id: number, rest: number[]) => {
  const b = Buffer.alloc(8 + rest.length);
  b.writeUInt32LE(4 + rest.length, 0);
  b.writeUInt32LE(id, 4);
  b.set(rest, 8);
  return b;
};
/** A CIE with an augmentation string and, for a string that starts with "z", its data. */
const cie = (augmentation: string, data: number[] = [], version = 1) =>
  record(0, [
    version,
    ...Buffer.from(`${augmentation}\0`, "latin1"),
    1,
    0x78,
    16,
    ...(augmentation.startsWith("z") ? [data.length, ...data] : []),
  ]);
const u64 = (v: bigint) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(v);
  return [...b];
};
/** An ELF program whose .eh_frame holds the first CIE, an entry of it for each range, then `more`. */
function unwinding(first: Buffer, ranges: [bigint, bigint][], more: Buffer[] = []): Buffer {
  let at = first.length;
  const entries = ranges.map(([start, size]) => {
    const e = record(at + 4, [...u64(start), ...u64(size)]);
    at += e.length;
    return e;
  });
  return elf(EXEC, [
    { name: ".text", data: code(0x100), addr: 0x1000n },
    { name: ".eh_frame", data: Buffer.concat([first, ...entries, ...more]), addr: 0x3000n },
  ]);
}
const starts = (r: Result) => r.data.items.map((p: Any) => [p.addr, p.size]);
const LOST = (n: number) =>
  new RegExp(`^${n} entries of \\.eh_frame are cut short, or name no CIE that could be read`, "m");
const OUTSIDE = (n: number) => new RegExp(`^${n} entries of \\.eh_frame give a range outside the address space`, "m");

test("[-RX-1/coverage-overview] an unwind entry whose CIE is not found is counted, not read with a guessed encoding", async () => {
  const intact = readFileSync(join(BIN, STRIPPED));
  const section = Number(intact.readBigUInt64LE(40));
  const names = Number(intact.readBigUInt64LE(section + intact.readUInt16LE(62) * 64 + 24));
  const header = Array.from({ length: intact.readUInt16LE(60) }, (_, i) => section + i * 64).find((h) => {
    const at = names + intact.readUInt32LE(h);
    return intact.toString("latin1", at, intact.indexOf(0, at)) === ".eh_frame";
  })!;
  /** Where each entry's CIE pointer is. */
  const pointers: number[] = [];
  for (let p = Number(intact.readBigUInt64LE(header + 24)); intact.readUInt32LE(p); p += 4 + intact.readUInt32LE(p))
    if (intact.readUInt32LE(p + 4)) pointers.push(p + 4);
  await withDir(async (run) => {
    const whole = await run("inventory.procedures", intact);
    assert.deepEqual([whole.data.items.length, whole.coverage], [pointers.length, "complete"]);
    for (const damaged of [pointers.slice(0, 1), pointers]) {
      const b = Buffer.from(intact);
      for (const p of damaged) b.writeUInt32LE(b.readUInt32LE(p) + 4, p);
      const r = await run("inventory.procedures", b);
      assert.equal(r.coverage, "partial");
      assert.match(r.limitations.join("\n"), LOST(damaged.length));
      const left = new Set(starts(r).map(String));
      assert.equal(left.size, pointers.length - damaged.length);
      assert.ok(
        [...left].every((x) => starts(whole).map(String).includes(x)),
        "nothing is invented",
      );
    }
  });
});

test("[-RX-1/coverage-overview] an unwind entry is read only in an encoding its CIE names and this reader knows; the others are counted, and the rest of the table is read", async () => {
  const good = cie("");
  const range: [bigint, bigint][] = [[0x1000n, 0x20n]];
  await withDir(async (run) => {
    const list = (b: Buffer) => run("inventory.procedures", b);
    for (const first of [
      good,
      cie("eh"),
      cie("z"),
      cie("zR", [0x00]),
      cie("zR", [0x04]),
      cie("", [], 3),
      cie("zPLR", [0x00, ...u64(0x1010n), 0x1b, 0x00]),
    ]) {
      const r = await list(unwinding(first, range));
      assert.deepEqual([starts(r), r.coverage], [[["0x1000", 0x20]], "complete"], first.toString("hex"));
    }
    // relative to the field, which is at 0x3000 + the CIE + the entry's length and pointer
    const relative = cie("zR", [0x1c]);
    const field = 0x3000n + BigInt(relative.length) + 8n;
    const near = await list(unwinding(relative, [[BigInt.asUintN(64, 0x1000n - field), 0x20n]]));
    assert.deepEqual([starts(near), near.coverage], [[["0x1000", 0x20]], "complete"]);
    for (const [why, first] of [
      ["an unknown version", cie("", [], 9)],
      ["an unknown augmentation", cie("X")],
      ["an unknown letter before the encoding", cie("zXR", [0x00])],
      ["an encoding relative to data", cie("zR", [0x30])],
      ["an encoding through a pointer", cie("zR", [0x80])],
      ["an unknown pointer format", cie("zR", [0x05])],
      ["an unknown personality format", cie("zPR", [0x05, 0x00])],
      ["no encoding where the string says one", cie("zR")],
      ["a string that does not end", record(0, [1, 0x7a, 0x52])],
      ["a string longer than any known", cie("zSSSSSSSSR", [0x00])],
    ] as const) {
      // the damaged CIE's entry is counted; the entry of the CIE after it is listed
      const next = [good, record(good.length + 4, [...u64(0x1040n), ...u64(0x10n)])];
      const r = await list(unwinding(first, range, next));
      assert.deepEqual([starts(r), r.coverage], [[["0x1040", 0x10]], "partial"], why);
      assert.match(r.limitations.join("\n"), LOST(1), why);
    }
    // entries that end before their range does: the next entry's bytes are not read as theirs
    for (const rest of [[], u64(0x1000n), [...u64(0x1000n), 1, 0, 0]]) {
      const r = await list(
        unwinding(
          good,
          [],
          [record(good.length + 4, rest), record(good.length + 16 + rest.length - 4, [...u64(0x1040n), ...u64(0x10n)])],
        ),
      );
      assert.match(r.limitations.join("\n"), LOST(1), `${rest.length} bytes`);
      assert.ok(!starts(r).some(([a]: [string]) => a === "0x1000"), `${rest.length} bytes`);
    }
    const tiny = await list(unwinding(good, range, [Buffer.from([2, 0, 0, 0, 0, 0])]));
    assert.deepEqual([starts(tiny), tiny.coverage], [[["0x1000", 0x20]], "partial"]);
    assert.match(tiny.limitations.join("\n"), LOST(1));
  });
});

test("[-RX-1/coverage-overview] an unwind entry that ends past the last address is counted, and one that ends at it is listed", async () => {
  await withDir(async (run) => {
    const past = await run(
      "inventory.procedures",
      unwinding(cie(""), [
        [0xfffffffffffffff0n, 32n],
        [0x1000n, 0x20n],
      ]),
    );
    assert.deepEqual([starts(past), past.coverage], [[["0x1000", 0x20]], "partial"]);
    assert.match(past.limitations.join("\n"), OUTSIDE(1));
    const last = await run("inventory.procedures", unwinding(cie(""), [[0xffffffffffffffe0n, 32n]]));
    assert.deepEqual([starts(last), last.coverage], [[["0xffffffffffffffe0", 32]], "complete"]);
  });
});

test("[-rea.tool/address_name] an address is named after code or data, never after a source file, a section, an absolute value or an offset in a thread", async () => {
  const s = (name: string, value: number, section: number, type: number, size = 0): ElfSymbol => ({
    name,
    value,
    section,
    type,
    size,
  });
  const program = elf(
    EXEC,
    [
      { name: ".text", data: code(0x100), addr: 0x1000n },
      { name: ".tdata", data: code(0x10), addr: 0x2000n },
    ],
    [
      s("init.c", 0, ABS, FILE),
      s("", 0x1000, 1, SECTION),
      s("constant", 0x900, ABS, NOTYPE),
      s("", 0x1008, 1, FUNC, 4),
      s("per_thread", 0x8, 2, TLS, 4),
      s("label", 0x1010, 1, NOTYPE),
      s("table", 0x1020, 1, DATA, 8),
      s("main", 0x1040, 1, FUNC, 0x10),
      s("nowhere", 0x1060, 99, NOTYPE),
    ],
  );
  await withDir(async (run) => {
    const at = async (address: string, b = program) => {
      const { data } = await run("read.symbol", b, { address });
      return [data.label, data.symbol?.name ?? null];
    };
    for (const a of ["0x4", "0xc", "0x40", "0x950", "0x1004"]) assert.deepEqual(await at(a), [null, null], a);
    assert.deepEqual(await at("0x100a"), ["sub_1008+0x2", null]);
    assert.deepEqual(await at("0x1014"), ["label+0x4", "label"]);
    assert.deepEqual(await at("0x1024"), ["table+0x4", "table"]);
    assert.deepEqual(await at("0x1030"), ["table+0x10 (past its end)", "table"]);
    assert.deepEqual(await at("0x1048"), ["main+0x8", "main"]);
    assert.deepEqual(await at("0x1064"), ["main+0x24 (past its end)", "main"]);
    // an unstripped program: its first symbol is a source file, at 0
    const file = readFileSync(join(BIN, "hello-x86_64-linux-gnu.2.28-g"));
    assert.deepEqual(await at("0x40", file), [null, null]);
    // in an object file a thread's variable is at its offset in its section like any other
    const object = elf(REL, [{ name: ".tdata", data: code(0x10) }], [s("per_thread", 8, 1, TLS, 4)]);
    assert.deepEqual(await at("0x9", object), ["per_thread+0x1", "per_thread"]);
  });
});

/** An entry of an x64 .pdata table. Its unwind data says that it is a function, unless it is a part
 * `of` another entry (`through` this many records that .pdata does not list), `sees` another entry
 * instead of unwind data, or has a `chain` or `data` as given. */
test("[+rea.tool/address_name] a symbol without a size names an address of its own section, not of the next one, and its own address wherever that is; where it may not, one whose size covers the address does", async () => {
  const b = elf(
    EXEC,
    [
      { name: ".text", addr: 0x1000n, data: code(0x100) },
      { name: ".data", addr: 0x1100n, data: code(0x100) },
      { name: ".bss", type: 8, addr: 0x1200n, size: 0x100 },
    ],
    [
      { name: "table", value: 0x1000, size: 0x160, type: DATA, section: 1 },
      { name: "_etext", value: 0x1100, type: NOTYPE, section: 1 },
      { name: "small", value: 0x11f0, size: 4, type: DATA, section: 2 },
      { name: "_edata", value: 0x1200, type: NOTYPE, section: 2 },
      { name: "__bss_start", value: 0x1200, type: NOTYPE, section: 3 },
      { name: "_end", value: 0x1300, type: NOTYPE, section: 3 },
    ],
  );
  await withDir(async (run) => {
    const at = async (address: string) => (await run("read.symbol", b, { address })).data;
    const labels: [string, string | null, boolean | null][] = [
      ["0x1100", "_etext+0x0", null],
      ["0x1150", "table+0x150", true],
      ["0x1160", null, null],
      ["0x11f8", "small+0x8 (past its end)", false],
      ["0x1200", "_edata+0x0", null],
      ["0x1210", "__bss_start+0x10", null],
      ["0x1300", "_end+0x0", null],
      ["0x1310", null, null],
    ];
    for (const [address, label, covers] of labels) {
      const d = await at(address);
      assert.deepEqual([d.label, d.symbolCovers], [label, covers], address);
      if (label === null) assert.deepEqual([d.symbol, d.symbolDelta, d.delta], [null, null, null], address);
    }
  });
});

interface PdataEntry {
  begin: number;
  end: number;
  of?: number;
  through?: number;
  sees?: number;
  chain?: [begin: number, end: number, data: number];
  data?: number;
  codes?: number;
  version?: number;
}
const IMAGE = 0x140000000n;
/** The sections of pe(), by RVA: code for 0x8000 bytes, .pdata, and .xdata with 1024 bytes an entry. */
const [CODE, PDATA, XDATA] = [0x1000, 0x100000, 0x200000];
const unwindOf = (i: number) => XDATA + i * 1024;

/** An x64 PE file with these .pdata entries. */
function pe(entries: PdataEntry[]): Buffer {
  const pdata = Buffer.alloc(entries.length * 12);
  const xdata = Buffer.alloc(entries.length * 1024);
  entries.forEach((e, i) => {
    const data = e.data ?? (e.sees === undefined ? unwindOf(i) : PDATA + e.sees * 12 + 1);
    [e.begin, e.end, data].forEach((v, k) => {
      pdata.writeUInt32LE(v, i * 12 + k * 4);
    });
  });
  entries.forEach((e, i) => {
    const chained = e.of !== undefined || e.chain !== undefined;
    const codes = e.codes ?? 0;
    xdata.set([(e.version ?? 1) | (chained ? 4 << 3 : 0), 0, codes, 0], i * 1024);
    const at = i * 1024 + 4 + 2 * (codes + (codes % 2));
    const through = e.through ?? 0;
    for (let k = 1; k <= through; k++) {
      xdata.writeUInt32LE(unwindOf(i) + k * 16, at + k * 16 - 8);
      xdata[at + k * 16 - 4] = 1 | (4 << 3);
    }
    if (e.of !== undefined) pdata.copy(xdata, at + through * 16, e.of * 12, e.of * 12 + 12);
    e.chain?.forEach((v, k) => {
      xdata.writeUInt32LE(v, at + k * 4);
    });
  });
  const parts = [code(0x8000), pdata, xdata];
  const head = Buffer.alloc(0x400);
  head.write("MZ", 0, "latin1");
  head.writeUInt32LE(0x80, 0x3c);
  head.write("PE\0\0", 0x80, "latin1");
  head.writeUInt16LE(0x8664, 0x84);
  head.writeUInt16LE(parts.length, 0x86);
  head.writeUInt16LE(240, 0x94); // the optional header's size
  const opt = 0x98;
  head.writeUInt16LE(0x20b, opt);
  head.writeBigUInt64LE(IMAGE, opt + 24);
  head.writeUInt32LE(16, opt + 108);
  head.writeUInt32LE(PDATA, opt + 112 + 3 * 8);
  head.writeUInt32LE(pdata.length, opt + 112 + 3 * 8 + 4);
  let raw = head.length;
  parts.forEach((data, i) => {
    const h = opt + 240 + i * 40;
    head.write([".text", ".pdata", ".xdata"][i]!, h, "latin1");
    head.writeUInt32LE(data.length, h + 8);
    head.writeUInt32LE([CODE, PDATA, XDATA][i]!, h + 12);
    head.writeUInt32LE(data.length, h + 16);
    head.writeUInt32LE(raw, h + 20);
    head.writeUInt32LE(i ? 0x40000040 : 0x60000020, h + 36);
    raw += data.length;
  });
  return Buffer.concat([head, ...parts]);
}
/** Each procedure's RVA and size, then the RVA and size of each part apart from it. */
const ranges = (r: Result) =>
  r.data.items.map((p: Any) => [p, ...(p.parts ?? [])].flatMap((x: Any) => [Number(BigInt(x.addr) - IMAGE), x.size]));
const PARTS_OF = (n: number) =>
  `${n} entries of .pdata may be parts of other functions: their unwind data could not be read, or leads to no listed function`;
const NO_RANGE = (n: number) => `${n} entries of .pdata give no range inside a section of the image and were not read`;
/** What is said of every x64 file with .pdata. */
const LEAVES = ".pdata need not list a function that calls no other, so such functions may be missing here";

test("[+RX-1/pe-chained] in an x64 PE a part that follows its function makes it longer, a part elsewhere is kept with it, and an address in either is in the function", async () => {
  const entries = KEYS[CHAINED_FIXTURE].entries as { begin: string; end: string; chainedTo: string | null }[];
  const exports = KEYS[CHAINED_FIXTURE].exports as { name: string; addr: string }[];
  const first = (e: (typeof entries)[number]): string =>
    e.chainedTo === null ? e.begin : first(entries.find((x) => x.begin === e.chainedTo)!);
  // the rule, over LLVM's entries in address order
  const functions = entries
    .filter((e) => e.chainedTo === null)
    .map(({ begin, end }) => {
      const apart: { addr: string; size: number }[] = [];
      let last = end;
      for (const e of entries.filter((x) => x.chainedTo !== null && first(x) === begin))
        if (e.begin === last) last = e.end;
        else apart.push({ addr: e.begin, size: Number(BigInt(e.end) - BigInt(e.begin)) });
      return { addr: begin, size: Number(BigInt(last) - BigInt(begin)), apart };
    });
  const whole = functions.find((f) => f.apart.length)!;
  assert.deepEqual(
    [functions.length, whole.apart.length, entries.length],
    [2, 1, 4],
    "one part is joined, and one, a part of that part, lies apart",
  );
  const b = readFileSync(join(EXTRA, CHAINED_FIXTURE));
  await withDir(async (run) => {
    const r = await run("inventory.procedures", b);
    const listed = r.data.items.filter((p: Any) => p.sources.includes("pdata"));
    assert.deepEqual(
      listed.map((p: Any) => [p.addr, p.size, p.name, p.parts]),
      functions.map((f) => [
        f.addr,
        f.size,
        exports.find((x) => x.addr === f.addr)!.name,
        f.apart.length ? f.apart : undefined,
      ]),
    );
    assert.equal(r.coverage, "complete");
    assert.match(r.text, /\n {2}0x180001000 {2}25 bytes, and 1 part apart from it \(10 bytes\) {2}reax_whole /);
    for (const e of entries)
      for (const a of [BigInt(e.begin), BigInt(e.begin) + 1n, BigInt(e.end) - 1n]) {
        const { data, text } = await run("read.symbol", b, { address: `0x${a.toString(16)}` });
        const name = exports.find((x) => x.addr === first(e))!.name;
        const delta = Number(a - BigInt(first(e)));
        assert.deepEqual([data.procedure.name, data.delta], [name, delta], text);
        assert.equal(data.label, `${name}+0x${delta.toString(16)}`);
        assert.equal(/, in a part that lies apart from it$/.test(text), e.begin === whole.apart[0]!.addr, text);
      }
    // the constants in the source say which bytes are whose (scripts/extra-fixtures.ts)
    const holds = async (addr: string, size: number, byte: number) => {
      const { offset } = (await run("read.symbol", b, { address: addr })).data;
      return b.subarray(offset, offset + size).includes(Buffer.alloc(4, byte));
    };
    assert.ok(await holds(whole.addr, whole.size, 0x11));
    assert.ok(!(await holds(whole.addr, whole.size, 0x22)));
    assert.ok(await holds(whole.apart[0]!.addr, whole.apart[0]!.size, 0x22));
    // between the two parts lies another function
    assert.equal((await run("read.symbol", b, { address: "0x180001021" })).data.label, "reax_between+0x1");
  });
});

test("[+RX-1/pe-chained] a chain is followed over several levels, past any count of unwind codes, and through an entry that names another in place of unwind data", async () => {
  await withDir(async (run) => {
    const levels = await run(
      "inventory.procedures",
      pe([
        { begin: 0x1000, end: 0x1010 },
        { begin: 0x1010, end: 0x1020, of: 0, codes: 3 },
        { begin: 0x1020, end: 0x1030, of: 1, codes: 4, version: 2 },
        { begin: 0x1100, end: 0x1108, of: 2, codes: 255 },
        { begin: 0x1200, end: 0x1210 },
        { begin: 0x1210, end: 0x1220, sees: 4 },
        { begin: 0x1300, end: 0x1310, sees: 5 },
        { begin: 0x1310, end: 0x1318, of: 6 },
      ]),
    );
    assert.deepEqual(ranges(levels), [
      [0x1000, 0x30, 0x1100, 8],
      [0x1200, 0x20, 0x1300, 0x10, 0x1310, 8],
    ]);
    assert.deepEqual([levels.coverage, levels.limitations], ["complete", [LEAVES]]);
    // a part before its function, as in code that a profile moved
    const before = pe([
      { begin: 0x1000, end: 0x1010, of: 1 },
      { begin: 0x1100, end: 0x1110 },
    ]);
    assert.deepEqual(ranges(await run("inventory.procedures", before)), [[0x1100, 0x10, 0x1000, 0x10]]);
    const { data } = await run("read.symbol", before, { address: "0x140001004" });
    assert.deepEqual([data.label, data.delta], ["sub_140001100-0xfc", -0xfc]);
    // the first of 40 parts, each a part of the next: more levels than are followed
    const deep = (n: number) =>
      pe(
        Array.from({ length: n + 1 }, (_, i) => ({
          begin: 0x1000 + i * 16,
          end: 0x1008 + i * 16,
          ...(i < n ? { of: i + 1 } : {}),
        })),
      );
    const followed = await run("inventory.procedures", deep(30));
    assert.deepEqual([followed.data.items.length, followed.coverage], [1, "complete"]);
    assert.equal(followed.data.items[0].parts.length, 30);
    const tooDeep = await run("inventory.procedures", deep(40));
    assert.equal(tooDeep.coverage, "partial");
    assert.match(tooDeep.limitations.join(), /^\d+ entries of \.pdata may be parts of other functions/);
    // records that .pdata does not list are followed, at most as many as it has entries
    const by = (through: number) =>
      pe([
        { begin: 0x1000, end: 0x1010 },
        { begin: 0x1010, end: 0x1020, of: 0, through },
      ]);
    assert.deepEqual(ranges(await run("inventory.procedures", by(2))), [[0x1000, 0x20]]);
    const longer = await run("inventory.procedures", by(3));
    assert.deepEqual([ranges(longer).length, longer.limitations], [2, [PARTS_OF(1), LEAVES]]);
  });
});

test("[-RX-1/pe-chained] an entry whose unwind data cannot be read, or whose chain leads to no listed function, is listed as it stands and counted", async () => {
  const own = { begin: 0x1000, end: 0x1010 };
  const lone = { begin: 0x1100, end: 0x1120 };
  await withDir(async (run) => {
    for (const [why, entries, n] of [
      ["no section holds the unwind data", [own, { ...lone, data: 0x700000 }], 1],
      ["an unknown version", [own, { ...lone, version: 3 }], 1],
      ["a chain past the section's end", [own, { ...lone, chain: [0, 0, 0], data: unwindOf(2) - 8 }], 1],
      ["a chain to a range that .pdata does not list", [own, { ...lone, chain: [0x1500, 0x1510, unwindOf(0)] }], 1],
      ["a chain to unwind data that is not there", [own, { ...lone, chain: [0x1000, 0x1010, 0x700000] }], 1],
      ["an entry that names a place past .pdata", [own, { ...lone, sees: 90000 }], 1],
      ["an entry that is a part of itself", [own, { ...lone, of: 1 }], 1],
      ["an entry that names itself", [own, { ...lone, sees: 1 }], 1],
      ["two entries that are parts of each other", [own, { ...lone, of: 2 }, { begin: 0x1200, end: 0x1220, of: 1 }], 2],
    ] as [string, PdataEntry[], number][]) {
      const r = await run("inventory.procedures", pe(entries));
      assert.deepEqual(
        ranges(r),
        entries.map((e) => [e.begin, e.end - e.begin]),
        why,
      );
      assert.deepEqual([r.coverage, r.limitations], ["partial", [PARTS_OF(n), LEAVES]], why);
    }
    // the unwind data of a function is not needed when no entry says it is a part
    const plain = await run("inventory.procedures", pe([own, lone]));
    assert.deepEqual([ranges(plain).length, plain.coverage, plain.limitations], [2, "complete", [LEAVES]]);
    // at most 1000 parts are given for one function, and then the result is not whole
    const split = (n: number) =>
      pe([own, ...Array.from({ length: n }, (_, i) => ({ begin: 0x2000 + i * 2, end: 0x2001 + i * 2, of: 0 }))]);
    const full = await run("inventory.procedures", split(1000));
    assert.deepEqual([full.data.items[0].parts.length, full.coverage], [1000, "complete"]);
    const over = await run("inventory.procedures", split(1001));
    assert.deepEqual([over.data.items.length, over.data.items[0].parts.length], [1, 1000]);
    assert.deepEqual(
      [over.coverage, over.limitations],
      ["partial", ["1 functions have more than 1000 parts; the first 1000 are given", LEAVES]],
    );
  });
});

test("[-RX-1/coverage-overview] an x64 .pdata entry whose range is in no section of the image is counted, not listed as code", async () => {
  const own = { begin: 0x1000, end: 0x1010 };
  await withDir(async (run) => {
    for (const [why, begin, end] of [
      ["past the image", 0xfffffff0, 0xfffffffc],
      ["between two sections", 0x9000, 0x9010],
      ["past the end of its section", 0x8ff8, 0x9008],
      ["ends before it begins", 0x1100, 0x1000],
      ["empty", 0x1100, 0x1100],
    ] as const)
      for (const op of ["inventory.procedures", "inventory.overview"]) {
        const r = await run(op, pe([own, { begin, end }]));
        assert.deepEqual([r.coverage, r.limitations], ["partial", [NO_RANGE(1), LEAVES]], `${op}: ${why}`);
        if (op === "inventory.procedures") assert.deepEqual(ranges(r), [[0x1000, 0x10]], why);
      }
    const last = await run("inventory.procedures", pe([own, { begin: 0x8ff0, end: 0x9000 }]));
    assert.deepEqual([ranges(last).length, last.coverage], [2, "complete"], "the last bytes of a section");
  });
});

/** An arm64 Mach-O program: 0x100 bytes of __text at 0x100000400, a symbol for each name, and the
 * given bytes of LC_FUNCTION_STARTS, or no such command. */
function macho(symbols: [string, number][], starts?: number[]): Buffer {
  const names = Buffer.from(`\0${symbols.map(([n]) => `${n}\0`).join("")}`, "latin1");
  const table = Buffer.alloc(symbols.length * 16);
  symbols.forEach(([name, at], i) => {
    table.writeUInt32LE(names.indexOf(`\0${name}\0`, 0, "latin1") + 1, i * 16);
    table.set([0x0f, 1], i * 16 + 4);
    table.writeBigUInt64LE(0x100000000n + BigInt(at), i * 16 + 8);
  });
  const list = Buffer.from(starts ?? []);
  const b = Buffer.alloc(0x500 + table.length + names.length + list.length);
  const command = (at: number, words: number[]) => {
    words.forEach((w, i) => {
      b.writeUInt32LE(w, at + i * 4);
    });
  };
  command(0, [0xfeedfacf, 0x0100000c, 0, 2, starts ? 3 : 2, 152 + 24 + (starts ? 16 : 0), 0, 0]);
  command(32, [0x19, 152]);
  b.write("__TEXT", 40, "latin1");
  command(56, [0, 1, 0x1000, 0, 0, 0, b.length, 0, 5, 5, 1, 0]);
  b.write("__text", 104, "latin1");
  b.write("__TEXT", 120, "latin1");
  command(136, [0x400, 1, 0x100, 0, 0x400, 2, 0, 0, 0x80000400]);
  command(184, [0x2, 24, 0x500, symbols.length, 0x500 + table.length, names.length]);
  if (starts) command(208, [0x26, 16, 0x500 + table.length + names.length, list.length]);
  b.set([...table, ...names, ...list], 0x500);
  return b;
}
const MACHO_STARTS = "LC_FUNCTION_STARTS is absent or empty, so only functions with a symbol are listed, without sizes";
const PE_STARTS =
  "this file has no .pdata, so only the functions that its exports, entry point and Control Flow Guard, SafeSEH and TLS tables give are listed, without sizes";
const ELF_SIZES = (n: number) =>
  `the file records no size for ${n} functions, and nothing read whole in it lists every function start, so their sizes are not known`;
/** An ELF file from elf() whose symbols are its dynamic ones: .symtab becomes .dynsym. */
const dynamic = (b: Buffer, sections: number) => {
  b.writeUInt32LE(11, 64 + (sections + 1) * 64 + 4);
  return b;
};

test("[+RX-1/procedure-sizes] a function without a recorded size runs to the next start where the file lists every start: Mach-O function starts, a whole ELF symbol table or a whole unwind table", async () => {
  await withDir(async (run) => {
    const list = async (b: Buffer) => {
      const r = await run("inventory.procedures", b);
      return [r.data.items.map((p: Any) => [p.addr, p.size, p.name]), r.coverage, r.limitations];
    };
    // starts at 0x400, 0x410 and 0x430 from the start of __TEXT
    const mac = macho(
      [
        ["_a", 0x400],
        ["_c", 0x430],
      ],
      [0x80, 0x08, 0x10, 0x20, 0],
    );
    assert.deepEqual(await list(mac), [
      [
        ["0x100000400", 0x10, "_a"],
        ["0x100000410", 0x20, null],
        ["0x100000430", 0xd0, "_c"],
      ],
      "complete",
      [],
    ]);
    const text = { name: ".text", data: code(0x100), addr: 0x1000n };
    const f = (name: string, value: number, size = 0): ElfSymbol => ({ name, value, size, section: 1 });
    const two = [f("a", 0x1000), f("b", 0x1010, 8), f("c", 0x1040)];
    const sizes = [
      ["0x1000", 0x10, "a"],
      ["0x1010", 8, "b"],
      ["0x1040", 0xc0, "c"],
    ];
    assert.deepEqual(await list(elf(EXEC, [text], two)), [sizes, "complete", []]);
    // no .symtab: the unwind table lists the starts
    const good = cie("");
    const entry = (start: bigint, size: bigint, at: number) => record(at, [...u64(start), ...u64(size)]);
    const table = Buffer.concat([
      good,
      entry(0x1000n, 0x10n, good.length + 4),
      entry(0x1020n, 0x10n, good.length + 28),
      entry(0x1080n, 0x10n, good.length + 52),
    ]);
    const eh = { name: ".eh_frame", data: table, addr: 0x3000n };
    const [items, coverage] = await list(dynamic(elf(EXEC, [text, eh], [f("c", 0x1040)]), 2));
    assert.deepEqual(
      [items, coverage],
      [
        [
          ["0x1000", 0x10, null],
          ["0x1020", 0x10, null],
          ["0x1040", 0x40, "c"],
          ["0x1080", 0x10, null],
        ],
        "complete",
      ],
    );
  });
});

test("[-RX-1/procedure-sizes] where the file does not list every start a size it does not record is null and a note says why; an address after such a start is not said to be in no function", async () => {
  const symbols: [string, number][] = [
    ["_a", 0x400],
    ["_c", 0x430],
  ];
  await withDir(async (run) => {
    const sizes = async (b: Buffer) => {
      const r = await run("inventory.procedures", b);
      return [r.data.items.map((p: Any) => [p.name, p.size]), r.coverage, r.limitations];
    };
    const unknown = [
      ["_a", null],
      ["_c", null],
    ];
    for (const starts of [undefined, [], [0, 0, 0, 0]])
      assert.deepEqual(await sizes(macho(symbols, starts)), [unknown, "complete", [MACHO_STARTS]]);
    // a table that is cut inside a number does not list every start
    const cut = await run("inventory.procedures", macho(symbols, [0x80, 0x08, 0x10, 0x80]));
    assert.deepEqual([cut.coverage, cut.data.items.map((p: Any) => p.size)], ["partial", [null, null, null]]);
    assert.match(cut.limitations.join(), /^LC_FUNCTION_STARTS: /);
    // by name, the bytes; by address, the nearest start in the section, which may not hold it
    const mac = macho(symbols);
    const named = await run("read.symbol", mac, { name: "_a" });
    assert.deepEqual(
      [named.data.symbols[0].offset, named.data.procedure.addr, named.data.procedure.size],
      [0x400, "0x100000400", null],
    );
    const inside = await run("read.symbol", mac, { address: "0x100000420" });
    assert.deepEqual(
      [inside.data.procedure.name, inside.data.procedure.size, inside.data.delta, inside.data.label],
      ["_a", null, 0x20, "_a+0x20"],
    );
    assert.match(inside.text, /0x100000420 is _a\+0x20, if it is that long: its size is not known$/);
    assert.deepEqual(inside.limitations, [
      MACHO_STARTS,
      "the size of _a is not known: 0x100000420 may lie past its end, in a function this file does not list",
    ]);
    const start = await run("read.symbol", mac, { address: "0x100000430" });
    assert.deepEqual(
      [start.data.procedure.name, start.data.delta, start.limitations],
      ["_c", 0, [MACHO_STARTS]],
      "a function holds its own start",
    );
    for (const address of ["0x1000003ff", "0x100000500"]) {
      const out = await run("read.symbol", mac, { address });
      assert.equal(out.data.procedure, null, `${address} is not in the section`);
    }
    // a PE: with .pdata, the function that calls nothing and the entry point; without it, or for another machine, all
    const dll = readFileSync(join(EXTRA, CHAINED_FIXTURE));
    const at = dll.readUInt32LE(0x3c);
    const without = Buffer.from(dll);
    without.fill(0, at + 24 + 112 + 3 * 8, at + 24 + 112 + 4 * 8);
    const arm = Buffer.from(dll);
    arm.writeUInt16LE(0xaa64, at + 4);
    const [x64] = await sizes(dll);
    assert.deepEqual(x64, [
      ["reax_whole", 25],
      ["reax_between", 8],
      ["reax_leaf", null],
      [null, null],
    ]);
    const none = [
      ["reax_whole", null],
      ["reax_between", null],
      ["reax_leaf", null],
      [null, null],
    ];
    assert.deepEqual(await sizes(without), [none, "complete", [PE_STARTS]]);
    assert.deepEqual(await sizes(arm), [
      none,
      "partial",
      [
        ".pdata for machine 0xaa64 is not read yet; only exports, the entry point and the Control Flow Guard, SafeSEH and TLS tables give procedures, and their sizes are not known",
      ],
    ]);
    // an address after reax_leaf is not said to be in it, nor one after the entry point to be in that
    const leaf = await run("read.symbol", dll, { address: "0x180001031" });
    assert.match(leaf.text, /0x180001031 is reax_leaf\+0x1, if it is that long: its size is not known$/);
    const next = await run("read.symbol", dll, { address: "0x180001041" });
    assert.match(next.text, /0x180001041 is sub_180001040\+0x1, if it is that long: its size is not known$/);
    // a function with a size ends there, listed starts or not
    assert.equal((await run("read.symbol", dll, { address: "0x18000102c" })).data.procedure, null);
    // ELF: dynamic symbols alone, and with an unwind table that could not be read whole
    const text = { name: ".text", data: code(0x100), addr: 0x1000n };
    const f = (name: string, value: number, size = 0): ElfSymbol => ({ name, value, size, section: 1 });
    const some = [f("a", 0x1000), f("b", 0x1010, 8), f("c", 0x1040)];
    const known = [
      ["a", null],
      ["b", 8],
      ["c", null],
    ];
    const [items, coverage, notes] = await sizes(dynamic(elf(EXEC, [text], some), 1));
    assert.deepEqual([items, coverage], [known, "complete"]);
    assert.ok(notes.includes(ELF_SIZES(2)), notes.join("\n"));
    const good = cie("");
    const entries = [
      record(good.length + 4, [...u64(0x1010n), ...u64(8n)]),
      record(good.length + 32, [...u64(0x1080n), ...u64(8n)]),
    ];
    const eh = { name: ".eh_frame", data: Buffer.concat([good, ...entries]), addr: 0x3000n };
    const damaged = await sizes(dynamic(elf(EXEC, [text, eh], some), 2));
    assert.deepEqual(damaged.slice(0, 2), [known, "partial"]);
    assert.ok(damaged[2].includes(ELF_SIZES(2)), damaged[2].join("\n"));
  });
});

test("[+rea.tool/list_names] name@@VERSION is for a version the file defines itself; a copy of another file's symbol, and an old version, are name@VERSION", async () => {
  // .gnu.version_r names one version of another file (index 2), .gnu.version_d two of its own (3, 4)
  const words = (...v: [size: 2 | 4, value: number][]) => {
    const b = Buffer.alloc(v.reduce((n, [size]) => n + size, 0));
    let o = 0;
    for (const [size, value] of v) o = size === 2 ? b.writeUInt16LE(value, o) : b.writeUInt32LE(value, o);
    return b;
  };
  const strings = Buffer.from("\0libc.so.6\0GLIBC_2.2.5\0REAX_1\0REAX_0\0\0\0\0", "latin1");
  const name = (s: string) => strings.indexOf(`${s}\0`, 0, "latin1");
  const defines = (index: number, version: string, next: number) =>
    words([2, 1], [2, 0], [2, index], [2, 1], [4, 0], [4, 20], [4, next], [4, name(version)], [4, 0]);
  const needs = words(
    ...([1, 1].map((v) => [2, v]) as [2, number][]),
    ...([name("libc.so.6"), 16, 0, 0].map((v) => [4, v]) as [4, number][]),
    ...([0, 2].map((v) => [2, v]) as [2, number][]),
    ...([name("GLIBC_2.2.5"), 0].map((v) => [4, v]) as [4, number][]),
  );
  const indices = words(...([0, 2, 3, 0x8004, 2, 1].map((v) => [2, v]) as [2, number][]));
  const versions = Buffer.concat([defines(3, "REAX_1", 28), defines(4, "REAX_0", 0)]);
  const sections: ElfSection[] = [
    { name: ".text", data: code(0x100), addr: 0x1000n },
    { name: ".bss", type: 8, addr: 0x2000n, size: 0x100 },
    { name: ".dynstr", type: 3, data: strings },
    { name: ".gnu.version", type: 0x6fffffff, data: indices, link: 7, entsize: 2 },
    { name: ".gnu.version_r", type: 0x6ffffffe, data: needs, link: 3, info: 1 },
    { name: ".gnu.version_d", type: 0x6ffffffd, data: versions, link: 3, info: 2 },
  ];
  const b = dynamic(
    elf(EXEC, sections, [
      { name: "stdout", value: 0x2000, size: 8, type: DATA, section: 2 },
      { name: "own", value: 0x1000, size: 8, section: 1 },
      { name: "own", value: 0x1010, size: 8, section: 1 },
      { name: "puts", value: 0, section: 0 },
      { name: "plain", value: 0x1020, size: 8, section: 1 },
    ]),
    6,
  );
  await withDir(async (run) => {
    const { text } = await run("inventory.symbols", b);
    const printed = text
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split(/ {2}/)[2]);
    assert.deepEqual(printed, ["stdout@GLIBC_2.2.5", "own@@REAX_1", "own@REAX_0", "puts@GLIBC_2.2.5", "plain"]);
  });
});

test("[+RX-1/wasm-names] every name LLVM gives a wasm function is a symbol at the function's address, once, and each finds the function", async () => {
  const b = readFileSync(join(EXTRA, EXPORTS_FIXTURE));
  const nm = KEYS[EXPORTS_FIXTURE].nm as { name: string; addr: string }[];
  await withDir(async (run) => {
    const { data } = await run("inventory.symbols", b, { kind: "function", defined: "defined" });
    const exported = data.items.filter((x: Any) => x.source === "export");
    const row = (x: { name: string; addr: string }) => `${x.addr} ${x.name}`;
    // freeU8 and single are the name section's names too: they are there once, from that section
    const listed = data.items.filter((x: Any) => nm.some((n) => n.name === x.name));
    assert.deepEqual(listed.map(row).sort(), nm.map(row).sort());
    assert.ok(new Set(nm.map((x) => x.addr)).size < nm.length, "two names of one function");
    assert.deepEqual(exported.map((x: Any) => x.name).sort(), ["first", "freeUsize"]);
    // the name section's own names, which llvm-nm leaves out for the exports'
    const others = data.items.filter((x: Any) => !listed.includes(x)).map((x: Any) => x.name);
    assert.deepEqual(others.sort(), ["dlfirst", "hidden"]);
    for (const x of nm) {
      const r = await run("read.symbol", b, { name: x.name });
      assert.deepEqual([r.data.symbols.length, r.data.symbols[0].addr, r.data.procedure.addr], [1, x.addr, x.addr]);
    }
    const procedures = (await run("inventory.procedures", b)).data.items;
    assert.deepEqual(
      procedures.map((p: Any) => p.name),
      ["dlfirst", "freeU8", "single", "hidden"],
      "a procedure keeps the name section's name",
    );
  });
});

const leb = (v: number): number[] => (v < 0x80 ? [v] : [(v & 0x7f) | 0x80, ...leb(v >>> 7)]);
const text8 = (s: string) => [...leb(s.length), ...Buffer.from(s, "latin1")];
/** A wasm module: one imported function ("outside", index 0) and two of its own, with these exports
 * and, if there are any, these names in a name section. */
function wasm(exports: [string, number][], names: [number, string][] = []): Buffer {
  const part = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
  const list = [...leb(names.length), ...names.flatMap(([i, n]) => [...leb(i), ...text8(n)])];
  return Buffer.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...part(1, [1, 0x60, 0, 1, 0x7f]),
    ...part(2, [1, ...text8("env"), ...text8("outside"), 0, 0]),
    ...part(3, [2, 0, 0]),
    ...part(7, [...leb(exports.length), ...exports.flatMap(([n, i]) => [...text8(n), 0, ...leb(i)])]),
    ...part(10, [2, 4, 0, 0x41, 1, 0x0b, 4, 0, 0x41, 2, 0x0b]),
    ...(names.length ? part(0, [...text8("name"), 1, ...leb(list.length), ...list]) : []),
  ]);
}

test("[-RX-1/wasm-names] a name is listed once for a function, an imported function that is exported again keeps both names, and an export of no function is counted", async () => {
  await withDir(async (run) => {
    const symbols = async (b: Buffer) => {
      const r = await run("inventory.symbols", b);
      return [r.data.items.map((x: Any) => [x.name, x.addr && b[Number(x.addr) + 3], x.source]), r.coverage];
    };
    const exports: [string, number][] = [
      ["second", 1],
      ["again", 0],
      ["first", 1],
      ["outside", 0],
    ];
    const bare = wasm(exports);
    // the byte at a function's address + 3 says which it is: its body returns 1 or 2
    assert.deepEqual(await symbols(bare), [
      [
        ["outside", null, "import"],
        ["second", 1, "export"],
        ["first", 1, "export"],
        ["again", null, "export"],
      ],
      "complete",
    ]);
    const again = (await run("read.symbol", bare, { name: "again" })).data.symbols[0];
    assert.deepEqual([again.defined, again.library], [false, "env"]);
    const names = async (b: Buffer) => (await run("inventory.procedures", b)).data.items.map((p: Any) => p.name);
    assert.deepEqual(await names(bare), ["second", null], "the first export in file order");
    const both = wasm(exports, [
      [1, "first"],
      [2, "inner"],
    ]);
    assert.deepEqual(await symbols(both), [
      [
        ["outside", null, "import"],
        ["first", 1, "wasm-name"],
        ["second", 1, "export"],
        ["inner", 2, "wasm-name"],
        ["again", null, "export"],
      ],
      "complete",
    ]);
    assert.deepEqual(await names(both), ["first", "inner"]);
    const lost = await run("inventory.symbols", wasm([...exports, ["nowhere", 3]]));
    assert.equal(lost.coverage, "partial");
    assert.deepEqual(
      lost.limitations.filter((l) => /exports/.test(l)),
      ["1 exports name functions that the file does not have"],
    );
  });
});
