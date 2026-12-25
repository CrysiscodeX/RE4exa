// The imports of a WebAssembly module. A module numbers the functions it imports before its own, so an import that is
// misread gives every name to a wrong function. Each form an import's type has is read as V8 reads it, and where the
// import section cannot be read to its end no function is given a name. The modules are built byte by byte here.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "../src/ops/registry.ts";
import { closePm } from "../src/pm/db.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; text: string; coverage: string; limitations: string[] };
/** V8's own reader, which shares no code with reax's; the type libraries in use here do not declare it. */
const { Module, validate } = (globalThis as Any).WebAssembly;

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: (op: string, b: Buffer, args?: Any) => Promise<Result>) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-imports-"));
  try {
    await body(async (op, b, args = {}) => {
      writeFileSync(join(ws, "m.wasm"), b);
      return (await runOperation(op, { path: "m.wasm", ...args }, { workspace: ws, home: join(ws, "home") })) as Result;
    });
  } finally {
    closePm(join(ws, "home")); // session.index leaves pm.db open, and Windows can't remove an open file
    rmSync(ws, { recursive: true, force: true });
  }
}

const leb = (v: number): number[] => (v < 0x80 ? [v] : [(v & 0x7f) | 0x80, ...leb(v >>> 7)]);
const name = (s: string) => [...leb(Buffer.byteLength(s)), ...Buffer.from(s)];
const list = (items: number[][]) => [...leb(items.length), ...items.flat()];
/** A section, or a subsection of the name section. */
const part = (id: number, body: number[]) => [id, ...leb(body.length), ...body];
/** An import from "env": its name, and its kind and type in hexadecimal. */
const from = (field: string, type: string) => [...name("env"), ...name(field), ...Buffer.from(type, "hex")];
/** The same for each type, named i0, i1 and so on. */
const importing = (types: string[]) => list(types.map((t, i) => from(`i${i}`, t)));
type Export = [name: string, index: number, kind?: number];

/** A module with this import section and two functions of its own, whose bodies return 1 and 2, with these exports (of
 * functions, or of the kind given) and, if there are any, these names in a name section. */
function wasm(imports: number[], exports: Export[] = [], names: [number, string][] = []): Buffer {
  const functions = list(names.map(([i, n]) => [...leb(i), ...name(n)]));
  return Buffer.from([
    ...[0, 0x61, 0x73, 0x6d, 1, 0, 0, 0],
    ...part(1, [2, 0x60, 0, 1, 0x7f, 0x60, 0, 0]),
    ...part(2, imports),
    ...part(3, [2, 0, 0]),
    ...part(7, list(exports.map(([n, i, kind = 0]) => [...name(n), kind, ...leb(i)]))),
    ...part(10, [2, 4, 0, 0x41, 1, 0x0b, 4, 0, 0x41, 2, 0x0b]),
    ...(names.length ? part(0, [...name("name"), 1, ...leb(functions.length), ...functions]) : []),
  ]);
}

test("[+RX-1/wasm-names] every form an import's type has in the core specification 3.0 is read as V8 reads it, and each name stays with its function", async () => {
  const heap = Array.from({ length: 12 }, (_, i) => (0x69 + i).toString(16)); // exn to noexn
  const types = [
    ...["7f", "7e", "7d", "7c", "7b", ...heap].map((t) => `03${t}00`),
    ...["01", "8180808000", ...heap].flatMap((h) => [`0363${h}01`, `0364${h}00`]), // 8180808000 is index 1 too
    ...heap.map((t) => `01${t}0001`),
    ...["010102", "0401", "0501ffffffffffffffffff01"].map((limits) => `016300${limits}`), // up to 2^64 - 1
    ...["0001", "010102", "030102", "0401", "05018001", "0701808001"].map((limits) => `02${limits}`),
    ...["040001", "0000", "008080808000"],
  ];
  // an import's name can start with U+FEFF, and be longer than 65,536 bytes: V8 takes 100,000
  const special = [from("\ufeff", "0000"), from("\ufeffx", "037f00"), from("x".repeat(70_000), "0000")];
  const body = [...leb(types.length + 3), ...importing(types).slice(1), ...special.flat()];
  const exports: Export[] = [
    ["first", 4],
    ["mine", 5],
    ["again", 0],
  ];
  const b = wasm(body, exports, [[5, "second"]]);
  assert.ok(types.length < 128 && validate(b));
  const kinds: Any = { function: "function", global: "object" };
  const v8 = Module.imports(new Module(b)).map((x: Any) => [x.module, x.name.slice(0, 4096), kinds[x.kind] ?? "other"]);
  await withDir(async (run) => {
    const { data, limitations } = await run("inventory.symbols", b);
    const read = data.items.filter((x: Any) => x.source === "import");
    assert.deepEqual(
      read.map((x: Any) => [x.library, x.name, x.kind]),
      v8,
    );
    assert.deepEqual([limitations.length, /^1 names are cut/.test(limitations[0]!)], [2, true]);
    // the byte at a function's address + 3 says which it is: its body returns 1 or 2
    const placed = data.items.filter((x: Any) => x.addr).map((x: Any) => [x.name, b[Number(x.addr) + 3]]);
    assert.deepEqual(placed, [
      ["first", 1],
      ["second", 2],
      ["mine", 2],
    ]);
    const procedures = (await run("inventory.procedures", b)).data.items;
    assert.deepEqual(
      procedures.map((p: Any) => p.name),
      ["first", "second"],
    );
    const native = await run("inventory.native", b);
    const { imports } = native.data.slices[0];
    assert.deepEqual([native.coverage, imports.count, imports.complete], ["complete", v8.length, true]);
  });
  // V8 wants a maximum on a shared memory and takes no shared table, and here no type 5 or 1000000
  const others = ["020201", "020601", "0170020a", "0170070102", "01630505000a", "0363c0843d00", "0364ffffffff0f00"];
  await withDir(async (run) => {
    const { data, coverage } = await run("inventory.symbols", wasm(importing([...others, "0000"])));
    const read = data.items.map((x: Any) => [x.name, x.kind]);
    const want = ["other", "other", "other", "other", "other", "object", "object", "function"];
    assert.deepEqual([read, coverage], [want.map((kind, i) => [`i${i}`, kind]), "complete"]);
  });
});

test("[+RX-1/wasm-names] a memory, table, global or tag that is passed on under its import's name is listed once, and under another name beside it", async () => {
  const exports: Export[] = [
    ["i0", 0, 2],
    ["i1", 0, 1],
    ["i2", 0, 3],
    ["i3", 0, 4],
    ["other", 0, 2],
  ];
  const b = wasm(importing(["020001", "01700001", "037f00", "040001"]), exports);
  assert.ok(validate(b));
  await withDir(async (run) => {
    const { data, coverage } = await run("inventory.symbols", b);
    assert.deepEqual(
      data.items.map((x: Any) => [x.name, x.source, x.defined, x.library]),
      [...["i0", "i1", "i2", "i3"].map((n) => [n, "import", false, "env"]), ["other", "export", false, "env"]],
    );
    assert.equal(coverage, "complete");
    const { symbols } = (await run("inventory.overview", b)).data.slices[0];
    assert.deepEqual(symbols, { defined: 0, undefined: 5 });
  });
});

test("[+RX-1/wasm-names] a name the name section gives an imported function is one more symbol of the import, once, and none when it is the import's own", async () => {
  // the memory between them has no function's number: i0, i2 and i3 are functions 0, 1 and 2
  const imports = importing(["0000", "020001", "0000", "0000"]);
  const exports: Export[] = [
    ["other", 0],
    ["both", 2],
    ["i3", 2],
  ];
  const names: [number, string][] = [
    [0, "env.i0 (import)"],
    [1, "i2"],
    [2, "both"],
    [3, "mine"],
  ];
  const b = wasm(imports, exports, names);
  assert.ok(validate(b));
  await withDir(async (run) => {
    const { data, coverage } = await run("inventory.symbols", b);
    const row = (x: Any) => [x.name, x.source, x.kind, x.bind, x.defined, x.library, x.addr && b[Number(x.addr) + 3]];
    const of = (n: string, source: string, kind = "function") => [n, source, kind, "global", false, "env", null];
    const first = [of("i0", "import"), of("i1", "import", "other"), of("i2", "import"), of("i3", "import")];
    const debug = of("env.i0 (import)", "wasm-name");
    const mine = ["mine", "wasm-name", "function", "local", true, null, 1];
    assert.deepEqual(data.items.map(row), [...first, mine, debug, of("both", "wasm-name"), of("other", "export")]);
    assert.equal(coverage, "complete");
    const found = await run("inventory.symbols", b, { search: "i0 (import)", defined: "undefined" });
    assert.deepEqual(found.data.items.map(row), [debug]);
    const { symbols, procedure } = (await run("read.symbol", b, { name: "env.i0 (import)" })).data;
    assert.deepEqual([symbols.map(row), procedure ?? null], [[debug], null]);
    // an imported function has no body here
    const procedures = (await run("inventory.procedures", b)).data.items;
    assert.deepEqual(
      procedures.map((p: Any) => p.name),
      ["mine", null],
    );
  });
});

const CANNOT = "section IMPORT could not be read to its end: ";
/** What inventory.symbols says of a module it reads in part: its symbols, and its limitations but the last, which says
 * what an address is. */
const partial = (r: Result) => {
  assert.equal(r.coverage, "partial");
  assert.match(r.limitations.at(-1)!, /^wasm addresses are file offsets/);
  const rows = r.data.items.map((x: Any) => [
    x.name,
    x.source,
    x.kind,
    x.defined,
    x.library,
    x.addr,
    x.size,
    x.section,
  ]);
  return { rows, said: r.limitations.slice(0, -1) };
};
const imported = (field: string) => [field, "import", "function", false, "env", null, null, null];

test("[-RX-1/wasm-names] an import of an unknown encoding is named and nothing after it is read, and bytes after the last import are counted", async () => {
  const unknown = {
    "034000": "unknown value type 0x40",
    "030500": "unknown value type 0x05",
    "017f0001": "unknown reference type 0x7f",
    "03644000": "unknown heap type 0x40",
    "03636200": "unknown heap type 0x62",
    "0164650001": "unknown heap type 0x65",
    "0364647000": "unknown heap type 0x64",
    "0364808080808000": "unknown heap type 0x8080808080", // 6 bytes
    "0364808080801000": "unknown heap type 0x8080808010", // negative in 33 bits
    "0364804000": "unknown heap type 0x8040",
    "020801": "unknown limits flags 0x08",
    "02800001": "unknown limits flags 0x80",
    "037f02": "unknown global mutability 0x02",
    "040101": "unknown tag attribute 0x01",
    "0500": "unknown import kind 5",
    "00808080808000": "a number of 6 bytes, where 5 are the most",
  };
  await withDir(async (run) => {
    const read = async (imports: number[]) => partial(await run("inventory.symbols", wasm(imports)));
    for (const [type, why] of Object.entries(unknown)) {
      const imports = importing(["0000", type, "0000"]);
      assert.equal(validate(wasm(imports)), false, why);
      assert.deepEqual(await read(imports), { rows: [imported("i0")], said: [`${CANNOT}${why}`] });
    }
    // the end of the section inside a type is not passed, though other sections follow it
    for (const [type, what] of [
      ["03", "type"],
      ["037f", "type"],
      ["0364", "type"],
      ["036480", "type"],
      ["01700101", "LEB128 number"],
      ["0080", "LEB128 number"],
    ])
      assert.deepEqual(await read(importing(["0000", type!])), {
        rows: [imported("i0")],
        said: [`${CANNOT}a ${what} runs past its table`],
      });
    const two = importing(["0000", "0000"]);
    const rows = [imported("i0"), imported("i1")];
    assert.deepEqual(await read([3, ...two.slice(1)]), { rows, said: [`${CANNOT}3 entries listed, 2 present`] });
    const after = `${CANNOT}the import section has 1 bytes after its last import`;
    assert.deepEqual(await read([...two, 0]), { rows, said: [after] });
    assert.equal(validate(wasm([...two, 0])), false);
  });
});

test("[-RX-1/wasm-names] where the import section could not be read to its end no function is given a name, and a limitation counts the names", async () => {
  // 100 functions are imported, and the encoding of the 51st is not known
  const cut = importing(Array.from({ length: 100 }, (_, i) => (i === 50 ? "036800" : "0000")));
  const known = Array.from({ length: 50 }, (_, i) => imported(`i${i}`));
  const why = `${CANNOT}unknown value type 0x68`;
  const lost = "the import section could not be read to its end, so it is not known ";
  const which = `${lost}which function a name belongs to: `;
  const exported = (n: string, kind = "function", section: string | null = null) => {
    return [n, "export", kind, true, null, null, null, section];
  };
  const names: [number, string][] = [
    [3, "a"],
    [100, "b"],
    [101, "c"],
  ];
  await withDir(async (run) => {
    const read = async (exports: Export[], named: [number, string][] = []) => {
      const b = wasm(cut, exports, named);
      // each function is there with its place and size, and without a name
      const { items } = (await run("inventory.procedures", b)).data;
      assert.deepEqual(
        items.map((p: Any) => [b[Number(p.addr) + 3], p.size, p.name]),
        [
          [1, 5, null],
          [2, 5, null],
        ],
      );
      const { rows, said } = partial(await run("inventory.symbols", b));
      assert.deepEqual([rows.slice(0, 50), said[0]], [known, why]);
      return [rows.slice(50), said.slice(1)];
    };
    assert.deepEqual(await read([]), [[], []]);
    assert.deepEqual(await read([], names), [[], [`${which}3 names of the name section are not listed`]]);
    // 900 is a function of no module here, which cannot be known either
    const functions: Export[] = [
      ["run", 100],
      ["go", 100],
      ["far", 900],
    ];
    assert.deepEqual(await read(functions), [
      [exported("run"), exported("go"), exported("far")],
      [`${which}3 exported functions are listed without an address`],
    ]);
    const others = "whether an exported table, memory, global or tag is defined here";
    const memory = exported("memory", "other", "MEMORY");
    assert.deepEqual(await read([["memory", 0, 2]]), [[memory], [`${lost}${others}`]]);
    assert.deepEqual(await read([...functions, ["memory", 0, 2]], names), [
      [memory, exported("run"), exported("go"), exported("far")],
      [
        `${which}3 exported functions are listed without an address, 3 names of the name section are not listed; ${others} is not known either`,
      ],
    ]);
    // the number of an import that was read is known: "again" is the fourth function of env, and "i5" the sixth
    const again: Export[] = [
      ["again", 3],
      ["i5", 5],
    ];
    const listed = [["again", "export", ...imported("again").slice(2)]];
    assert.deepEqual(await read(again), [listed, []]);
    // and it stays listed when the name section, whose names are not, gives it the same name
    const one = `${which}1 names of the name section are not listed`;
    assert.deepEqual(await read(again, [[3, "again"]]), [listed, [one]]);
    // the same exports of a module that can be read
    const whole = wasm(importing(Array(100).fill("0000")), functions, names);
    const { data, limitations } = await run("inventory.symbols", whole);
    assert.deepEqual(
      data.items.slice(100).map((x: Any) => [x.name, x.source, x.addr && whole[Number(x.addr) + 3]]),
      [
        ["b", "wasm-name", 1],
        ["run", "export", 1],
        ["go", "export", 1],
        ["c", "wasm-name", 2],
        ["a", "wasm-name", null], // of the import i3
      ],
    );
    assert.equal(limitations[0], "1 exports name functions that the file does not have");
  });
});

test("[-RX-1/wasm-names] a name, an index or a count that runs past its subsection of the name section is not read on from the next one", async () => {
  const good = [0, ...name("good")];
  const damaged: [subsection: number[], next: number[], names: string[], why: string][] = [
    [[2, ...good, 1, 6, 0x61, 0x62, 0x63], [7, 6, 1, 0, 3, 0x78, 0x79, 0x7a], ["good"], "a name"],
    [[2, ...good, 1], [2, 3, 0, 0, 0], ["good"], "a LEB128 number"], // the next one's id would be the name's length
    [[2, ...good, 0x81], [1, 1, 0], ["good"], "a LEB128 number"],
    [[], [1, 6, 1, 0, 3, 0x78, 0x79, 0x7a], [], "a LEB128 number"],
  ];
  await withDir(async (run) => {
    for (const [subsection, next, names, why] of damaged) {
      const section = [...name("name"), 1, subsection.length, ...subsection, ...next];
      const b = Buffer.concat([wasm(importing([])), Buffer.from([0, section.length, ...section])]);
      assert.ok(validate(b), "V8 does not read the names");
      const { rows, said } = partial(await run("inventory.symbols", b));
      assert.deepEqual(
        rows.map((x: Any) => [x[0], b[Number(x[5]) + 3]]),
        names.map((n) => [n, 1]),
      );
      assert.deepEqual(said, [`section name could not be read to its end: ${why} runs past its table`]);
    }
  });
});

/** This module with a name section for each list of subsections. */
const withNames = (b: Buffer, ...sections: number[][][]) =>
  Buffer.concat([b, ...sections.map((x) => Buffer.from(part(0, [...name("name"), ...x.flat()])))]);
/** A subsection of one entry, as the name section writes them for functions and globals: number 0 has this name. */
const naming = (id: number, s = "x") => part(id, list([[0, ...name(s)]]));
const FUNCTIONS = part(1, list(["first", "second"].map((s, i) => [i, ...name(s)])));
const unlisted = (kinds: string) => `names that only the name section gives to ${kinds} are not listed`;

test("[-RX-1/wasm-names] the names that the name section gives to anything but functions are not listed, and a note beside the complete list says to what", async () => {
  // it imports a memory and a global, and has a data segment
  const data = Buffer.from(part(11, [1, 0, 0x41, 0, 0x0b, 1, 0x78]));
  const base = Buffer.concat([wasm(importing(["020001", "037f00"])), data]);
  const others = [naming(7, "__stack_pointer"), naming(9, ".rodata")];
  const b = withNames(base, [part(0, name("module")), FUNCTIONS, ...others]);
  assert.ok(validate(b));
  await withDir(async (run) => {
    const before = await run("inventory.symbols", withNames(base, [FUNCTIONS]));
    const r = await run("inventory.symbols", b);
    assert.deepEqual(
      r.data.items.map((x: Any) => x.name),
      ["i0", "i1", "first", "second"],
    );
    assert.deepEqual(r.data, before.data);
    const note = unlisted("the module itself, globals, data segments");
    assert.deepEqual([r.coverage, r.limitations], ["complete", [...before.limitations, note]]);
    const stored = await run("session.index", b);
    assert.deepEqual([stored.coverage, stored.limitations], [r.coverage, r.limitations]);
  });
});

test("[+RX-1/wasm-names] where the name section names only functions no note says that names are not listed, also when it has empty subsections for other things", async () => {
  // no bytes, or a count or a length of 0; the last subsection is the end of the file
  const empty = [part(7, []), FUNCTIONS, part(0, [0]), part(9, [0]), part(200, [0]), part(9, [])];
  await withDir(async (run) => {
    for (const subsections of [[FUNCTIONS], empty]) {
      const b = withNames(wasm(importing([])), subsections);
      assert.ok(validate(b));
      const { data, coverage, limitations } = await run("inventory.symbols", b);
      const names = data.items.map((x: Any) => x.name);
      assert.deepEqual([names, coverage, limitations.length], [["first", "second"], "complete", 1]);
      assert.match(limitations[0]!, /^wasm addresses are file offsets/);
    }
  });
});

test("[-RX-1/wasm-names] the note has each kind once, in file order, however many subsections there are, and only those that are whole", async () => {
  const plain = wasm(importing([]));
  // every number but 1, over and over
  const many = Array.from({ length: 100_000 }, (_, i) => naming(i % 255 && (i % 255) + 1));
  const all =
    "the module itself, local variables, labels, types, tables, memories, globals, element segments, data segments, fields, tags, other things";
  const cut = "section name could not be read to its end: ";
  const linking = Buffer.from(part(0, [...name("linking"), 2, 8, 6, 1, 0, 0, 0, 1, 0x67]));
  const lost = "the import section could not be read to its end, so it is not known which function a name belongs to: ";
  const cases: [b: Buffer, kinds: string, unread: string[]][] = [
    [withNames(plain, [naming(9), naming(7), naming(9)]), "data segments, globals", []],
    [withNames(plain, [naming(9)], [naming(7), naming(9)]), "data segments, globals", []],
    [withNames(plain, [naming(12), naming(7), naming(255)]), "other things, globals", []],
    [withNames(plain, many), all, []],
    [withNames(plain, [naming(7), [9]]), "globals", [`${cut}a LEB128 number runs past its table`]],
    [withNames(plain, [naming(7), [9, 2, 1]]), "globals", [`${cut}subsection 9 runs past the section`]],
    // an export that gives the global the same name, an object file, and a damaged import section
    [withNames(wasm(importing(["037f00"]), [["x", 0, 3]]), [naming(7)]), "globals", []],
    [
      withNames(Buffer.concat([plain, linking]), [naming(7)]),
      "globals",
      ["this is an object file: the names in its linking section were not read"],
    ],
    [
      withNames(wasm(importing(["0500"])), [FUNCTIONS, naming(7)]),
      "globals",
      [`${CANNOT}unknown import kind 5`, `${lost}2 names of the name section are not listed`],
    ],
  ];
  await withDir(async (run) => {
    for (const [b, kinds, unread] of cases) {
      const { coverage, limitations } = await run("inventory.symbols", b);
      assert.deepEqual([limitations.slice(0, -2), limitations.at(-1)], [unread, unlisted(kinds)]);
      assert.equal(coverage, unread.length ? "partial" : "complete");
    }
  });
});
