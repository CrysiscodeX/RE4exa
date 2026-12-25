// What a Mach-O file imports is also what only the loader's own tables name: the bind opcodes of
// LC_DYLD_INFO and the import table of LC_DYLD_CHAINED_FIXUPS (apps/reax/bench/oracle/imports.json has
// LLVM's answer for the committed files). What of them cannot be read leaves the list incomplete. What
// LC_DYLD_INFO binds weakly is not an import: that comes after binding, when two loaded files define a name.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { NativeBudget } from "@re4exa/core/probes/builtin/elf";
import { parseMachO, parseThin } from "@re4exa/core/probes/builtin/macho";
import { BIND_FIXTURE, EXTRA, FIXUPS_FIXTURE } from "../scripts/extra-fixtures.ts";
import { runOperation } from "../src/ops/registry.ts";
import { change, compared, printed, type Texts } from "./mac-tiny.ts";
import { SLOW } from "./slow.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
const KEY = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "imports.json"), "utf8")) as {
  files: Record<string, Record<string, string[]>>;
  /** Names bound weakly, with LLVM's other lists that have the name or its place. */
  weak: Record<string, Record<string, Record<string, string[]>>>;
};

interface Native {
  coverage: string;
  limitations: string[];
  slices: { linksComplete: boolean; exports: { complete: boolean }; imports: List }[];
}
interface List {
  count: number;
  names: string[];
  complete: boolean;
}
async function native(path: string, workspace: string): Promise<Native> {
  const home = join(tmpdir(), "reax-binds-home"); // never made: the operation keeps nothing
  const r = await runOperation("inventory.native", { path }, { workspace, home });
  return { coverage: r.coverage, limitations: r.limitations, slices: (r.data as Native).slices };
}
/** Calls `body` with a function that asks for the native records of given bytes. */
async function withFiles(body: (ask: (b: Buffer) => Promise<Native>) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-binds-"));
  try {
    await body((b) => {
      writeFileSync(join(ws, "target.bin"), b);
      return native("target.bin", ws);
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

const u32s = (...v: number[]) => {
  const b = Buffer.alloc(v.length * 4);
  for (const [i, x] of v.entries()) b.writeUInt32LE(x >>> 0, i * 4);
  return b;
};

interface Parts {
  bind?: Buffer;
  weak?: Buffer;
  lazy?: Buffer;
  fixups?: Buffer;
  /** Names in the exports trie. */
  exports?: string[];
  /** Name and n_type of each entry of LC_SYMTAB. */
  symbols?: [string, number][];
}
const LC_SYMTAB = 2;
const LC_DYLD_INFO_ONLY = 0x80000022;
const LC_DYLD_CHAINED_FIXUPS = 0x80000034;

/** An exports trie with one node for each name. */
function trieOf(names: string[]): Buffer {
  const root = 2 + names.reduce((n, x) => n + x.length + 3, 0);
  const edge = (x: string, i: number) => [
    ...Buffer.from(`${x}\0`),
    ((root + i * 4) & 0x7f) | 0x80,
    (root + i * 4) >> 7,
  ];
  return Buffer.from([0, names.length, ...names.flatMap(edge), ...names.flatMap(() => [2, 0, 0, 0])]);
}

/** A thin arm64 Mach-O file with these tables behind one segment, whose section the binds are in. `change` can
 * alter the load commands: the words of each, by its number. */
function machO(parts: Parts, change: (commands: Map<number, number[]>) => void = () => {}): Buffer {
  const { bind, weak, lazy, fixups, exports = [], symbols } = parts;
  const [data, trie] = [Buffer.alloc(4096), exports.length ? trieOf(exports) : Buffer.alloc(0)];
  let strings = "\0";
  const entries = (symbols ?? []).map(([name, type]) => {
    strings += `${name}\0`;
    return Buffer.concat([u32s(strings.length - name.length - 1), Buffer.from([type, 0, 0, 0]), Buffer.alloc(8)]);
  });
  const build = (at: number, commands: Map<number, number[]>): Buffer[] => {
    const tables: Buffer[] = [];
    const place = (b: Buffer = Buffer.alloc(0)) => {
      tables.push(b);
      at += b.length;
      return b.length ? [at - b.length, b.length] : [0, 0];
    };
    const text = (s: string) => [...Array(4)].map((_, i) => Buffer.from(s.padEnd(16, "\0")).readUInt32LE(i * 4));
    const [data0 = 0] = place(data);
    const segment = [...text("__DATA"), 0, 0, 0x4000, 0, 0, 0, data0 + data.length, 0, 3, 3, 1, 0];
    commands.set(0x19, [
      0x19,
      152,
      ...segment,
      ...text("__data"),
      ...text("__DATA"),
      data0,
      0,
      data.length,
      0,
      data0,
      ...Array(7).fill(0),
    ]);
    if (bind || weak || lazy)
      commands.set(LC_DYLD_INFO_ONLY, [
        LC_DYLD_INFO_ONLY,
        48,
        0,
        0,
        ...[bind, weak, lazy, trie].flatMap((b) => place(b)),
      ]);
    if (fixups) commands.set(LC_DYLD_CHAINED_FIXUPS, [LC_DYLD_CHAINED_FIXUPS, 16, ...place(fixups)]);
    if (symbols) {
      const [symoff = 0] = place(Buffer.concat([...entries, Buffer.from(strings)]));
      commands.set(LC_SYMTAB, [LC_SYMTAB, 24, symoff, entries.length, symoff + entries.length * 16, strings.length]);
    }
    return tables;
  };
  const probe = new Map<number, number[]>();
  build(0, probe);
  change(probe);
  const size = [...probe.values()].flat().length * 4;
  const commands = new Map<number, number[]>();
  const tables = build(32 + size, commands);
  change(commands);
  const words = [...commands.values()].map((c) => u32s(...c));
  return Buffer.concat([u32s(0xfeedfacf, 0x100000c, 0, 2, words.length, size, 0, 0), ...words, ...tables]);
}

// opcodes: mach-o/loader.h
const name = (s: string) => [0x40, ...Buffer.from(`${s}\0`)];
const library = (n: number) => [0x10 | n];
const PLACE = [0x51, 0x70, 0]; // a pointer, at the start of the first segment
const BIND = 0x90;
const DONE = 0;
const stream = (...ops: (number | number[])[]) => Buffer.from(ops.flat());

/** The chained fixups' header and import table; `imports`: library, name. */
function fixupsOf(format: number, imports: [number, string][], header: Record<number, number> = {}): Buffer {
  const step = { 1: 4, 2: 8, 3: 16 }[format] ?? 4;
  const starts = u32s(1, 0); // one segment, without fixups
  const table = Buffer.alloc(imports.length * step);
  let pool = "\0";
  for (const [i, [ordinal, text]] of imports.entries()) {
    if (format === 3) table.writeBigUInt64LE((BigInt(pool.length) << 32n) | BigInt(ordinal & 0xffff), i * step);
    else table.writeUInt32LE(((pool.length << 9) | (ordinal & 0xff)) >>> 0, i * step);
    pool += `${text}\0`;
  }
  const at = 28 + starts.length;
  const words = [0, 28, at, at + table.length, imports.length, format, 0];
  for (const [i, v] of Object.entries(header)) words[Number(i)] = v;
  return Buffer.concat([u32s(...words), starts, table, Buffer.from(pool)]);
}

const [UNDEFINED, EXTERNAL, LOCAL, ABSOLUTE] = [0x01, 0x0f, 0x0e, 0x03];

test("[+RX-1/native-records] a Mach-O file's imports are LLVM's: its undefined symbols, and what only its bind tables name", async () => {
  for (const [f, archs] of Object.entries(KEY.files)) {
    const extra = f.startsWith("extra/");
    const r = await native(extra ? f.slice(6) : f, extra ? EXTRA : BIN);
    assert.deepEqual(
      r.slices.map((s) => s.imports),
      Object.values(archs).map((names) => ({ count: names.length, names, complete: true })),
      f,
    );
  }
  const of = (f: string) => Object.values(KEY.files[`extra/${f}`]!).flat();
  // the key itself: names that only the bind tables of these stripped files have
  const rust = of("rust-deps-aarch64-apple-darwin");
  assert.ok(rust.length === 72 && rust.includes("__tlv_bootstrap"));
  const called = ["_execve", "_ftruncate", "_getentropy", "_printf", "_reax_host", "_unlink"];
  assert.deepEqual(of(FIXUPS_FIXTURE), called);
  assert.deepEqual(of(BIND_FIXTURE), [...called, "dyld_stub_binder"]);
  // bound weakly at places that are rebased to the file's own copy; _reax_hidden is in no other list of names
  const own = ["--exports-trie", "--rebase"];
  const weak = { __ZN3BoxIiE4madeE: own, _reax_hidden: ["--rebase"], _reax_spare: own };
  assert.deepEqual(KEY.weak[`extra/${BIND_FIXTURE}`], { x86_64: weak });
  for (const f of [BIND_FIXTURE, FIXUPS_FIXTURE]) {
    const r = await native(f, EXTRA);
    assert.deepEqual([r.coverage, r.limitations], ["complete", []], f);
    // bound weakly, and defined by the file: a weak function and a variable of a C++ template
    const bytes = readFileSync(join(EXTRA, f), "latin1");
    for (const name of f === BIND_FIXTURE ? Object.keys(weak) : ["_reax_spare", "__ZN3BoxIiE4madeE"])
      assert.ok(bytes.includes(`${name}\0`) && !r.slices[0]!.imports.names.includes(name), `${f}: ${name}`);
  }
});

test("[+RX-1/native-records] each form of bind opcode, and each format of the chained fixups' import table, gives its names", async () => {
  await withFiles(async (ask) => {
    const imports = async (what: string, b: Buffer, names: string[]) => {
      const r = await ask(b);
      assert.deepEqual(r.slices[0]!.imports, { count: names.length, names, complete: true }, what);
      assert.deepEqual([r.coverage, r.limitations], ["complete", []], what);
    };
    const bind = stream(
      ...[library(1), name("_a"), PLACE, BIND, name("_b"), 0xa0, 0x80, 0x01, name("_c"), 0xb2, name("_d"), 0xc0, 2, 8],
      ...[0x20, 0x81, 0x01, name("_far"), 0x60, 0x7f, 0x80, 8, BIND, BIND], // library 129, an addend of -1
      ...[library(2), name("_never"), name("_e"), BIND, name("_none"), 0xc0, 0, 0, DONE, name("_after"), BIND],
    );
    await imports("every opcode", machO({ bind }), ["_a", "_b", "_c", "_d", "_e", "_far"]);
    // the pointers of arm64e's first form are found by the threads; the names are bound as before
    const threaded = stream(0xd0, 2, library(1), name("_x"), 0x51, BIND, name("_y"), BIND, 0x70, 0, 0xd1, DONE);
    await imports("threaded", machO({ bind: threaded }), ["_x", "_y"]);
    const lazy = stream(
      PLACE,
      library(1),
      name("_x"),
      BIND,
      DONE,
      PLACE,
      library(2),
      name("_y"),
      BIND,
      DONE,
      DONE,
      DONE,
    );
    await imports("a lazy table, with an end after each bind", machO({ lazy }), ["_x", "_y"]);
    await imports("no end mark", machO({ bind: stream(library(1), name("_x"), PLACE, BIND) }), ["_x"]);

    const wanted: [number, string][] = [
      ...([
        [1, "_one"],
        [240, "_far"],
        [0, "_self"],
        [-1, "_main"],
        [-2, "_flat"],
        [-3, "_weak"],
        [2, "_one"],
      ] as const),
    ].map(([n, s]) => [n, s]);
    for (const format of [1, 2, 3])
      await imports(`import format ${format}`, machO({ fixups: fixupsOf(format, wanted) }), [
        "_far",
        "_flat",
        "_main",
        "_one",
        "_weak",
      ]);
    await imports(
      "libraries past 255",
      machO({
        fixups: fixupsOf(3, [
          [300, "_x"],
          [0xfff0, "_y"],
        ]),
      }),
      ["_x", "_y"],
    );
    // the symbol table's names and the bound ones: each once
    const both = machO({
      bind: stream(library(1), name("_x"), PLACE, BIND, name("_y"), BIND),
      symbols: [
        ["_x", UNDEFINED],
        ["_z", UNDEFINED],
      ],
    });
    await imports("with a symbol table", both, ["_x", "_y", "_z"]);
    await imports("no bind tables", machO({ fixups: Buffer.alloc(0) }), []);
    await imports("no imports", machO({ fixups: fixupsOf(1, []) }), []);
  });
});

test("[+RX-1/native-records] a name the file defines is an import only when it is bound from a library, and one that is only in the weak bind table never", async () => {
  await withFiles(async (ask) => {
    const names = ["_exported", "_external", "_local", "_absolute", "_missing"];
    const own: Parts = {
      exports: ["_exported"],
      symbols: [
        ["_external", EXTERNAL],
        ["_local", LOCAL],
        ["_absolute", ABSOLUTE],
      ],
    };
    const each = (...before: (number | number[])[]) =>
      stream(...before, PLACE, ...names.flatMap((n) => [name(n), [BIND]]));
    const from = async (what: string, parts: Parts, want: string[]) => {
      const r = await ask(machO({ ...own, ...parts }));
      assert.deepEqual(r.slices[0]!.imports, { count: want.length, names: want, complete: true }, what);
      assert.deepEqual([r.coverage, r.limitations], ["complete", []], what);
    };
    await from("weak table", { weak: each() }, []);
    // from any file (-3, -2) and from the main program (-1): only what this file has not
    for (const special of [0x3d, 0x3e, 0x3f]) await from(`special ${special}`, { bind: each(special) }, ["_missing"]);
    await from("the file itself", { bind: each(0x30) }, []);
    await from("library 0", { bind: each(library(0)) }, []);
    const all = [...names].sort();
    await from("a library", { bind: each(library(1)) }, all);
    await from("a library, and weakly", { bind: each(library(1)), weak: each() }, all);
    await from("weakly, then from a library", { bind: stream(0x3d, PLACE, name("_local"), BIND, library(1), BIND) }, [
      "_local",
    ]);
    for (const format of [1, 2, 3])
      for (const [ordinal, want] of [
        [-3, ["_missing"]],
        [-2, ["_missing"]],
        [-1, ["_missing"]],
        [0, []],
        [1, all],
      ] as const) {
        const fixups = fixupsOf(
          format,
          names.map((n) => [ordinal, n]),
        );
        await from(`format ${format}, library ${ordinal}`, { bind: stream(DONE), fixups }, [...want]);
      }
  });
});

test("[+RX-1/native-records] without an exports trie the symbols a file defines are counted, and a name bound from any file is still an import when the file does not define it", async () => {
  await withFiles(async (ask) => {
    const symbols: Parts["symbols"] = [
      ["_external", EXTERNAL],
      ["_local", LOCAL],
      ["_absolute", ABSOLUTE],
    ];
    // LC_DYLD_INFO would name a trie, if an empty one: only the chained fixups come without
    const names: [number, string][] = ["_external", "_missing"].map((n) => [-2, n]);
    const r = await ask(machO({ symbols, fixups: fixupsOf(1, names) }));
    const { imports, exports } = r.slices[0]!;
    assert.deepEqual(imports, { count: 1, names: ["_missing"], complete: true });
    assert.deepEqual(exports, { count: 2, names: [], complete: false });
    const said = "slice aarch64: 2 external symbols are defined, but without an exports trie are not listed";
    assert.deepEqual([r.coverage, r.limitations], ["partial", [said]]);
  });
});

test("[-RX-1/native-records] bind tables that are cut, damaged or of an unknown form leave the imports incomplete, and say why", async () => {
  await withFiles(async (ask) => {
    const x = [library(1), name("_x"), PLACE, BIND];
    const good = stream(...x);
    const anywhere = stream(0x3e, name("_x"), PLACE, BIND);
    const [INFO, FIXUPS] = [LC_DYLD_INFO_ONLY, LC_DYLD_CHAINED_FIXUPS];
    const set = (cmd: number, word: number, value: number) => (c: Map<number, number[]>) => {
      if (c.has(cmd)) c.get(cmd)![word] = value;
    };
    const twice = (cmd: number) => (c: Map<number, number[]>) => {
      c.set(1, c.get(cmd)!); // the same command again, before the others
    };
    const imports = fixupsOf(1, [
      [1, "_x"],
      [1, "_y"],
    ]);
    const long = `_${"n".repeat(4096)}`;
    const damaged = (at: number, of: number, why: string) =>
      new RegExp(`the bind table could not be read past byte ${at} of ${of}: ${why}$`, "m");
    for (const [what, file, says, names] of [
      [
        "an unknown opcode",
        machO({ bind: stream(...x, 0xe0, name("_y"), BIND) }),
        damaged(9, 15, "unknown opcode 0xe0"),
        ["_x"],
      ],
      [
        "an unknown form of threads",
        machO({ bind: stream(...x, 0xd2) }),
        damaged(9, 10, "unknown opcode 0xd2"),
        ["_x"],
      ],
      [
        "a name that is cut",
        machO({ bind: stream(...x, name("_y")).subarray(0, -1) }),
        damaged(9, 12, "a name has no end"),
        ["_x"],
      ],
      [
        "a number that is cut",
        machO({ bind: stream(...x, 0x20, 0x80) }),
        damaged(9, 11, "a number has no end within 10 bytes"),
        ["_x"],
      ],
      [
        "a number without an end",
        machO({ bind: stream(...x, 0x80, Array(11).fill(0x80), 0) }),
        damaged(9, 22, "a number has no end within 10 bytes"),
        ["_x"],
      ],
      [
        "a bind without a name",
        machO({ bind: stream(library(1), PLACE, BIND) }),
        damaged(4, 5, "a bind has no name"),
        [],
      ],
      [
        "a bind without a library",
        machO({ bind: stream(name("_x"), PLACE, BIND) }),
        damaged(7, 8, "a bind has no library"),
        [],
      ],
      [
        "a table past the end",
        machO({ bind: good }, set(INFO, 5, 9_999)),
        /the bind table runs past the end of the file and was not read$/m,
        [],
      ],
      [
        "a lazy table past the end",
        machO({ bind: good, lazy: good }, set(INFO, 9, 0xffffffff)),
        /the lazy bind table runs past the end/,
        ["_x"],
      ],
      [
        "a command that is cut",
        machO({ bind: good }, set(INFO, 1, 40)),
        /LC_DYLD_INFO is shorter than its 48 bytes and was not read$/m,
        [],
      ],
      [
        "two commands",
        machO({ bind: good }, twice(INFO)),
        /2 LC_DYLD_INFO commands, of which only the last was read$/m,
        ["_x"],
      ],
      [
        "a long name",
        machO({ bind: stream(library(1), name(long), PLACE, BIND) }),
        /^slice aarch64: the names of 1 binds are cut: no end within 4096 bytes or in their table$/m,
        [long.slice(0, 4096)],
      ],
      [
        "fixups past the end",
        machO({ fixups: imports }, set(FIXUPS, 3, 9_999)),
        /the chained fixups run past the end of the file and were not read$/m,
        [],
      ],
      [
        "a header that is cut",
        machO({ fixups: imports }, set(FIXUPS, 3, 27)),
        /the chained fixups were not read: their header is cut$/m,
        [],
      ],
      [
        "an unknown version",
        machO({ fixups: fixupsOf(1, [[1, "_x"]], { 0: 1 }) }),
        /were not read: their version, 1, is not known$/m,
        [],
      ],
      [
        "compressed names",
        machO({ fixups: fixupsOf(1, [[1, "_x"]], { 6: 1 }) }),
        /were not read: their names are compressed$/m,
        [],
      ],
      [
        "an unknown form of names",
        machO({ fixups: fixupsOf(1, [[1, "_x"]], { 6: 2 }) }),
        /were not read: the format of their names, 2, is not known$/m,
        [],
      ],
      [
        "an unknown import format",
        machO({ fixups: fixupsOf(4, [[1, "_x"]]) }),
        /were not read: the format of their imports, 4, is not known$/m,
        [],
      ],
      [
        "too many imports",
        machO({ fixups: fixupsOf(1, [[1, "_x"]], { 4: 0xffffffff }) }),
        /were not read: their import table or its names lie past their end$/m,
        [],
      ],
      [
        "names past the end",
        machO({ fixups: fixupsOf(1, [[1, "_x"]], { 3: 9_999 }) }),
        /were not read: their import table or its names lie past their end$/m,
        [],
      ],
      [
        "imports whose name lies outside",
        machO({
          fixups: fixupsOf(1, [
            [1, "_x"],
            [1, "_y"],
            [1, "_z"],
          ]).subarray(0, -6),
        }),
        /the chained fixups have 2 imports with a name that lies outside them$/m,
        ["_x"],
      ],
      [
        "a last name that is cut",
        machO({ fixups: imports.subarray(0, -1) }),
        /^slice aarch64: the names of 1 binds are cut/m,
        ["_x", "_y"],
      ],
      [
        "a symbol table past the end",
        machO({ bind: anywhere, symbols: [["_a", LOCAL]] }, set(LC_SYMTAB, 3, 9_999)),
        /the symbol table runs past the end of the file: imports could not be read$/m,
        ["_x"],
      ],
    ] as [string, Buffer, RegExp, string[]][]) {
      const r = await ask(file);
      const s = r.slices[0]!;
      assert.equal(r.coverage, "partial", what);
      assert.match(r.limitations.join("\n"), says, what);
      assert.deepEqual(s.imports, { count: names.length, names, complete: false }, what);
      assert.deepEqual([s.linksComplete, s.exports.complete], [true, true], what);
    }
    // whether the file defines a name is not known when its own list of names is cut
    const cut = machO({ bind: anywhere, exports: ["_x"] }, set(INFO, 11, 4));
    const r = await ask(cut);
    assert.match(
      r.limitations.join("\n"),
      /1 names are bound from any file that has them; whether this file does could not be read$/m,
    );
    assert.deepEqual(r.slices[0]!.imports, { count: 0, names: [], complete: false });
    // damaged, but not where imports are read from
    for (const [what, file] of [
      ["a weak table past the end", machO({ bind: good, weak: good }, set(INFO, 6, 0xffffffff))],
      [
        "a local symbol whose name lies outside the string table",
        machO({ bind: anywhere, symbols: ["_a", "_b"].map((s) => [s, LOCAL]) }, set(LC_SYMTAB, 5, 2)),
      ],
    ] as const) {
      const whole = await ask(file);
      assert.deepEqual([whole.coverage, whole.limitations], ["complete", []], what);
      assert.deepEqual(whole.slices[0]!.imports, { count: 1, names: ["_x"], complete: true }, what);
    }
  });
});

test("[-RX-1/native-records] every import entry, and every symbol a bound name is compared with, is charged to the budget, and reading stops at the first one past it", () => {
  const read = (b: Buffer, entries = 1 << 20) => {
    const budget = new NativeBudget(b.length);
    budget.entries = entries;
    const { names, complete } = parseThin(b, budget).imports;
    return { used: entries - budget.entries, names, complete };
  };
  const names = Array.from({ length: 100 }, (_, i) => `_${100 + i}`);
  for (const [format, step] of [
    [1, 4],
    [2, 8],
    [3, 16],
  ] as const) {
    const file = (of: string[]) => {
      const imports = of.map((x): [number, string] => [1, x]);
      return machO({ fixups: fixupsOf(format, imports) });
    };
    const commands = read(file([])).used;
    assert.deepEqual(read(file(names)), { used: commands + 100 * step, names, complete: true }, `format ${format}`);
    const ten = { used: commands + 11 * step, names: names.slice(0, 10), complete: false };
    assert.deepEqual(read(file(names), commands + 10 * step), ten, `format ${format}, a budget for ten`);
  }
  const symbols = names.map((x): [string, number] => [x, LOCAL]);
  const file = (library: number) => machO({ bind: stream(library, name("_x"), PLACE, BIND), symbols });
  // looked at once for the undefined ones, and again when a name is bound from any file
  const once = read(file(0x11)).used;
  assert.deepEqual(read(file(0x3e)), { used: once + 100 * 16, names: ["_x"], complete: true });
  assert.deepEqual(read(file(0x3e), once + 10 * 16), { used: once + 11 * 16, names: [], complete: false });
});

test("[-RX-1/native-records] the comparison with a Mac's tools reports a name that only chained fixups bind weakly and reax does not list, and none that only the weak bind table of LC_DYLD_INFO has", async () => {
  const wrong = async (t: Texts) => printed(await compared(t)).filter((l) => / imports: /.test(l));
  const other = change("binds", "_spare", "_other");
  assert.match((await wrong(other)).join("\n"), /FALSE COMPLETE: _other: reax does not list it/);
  const opcodes = change("load", "cmd LC_DYLD_CHAINED_FIXUPS", "cmd LC_DYLD_INFO_ONLY\n weak_bind_size 8", other);
  assert.deepEqual(await wrong(opcodes), []);
});

test("[-RX-1/native-records] 16 MB of opcodes, one long name bound again and again, 64 slices with one stream and 4 million imports of one name each take under 2 seconds of processor time, 10 on an Intel Mac", async () => {
  const MB = 1 << 20;
  await withFiles(async (ask) => {
    // not the clock: on a busy machine that measures the other programs too
    const quick = async <T>(what: string, b: Buffer, read: (b: Buffer) => T | Promise<T>): Promise<T> => {
      const heap = process.memoryUsage().heapUsed;
      const start = process.cpuUsage();
      const r = await read(b);
      const used = process.cpuUsage(start);
      const ms = (used.user + used.system) / 1000;
      assert.ok(ms < 2000 * SLOW, `${what} took ${Math.round(ms)} ms`);
      assert.ok(process.memoryUsage().heapUsed - heap < 512 * MB, what);
      return r;
    };
    const x = [library(1), name("_x"), PLACE];
    const complete = { count: 1, names: ["_x"], complete: true };
    const binds = await quick(
      "binds",
      machO({ bind: Buffer.concat([stream(...x), Buffer.alloc(16 * MB, BIND)]) }),
      ask,
    );
    assert.deepEqual([binds.coverage, binds.slices[0]!.imports], ["complete", complete]);
    const ends = await quick("ends", machO({ lazy: Buffer.concat([stream(...x, BIND), Buffer.alloc(16 * MB)]) }), ask);
    assert.deepEqual([ends.coverage, ends.slices[0]!.imports], ["complete", complete]);

    const long = `_${"n".repeat(4094)}`;
    const again = Buffer.alloc(4000 * 4098, stream(name(long), BIND));
    const names = await quick("names", machO({ bind: Buffer.concat([stream(library(1), PLACE), again]) }), ask);
    assert.deepEqual(names.slices[0]!.imports, { count: 1, names: [long], complete: true });
    const short = Buffer.alloc(4 * MB * 4, stream(name("a"), BIND)); // 4 million times the name "a"
    const shorts = await quick("short names", machO({ bind: Buffer.concat([stream(library(1), PLACE), short]) }), ask);
    assert.deepEqual(shorts.slices[0]!.imports, { count: 1, names: ["a"], complete: true });
    const different = Buffer.from(Array.from({ length: MB }, (_, i) => `@${i.toString(36)}\0\x90`).join(""), "latin1");
    const many = await quick("many names", machO({ bind: Buffer.concat([stream(library(1), PLACE), different]) }), ask);
    const { count, complete: whole } = many.slices[0]!.imports;
    assert.deepEqual([many.coverage, count, whole], ["partial", 100_000, false]);
    assert.match(many.limitations.join("\n"), /past 100000 names, what the loader binds was not read$/m);

    const one = fixupsOf(1, [[1, "_x"]]);
    const table = Buffer.concat([
      one.subarray(0, 36),
      Buffer.alloc(4_000_000 * 4, one.subarray(36, 40)),
      one.subarray(40),
    ]);
    table.writeUInt32LE(36 + 16_000_000, 12);
    table.writeUInt32LE(4_000_000, 16);
    const imports = await quick("imports", machO({ fixups: table }), ask);
    assert.deepEqual([imports.coverage, imports.slices[0]!.imports], ["complete", complete]);

    const thin = machO({ bind: Buffer.concat([stream(...x), Buffer.alloc(16 * MB, BIND)]) });
    const head = Buffer.alloc(8 + 64 * 20);
    for (const [i, v] of [0xcafebabe, 64].entries()) head.writeUInt32BE(v, i * 4);
    for (let i = 0; i < 64; i++)
      for (const [k, v] of [0x100000c, 0, head.length, thin.length, 0].entries())
        head.writeUInt32BE(v, 8 + i * 20 + k * 4);
    // the operation takes a file with this many slices for a Java class
    const { slices } = await quick("64 slices", Buffer.concat([head, thin]), parseMachO);
    assert.equal(slices.length, 64);
    assert.deepEqual(slices[0]!.imports, complete);
    const stopped = slices.filter((s) => /export and import names stop here/.test(s.notes?.join("\n") ?? ""));
    assert.ok(stopped.length > 60 && stopped.every((s) => !s.imports.complete), `${stopped.length}`);
  });
});
