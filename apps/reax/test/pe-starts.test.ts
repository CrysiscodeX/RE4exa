// Function starts that tables of a Windows file give without sizes: the entry point, the TLS callbacks, and the Control
// Flow Guard and SafeSEH tables of the load configuration. The files are built field by field, so the starts they hold
// are known without reading them; the places of the fields are those of IMAGE_TLS_DIRECTORY and
// IMAGE_LOAD_CONFIG_DIRECTORY in Microsoft's description of the format.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "../src/ops/registry.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; coverage: string; limitations: string[] };
type Run = (op: string, b: Uint8Array, args?: Any) => Promise<Result>;

/** RVAs of the two sections of image(): 0x1000 bytes of code, and data. */
const [CODE, DATA] = [0x1000, 0x10000];
const HEAD = 0x400;
/** Where the tables are in the data: the TLS directory, the load configuration, and what these two name. */
const [TLS, CONFIG, REST] = [0, 0x40, 0x180];

/** What the load configuration says of a table: its entries, and where and how long it is when it says that wrongly. */
interface Table {
  rvas: number[];
  at?: bigint;
  count?: bigint;
}
interface Image {
  /** A 32-bit file, for x86. */
  narrow?: boolean;
  machine?: number;
  /** An RVA. */
  entry?: number;
  /** Bytes that follow each entry's RVA. */
  guard?: Table & { extra?: number };
  seh?: Table;
  /** `open`: no 0 follows the last callback. */
  tls?: { rvas: number[]; at?: bigint; open?: boolean };
  /** RVAs in the tables of places inside functions. */
  inside?: number[];
  /** The load configuration's own Size. */
  size?: number;
  /** The load configuration has no more bytes than that, and the data ends with it. */
  last?: boolean;
  /** RVAs that the export directory gives, without names. */
  exports?: number[];
  /** Data directories, by number. */
  dirs?: Record<number, [rva: number, size: number]>;
  /** [begin, end] of each function in .pdata. */
  pdata?: [number, number][];
  /** How many empty sections follow the two. */
  sections?: number;
  /** RVAs that follow the last section's bytes in the file, where a reader that goes past a table's end finds them. */
  after?: number[];
}

/** A Windows program; the bytes of its last section end with the last table it has. */
function image(o: Image): Buffer {
  const wide = !o.narrow;
  const base = wide ? 0x140000000n : 0x400000n;
  const word = wide ? 8 : 4;
  const parts: Buffer[] = [Buffer.alloc(REST)];
  let end = REST;
  /** Adds bytes to the data and gives their address. */
  const add = (b: Buffer): bigint => {
    parts.push(b);
    end += b.length;
    return base + BigInt(DATA + end - b.length);
  };
  const put = (b: Buffer, v: bigint | number, at: number, size = word) =>
    size === 8 ? b.writeBigUInt64LE(BigInt(v), at) : b.writeUInt32LE(Number(v), at);
  const rvas = (list: number[], step = 4) => {
    const b = Buffer.alloc(list.length * step, 0xee);
    list.forEach((v, i) => {
      b.writeUInt32LE(v, i * step);
    });
    return b;
  };
  const head = parts[0]!;
  const dirs: NonNullable<Image["dirs"]> = {};
  if (o.pdata) {
    const table = Buffer.alloc((o.pdata.length + 1) * 12);
    const words = o.pdata.flatMap(([from, to]) => [from, to, DATA + end + table.length - 12]);
    for (const [i, v] of words.entries()) put(table, v, i * 4, 4);
    table[table.length - 12] = 1; // unwind data of version 1, without codes
    dirs[3] = [Number(add(table) - base), table.length - 12];
  }
  if (o.exports) {
    const functions = add(rvas(o.exports)) - base;
    const table = Buffer.alloc(40);
    for (const [at, v] of [
      [16, 1], // the first ordinal
      [20, o.exports.length],
      [28, functions],
    ] as const)
      put(table, v, at, 4);
    dirs[0] = [Number(add(table) - base), table.length];
  }
  if (o.tls) {
    const list = Buffer.alloc((o.tls.rvas.length + (o.tls.open ? 0 : 1)) * word);
    for (const [i, v] of o.tls.rvas.entries()) put(list, base + BigInt(v), i * word);
    put(head, o.tls.at ?? add(list), TLS + 3 * word);
    dirs[9] = [DATA + TLS, wide ? 40 : 24];
  }
  if (o.guard || o.seh || o.inside) {
    /** Writes the address and the count of a table at the two offsets of its fields. */
    const table = (t: Table | undefined, at: number, count: number, step = 4) => {
      if (!t) return;
      put(head, t.at ?? add(rvas(t.rvas, step)), CONFIG + at);
      put(head, t.count ?? t.rvas.length, CONFIG + count);
    };
    head.writeUInt32LE(o.size ?? (wide ? 0x140 : 0xc0), CONFIG);
    if (wide) {
      table(o.inside && { rvas: o.inside }, 0xb0, 0xb8);
      table(o.inside && { rvas: o.inside }, 0x108, 0x110);
      table(o.seh, 0x60, 0x68);
      table(o.guard, 0x80, 0x88, 4 + (o.guard?.extra ?? 0));
    } else {
      table(o.inside && { rvas: o.inside }, 0x70, 0x74);
      table(o.inside && { rvas: o.inside }, 0xa4, 0xa8);
      table(o.seh, 0x40, 0x44);
      table(o.guard, 0x50, 0x54, 4 + (o.guard?.extra ?? 0));
    }
    put(head, (o.guard?.extra ?? 0) * 2 ** 28 + 0x500, CONFIG + (wide ? 0x90 : 0x58), 4);
    const at = o.last ? Number(add(head.subarray(CONFIG, CONFIG + o.size!)) - base) : DATA + CONFIG;
    dirs[10] = [at, wide ? 0x140 : 0xc0];
  }
  const count = 2 + (o.sections ?? 0);
  const opt = 0x58;
  const size = wide ? 240 : 224;
  const first = Math.max(HEAD, opt + size + count * 40);
  const b = Buffer.alloc(first);
  b.write("MZ", 0, "latin1");
  b.writeUInt32LE(0x40, 0x3c);
  b.write("PE\0\0", 0x40, "latin1");
  b.writeUInt16LE(o.machine ?? (wide ? 0x8664 : 0x14c), 0x44);
  b.writeUInt16LE(count, 0x46);
  b.writeUInt16LE(size, 0x54);
  b.writeUInt16LE(wide ? 0x20b : 0x10b, opt);
  b.writeUInt32LE(o.entry ?? 0, opt + 16);
  put(b, base, opt + (wide ? 24 : 28));
  b.writeUInt32LE(16, opt + size - 132);
  for (const [i, [rva, length]] of Object.entries({ ...dirs, ...o.dirs })) {
    b.writeUInt32LE(rva, opt + size - 128 + Number(i) * 8);
    b.writeUInt32LE(length, opt + size - 124 + Number(i) * 8);
  }
  const section = (i: number, name: string, rva: number, length: number, at: number, flags: number) => {
    const h = opt + size + i * 40;
    b.write(name, h, "latin1");
    [length, rva, length, at].forEach((v, k) => {
      b.writeUInt32LE(v, h + 8 + k * 4);
    });
    b.writeUInt32LE(flags, h + 36);
  };
  section(0, ".text", CODE, 0x1000, first, 0x60000020);
  section(1, ".rdata", DATA, end, first + 0x1000, 0x40000040);
  for (let i = 2; i < count; i++) section(i, ".more", 0x10000000 + i * 0x1000, 0, 0, 0x60000020);
  const after = Buffer.alloc((o.after?.length ?? 0) * word);
  for (const [i, v] of (o.after ?? []).entries()) put(after, wide && o.tls ? base + BigInt(v) : v, i * word);
  return Buffer.concat([b, Buffer.alloc(0x1000, 0xc3), ...parts, after]);
}

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-pe-starts-"));
  try {
    await body(async (op, b, args = {}) => {
      writeFileSync(join(ws, "target.exe"), b);
      return (await runOperation(
        op,
        { path: "target.exe", ...args },
        { workspace: ws, home: join(ws, "home") },
      )) as Result;
    });
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

const NO_PDATA =
  "this file has no .pdata, so only the functions that its exports, entry point and Control Flow Guard, SafeSEH and TLS tables give are listed, without sizes";
const LEAVES = ".pdata need not list a function that calls no other, so such functions may be missing here";
const UNSIZED = (n: number) =>
  `${n} functions are known only by a table that gives no sizes (exports, the entry point, or the Control Flow Guard, SafeSEH or TLS tables)`;
const [GUARD, SEH, LIST] = ["Control Flow Guard function table", "SafeSEH handler table", "TLS callback list"];
const NOWHERE = "maps to no section's bytes in the file and could not be read";
const STRAY = (n: number, what: string) =>
  `${n} entries of the ${what} are in no code section of the image and are not listed`;
const PAST = (what: string, count: bigint | number, n: number) =>
  `the ${what} (${count} entries) runs past its section's bytes in the file; ${n} entries read, the rest could not be`;

/** Each procedure's RVA, size and sources, then coverage and limitations. */
const said = (r: Result, base = 0x140000000n) => [
  r.data.items.map((p: Any) => [Number(BigInt(p.addr) - base), p.size, p.sources.join(" ")]),
  r.coverage,
  r.limitations,
];

test("[+rea.tool/list_procedures] the entry point, the TLS callbacks and the entries of the Control Flow Guard and SafeSEH tables of a Windows file are procedures without a size, each with the names of its tables", async () => {
  await withDir(async (run) => {
    const all = { entry: 0x1000, tls: { rvas: [0x1010, 0x1020] }, guard: { rvas: [0x1010, 0x1030, 0x1ffc] } };
    const starts = [
      [0x1000, null, "entry"],
      [0x1010, null, "tls guard-cf"],
      [0x1020, null, "tls"],
      [0x1030, null, "guard-cf"],
      [0x1ffc, null, "guard-cf"],
    ];
    // as many bytes follow each entry of the Control Flow Guard table as the flags say
    for (const extra of [0, 1, 15])
      assert.deepEqual(
        said(await run("inventory.procedures", image({ ...all, guard: { ...all.guard, extra } }))),
        [starts, "complete", [NO_PDATA]],
        `${extra} more bytes`,
      );
    // SafeSEH is for 32-bit files: the same fields say nothing in a 64-bit one
    const seh = { rvas: [0x1000, 0x1040] };
    assert.deepEqual(said(await run("inventory.procedures", image({ ...all, seh }))), [starts, "complete", [NO_PDATA]]);
    const narrow = await run("inventory.procedures", image({ ...all, seh, narrow: true }));
    assert.deepEqual(said(narrow, 0x400000n), [
      [[0x1000, null, "entry safeseh"], ...starts.slice(1, 4), [0x1040, null, "safeseh"], [0x1ffc, null, "guard-cf"]],
      "complete",
      [NO_PDATA],
    ]);
    // a load configuration whose own Size ends with the count of the table is read to there, and may be the last thing
    // in its section
    const short = image({ guard: { rvas: [0x1010, 0x1030] }, size: 0x90, last: true });
    assert.deepEqual(said(await run("inventory.procedures", short)), [
      [
        [0x1010, null, "guard-cf"],
        [0x1030, null, "guard-cf"],
      ],
      "complete",
      [NO_PDATA],
    ]);
    // the overview counts them, and read.symbol finds one by its address
    const b = image(all);
    const overview = await run("inventory.overview", b);
    assert.deepEqual(
      [overview.data.slices[0].procedures.total, overview.coverage, overview.limitations],
      [5, "complete", [NO_PDATA]],
    );
    const at = await run("read.symbol", b, { address: "0x140001030" });
    assert.deepEqual([at.data.procedure.sources, at.data.delta], [["guard-cf"], 0]);
  });
});

test("[+rea.tool/list_procedures] [+rea.tool/list_names] bit 0 of a function's address in a file for 32-bit ARM says that it is Thumb code: the function is listed once, at the address without it", async () => {
  await withDir(async (run) => {
    const odd = [0x1011, 0x1021];
    const o = {
      narrow: true,
      entry: 0x1011,
      tls: { rvas: odd },
      exports: [...odd, DATA + 1],
      guard: { rvas: [0x1010] },
    };
    for (const machine of [0x1c0, 0x1c2, 0x1c4]) {
      const b = image({ ...o, machine });
      const thumb = [
        [0x1010, null, "export entry tls guard-cf"],
        [0x1020, null, "export tls"],
      ];
      assert.deepEqual(said(await run("inventory.procedures", b), 0x400000n), [thumb, "complete", [NO_PDATA]]);
      // an export of data keeps its address
      const { items } = (await run("inventory.symbols", b)).data;
      assert.deepEqual(
        items.map((x: Any) => [x.name, x.kind, x.addr]),
        [
          ["#1", "function", "0x401010"],
          ["#2", "function", "0x401020"],
          ["#3", "object", "0x410001"],
        ],
      );
    }
    // on x86 code may start at any address
    assert.deepEqual(said(await run("inventory.procedures", image(o)), 0x400000n)[0], [
      [0x1010, null, "guard-cf"],
      [0x1011, null, "export entry tls"],
      [0x1021, null, "export tls"],
    ]);
  });
});

test("[+rea.tool/list_procedures] beside .pdata these tables add starts, one inside another function's range too, and change no size; one start in all of them is one procedure", async () => {
  await withDir(async (run) => {
    const pdata: Image["pdata"] = [
      [0x1000, 0x1100],
      [0x1200, 0x1210],
    ];
    const b = image({ pdata, entry: 0x1000, tls: { rvas: [0x1000] }, guard: { rvas: [0x1000, 0x1050, 0x1210] } });
    const read = said(await run("inventory.procedures", b));
    assert.deepEqual(read, [
      [
        [0x1000, 0x100, "pdata entry tls guard-cf"],
        [0x1050, null, "guard-cf"],
        [0x1200, 0x10, "pdata"],
        [0x1210, null, "guard-cf"],
      ],
      "complete",
      [LEAVES, UNSIZED(2)],
    ]);
    // without a function that has no size only the first note is there
    const sized = said(await run("inventory.procedures", image({ pdata, entry: 0x1200 })));
    assert.deepEqual(sized.slice(1), ["complete", [LEAVES]]);
    // the .pdata of another machine is not read, and what is said of it names the tables that are
    const arm = said(await run("inventory.procedures", image({ pdata, entry: 0x1200, machine: 0xaa64 })));
    assert.deepEqual(arm, [
      [[0x1200, null, "entry"]],
      "partial",
      [
        ".pdata for machine 0xaa64 is not read yet; only exports, the entry point and the Control Flow Guard, SafeSEH and TLS tables give procedures, and their sizes are not known",
      ],
    ]);
  });
});

test("[+rea.tool/list_procedures] an entry point outside every section, tables without entries, fields past the load configuration's own Size, and tables of places inside functions add nothing and leave the result complete", async () => {
  await withDir(async (run) => {
    const rvas = [0x1010];
    for (const [what, o] of [
      ["no entry point", { entry: 0 }],
      ["an entry point in the headers", { entry: 0x200 }],
      ["an entry point past the last section", { entry: 0x7ffffff0 }],
      ["a table with an address and a count of 0", { guard: { rvas, count: 0n }, seh: { rvas, count: 0n } }],
      ["a list whose first word is 0", { tls: { rvas: [] } }],
      ["a TLS directory that names no list", { tls: { rvas: [], at: 0n } }],
      ["a Size that ends before the table's fields", { guard: { rvas }, size: 0x50 }],
      ["a Size that ends between the address and the count", { guard: { rvas }, size: 0x88 }],
      ["the tables for longjmp and exception handling", { inside: [0x1010, 0x1020] }],
      ["a load configuration directory of size 0", { guard: { rvas }, dirs: { 10: [DATA + CONFIG, 0] } }],
    ] as [string, Image][])
      assert.deepEqual(said(await run("inventory.procedures", image(o))), [[], "complete", [NO_PDATA]], what);
    const narrow = image({ guard: { rvas }, inside: rvas, size: 0x54, narrow: true });
    assert.deepEqual(said(await run("inventory.procedures", narrow)), [[], "complete", [NO_PDATA]], "a 32-bit file");
  });
});

test("[-rea.tool/list_procedures] an entry of these tables that is in no code section is counted by table and not listed", async () => {
  await withDir(async (run) => {
    const rvas = [0x1010, DATA, 0x2000, 0x1020, 0x7fffffff];
    const b = image({ entry: DATA + 8, tls: { rvas }, guard: { rvas, extra: 1 }, seh: { rvas }, narrow: true });
    const r = await run("inventory.procedures", b);
    assert.deepEqual(said(r, 0x400000n), [
      [
        [0x1010, null, "tls guard-cf safeseh"],
        [0x1020, null, "tls guard-cf safeseh"],
      ],
      "partial",
      [
        "the entry point (RVA 0x10008) is in no code section of the image and is not listed",
        STRAY(3, LIST),
        STRAY(3, GUARD),
        STRAY(3, SEH),
        NO_PDATA,
      ],
    ]);
    // the operations that read the same tables agree
    for (const op of ["inventory.overview", "inventory.symbols"]) {
      const x = await run(op, b);
      assert.deepEqual([x.coverage, x.limitations], ["partial", r.limitations], op);
    }
    const none = await run("read.symbol", b, { name: "none" });
    assert.deepEqual([none.data.found, none.coverage], [false, "partial"]);
  });
});

test("[-rea.tool/list_procedures] a table that is not in the file, or that is longer than its section's bytes there, is read as far as it goes, and the result is partial and says so", async () => {
  const rvas = [0x1010, 0x1020, 0x1030];
  const far = 0x140000000n + 0x500000n;
  const after = [0x1040, 0x1050];
  await withDir(async (run) => {
    for (const [what, b, listed, note] of [
      ["address 0", image({ guard: { rvas, at: 0n } }), 0, `the ${GUARD} (3 entries at address 0x0) ${NOWHERE}`],
      [
        "no section",
        image({ guard: { rvas, at: far } }),
        0,
        `the ${GUARD} (3 entries at address 0x140500000) ${NOWHERE}`,
      ],
      ["the most entries", image({ guard: { rvas, count: 2n ** 64n - 1n }, after }), 3, PAST(GUARD, 2n ** 64n - 1n, 3)],
      ["one entry more", image({ guard: { rvas, count: 4n }, after }), 3, PAST(GUARD, 4, 3)],
      ["an end inside an entry", image({ guard: { rvas, extra: 1 } }).subarray(0, -1), 2, PAST(GUARD, 3, 2)],
      ["a section cut by the end of the file", image({ guard: { rvas } }).subarray(0, -6), 1, PAST(GUARD, 3, 1)],
      [
        "no callback list there",
        image({ tls: { rvas, at: far } }),
        0,
        `the ${LIST} (at address 0x140500000) ${NOWHERE}`,
      ],
      [
        "a callback list without its end",
        image({ tls: { rvas, open: true }, after }),
        3,
        `the ${LIST} has no 0 at its end in its section's bytes in the file: 3 read`,
      ],
      [
        "no TLS directory there",
        image({ dirs: { 9: [0x500000, 40] } }),
        0,
        `the TLS directory (40 bytes at RVA 0x500000) ${NOWHERE}`,
      ],
      [
        "a TLS directory past the end of its section",
        image({ dirs: { 9: [DATA + REST - 24, 40] }, after }),
        0,
        `the TLS directory (40 bytes at RVA 0x10168) runs past its section's bytes in the file, so what it gives was not read`,
      ],
      [
        "no load configuration there",
        image({ dirs: { 10: [0, 320] } }),
        0,
        `the load configuration (320 bytes at RVA 0x0) ${NOWHERE}`,
      ],
      [
        "a load configuration past the end of its section",
        image({ guard: { rvas }, dirs: { 10: [DATA + REST, 320] }, size: 0x140 }),
        0,
        `the load configuration (320 bytes at RVA 0x10180) runs past its section's bytes in the file, so what it gives was not read`,
      ],
    ] as [string, Buffer, number, string][]) {
      const r = await run("inventory.procedures", b);
      const starts = rvas.slice(0, listed).map((x) => [x, null, note.includes(LIST) ? "tls" : "guard-cf"]);
      const cut = what.includes("cut") || what.includes("inside") ? r.limitations.slice(0, -2) : [];
      assert.deepEqual(said(r), [starts, "partial", [...cut, note, NO_PDATA]], what);
    }
    const narrow = image({ seh: { rvas, count: 0xffffffffn }, narrow: true, after });
    const seh = await run("inventory.procedures", narrow);
    assert.deepEqual(said(seh, 0x400000n), [
      rvas.map((x) => [x, null, "safeseh"]),
      "partial",
      [PAST(SEH, 0xffffffff, 3), NO_PDATA],
    ]);
  });
});

test("[-rea.tool/list_procedures] at most 4,096 callbacks and 1,000,000 entries of a table are read, and a file of the most sections there can be costs no more than its size", async () => {
  await withDir(async (run) => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => CODE + (i % 0x1000));
    const full = await run("inventory.procedures", image({ tls: { rvas: many(4096) } }), { limit: 1 });
    assert.deepEqual([full.data.page.total, full.coverage, full.limitations], [4096, "complete", [NO_PDATA]]);
    // the last callback names the only start of its own, which is not listed
    const rvas = [...many(4096).map((x) => x & ~1), 0x1001];
    const over = await run("inventory.procedures", image({ tls: { rvas } }), { limit: 1 });
    const LONG = `the ${LIST} is longer than 4096 callbacks; the rest was not read`;
    assert.deepEqual([over.data.page.total, over.coverage, over.limitations], [0x800, "partial", [LONG, NO_PDATA]]);
    // so does the last entry of this table
    const long = [...many(1_000_000).map((x) => x & ~1), 0x1001];
    const b = image({ guard: { rvas: long }, sections: 65_533 });
    const before = process.cpuUsage();
    const r = await run("inventory.procedures", b, { limit: 1 });
    const { user, system } = process.cpuUsage(before);
    assert.deepEqual(
      [r.data.page.total, r.coverage, r.limitations],
      [0x800, "partial", [`the ${GUARD} has 1000001 entries; the first 1000000 were read`, NO_PDATA]],
    );
    assert.ok(user + system < 10_000_000 * SLOW, `${(user + system) / 1e6} s of processor time`);
    // the tables of the load configuration share the bound
    const half = { rvas: many(600_000) };
    const two = await run("inventory.procedures", image({ guard: half, seh: half, narrow: true }), { limit: 1 });
    assert.deepEqual(
      [two.data.page.total, two.coverage, two.limitations],
      [0x1000, "partial", [`the ${SEH} has 600000 entries; the first 400000 were read`, NO_PDATA]],
    );
  });
});
