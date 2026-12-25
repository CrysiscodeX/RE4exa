// The names of a universal Mach-O file's slices. Apple has two kinds of x86_64 code (x86_64, x86_64h) and
// two of arm64 code (arm64, arm64e), and one file can hold all four. The committed file with all of them is
// compared with what llvm-lipo, llvm-nm and llvm-objdump say when they are asked for each by its name
// (bench/oracle/slices.json, written by scripts/oracle.ts). The other files are made of its slices, or of
// files that are built here, so what each slice of them holds is known.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { makeMachO } from "@re4exa/core/testing/gen";
import { SLICES_FIXTURE } from "../scripts/extra-fixtures.ts";
import { ARM as ARM32, ARM64, base, buildMacho, command, SYNTH_MACHO, words, X86_64 } from "../scripts/macho-synth.ts";
import { OPERATIONS, runOperation } from "../src/ops/registry.ts";
import { closePm } from "../src/pm/db.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; text: string; coverage: string; limitations: string[] };
type Run = (op: string, b: Uint8Array, args?: Any) => Promise<Result>;

const REAX = join(import.meta.dirname, "..");
const FILE = readFileSync(join(REAX, "fixtures", "extra", SLICES_FIXTURE));
interface Key {
  /** Apple's name, which llvm-lipo gives. */
  arch: string;
  offset: number;
  size: number;
  header: { cpu: string; subtype: string; filetype: string };
  sections: { name: string; size: number; addr: string }[];
  nm: { addr: string; cls: string; name: string }[];
}
const KEYS: Key[] = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "slices.json"), "utf8")).files[
  SLICES_FIXTURE
];
/** reax's name for each: its own spelling of arm64, and Apple's names for the second kinds. */
const NAME: Record<string, string> = { x86_64: "x86_64", x86_64h: "x86_64h", arm64: "aarch64", arm64e: "arm64e" };
const NAMES = KEYS.map((k) => NAME[k.arch]!);
/** The value of each slice's variable (scripts/extra-fixtures.ts). */
const VALUE: Record<string, number> = {
  x86_64: 0x11111111,
  x86_64h: 0x22222222,
  arm64: 0x33333333,
  arm64e: 0x44444444,
};
const [X86, ARM] = [0x01000007, 0x0100000c];

/** Calls `body` with a function that runs an operation on given bytes, in a temporary directory with a
 * program model of its own. */
async function withDir(body: (run: Run) => Promise<void>) {
  const ws = mkdtempSync(join(tmpdir(), "reax-slices-"));
  const home = join(ws, "home");
  try {
    await body(async (op, b, args = {}) => {
      writeFileSync(join(ws, "target.o"), b);
      return (await runOperation(op, { path: "target.o", ...args }, { workspace: ws, home })) as Result;
    });
  } finally {
    closePm(home);
    rmSync(ws, { recursive: true, force: true });
  }
}

/** A copy of one slice's bytes; `subtype` replaces the one in its header. */
function slice(arch: string, subtype?: number): Buffer {
  const k = KEYS.find((x) => x.arch === arch)!;
  const b = Buffer.from(FILE.subarray(k.offset, k.offset + k.size));
  if (subtype !== undefined) b.writeUInt32LE(subtype, 8);
  return b;
}

/** A universal file: each part with the CPU type and subtype that the file's table gives it, which are its header's
 * unless others are named. `wide`: the table has 64-bit offsets; with 32-bit ones a file of 20 slices or more reads
 * as a Java class. */
function universal(parts: { bytes: Buffer; cpu?: number; subtype?: number }[], wide = false): Buffer {
  const entry = wide ? 32 : 20;
  const table = Buffer.alloc(8 + parts.length * entry);
  table.writeUInt32BE(wide ? 0xcafebabf : 0xcafebabe, 0);
  table.writeUInt32BE(parts.length, 4);
  let at = Math.ceil(table.length / 16) * 16;
  const out: Buffer[] = [table, Buffer.alloc(at - table.length)];
  parts.forEach(({ bytes, cpu = bytes.readUInt32LE(4), subtype = bytes.readUInt32LE(8) }, i) => {
    const words = wide ? [cpu, subtype, 0, at, 0, bytes.length, 4, 0] : [cpu, subtype, at, bytes.length, 4];
    words.forEach((v, k) => {
      table.writeUInt32BE(v, 8 + i * entry + k * 4);
    });
    const padded = Math.ceil(bytes.length / 16) * 16;
    out.push(bytes, Buffer.alloc(padded - bytes.length));
    at += padded;
  });
  return Buffer.concat(out);
}
const joined = (...archs: string[]) => universal(archs.map((a) => ({ bytes: slice(a) })));

const byText = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const rows = (items: { name: string; addr: string | null }[]) => items.map((x) => `${x.addr} ${x.name}`).sort(byText);
const symbolsOf = (arch: string) => rows(KEYS.find((k) => k.arch === arch)!.nm);
const archs = (r: Result) => r.data.slices.map((s: Any) => s.arch);
/** Every operation whose answer names the slices of a file: the name of each. */
const NAMED: [string, (r: Result) => string[]][] = [
  ["inventory.native", archs],
  ["inventory.macho", archs],
  ["inventory.overview", archs],
  ["inventory.segments", archs],
  ["inventory.rust", archs],
  ["read.entropy", (r) => [...new Set<string>(r.data.sections.map((x: Any) => x.slice))]],
];
/** Every operation that takes `arch`, with what else it needs. */
const ASKED: [string, Any][] = [
  ["inventory.symbols", {}],
  ["inventory.procedures", {}],
  ["read.symbol", { name: "_reax_every" }],
  ["read.symbol", { address: "0x0" }],
  ["read.address", { address: "0x0" }],
];
/** The slice that every operation answers about when it is asked for `arch`: they must agree, and their text names it. */
async function found(run: Run, b: Uint8Array, arch: string): Promise<string> {
  const names = new Set<string>();
  for (const [op, args] of ASKED) {
    const r = await run(op, b, { ...args, arch });
    names.add(r.data.arch);
    assert.ok(r.text.startsWith(`target.o ${r.data.arch}: `), `${op}: ${r.text}`);
  }
  assert.equal(names.size, 1, `${arch}: ${[...names]}`);
  return [...names][0]!;
}
const refused = (names: string[]) => (e: unknown) =>
  isCoreError(e, "bad_request") &&
  (e.detail as Any).field === "arch" &&
  (e.detail as Any).why === `one of ${names.join(", ")}`;

test("[+RX-1/slice-names] a file with both kinds of x86_64 and of arm64 code has four slices of different names, the same ones in every operation, where LLVM says each is", async () => {
  assert.deepEqual(
    KEYS.map((k) => [k.arch, k.header.cpu, k.header.subtype]),
    [
      ["x86_64", "X86_64", "ALL"],
      ["x86_64h", "X86_64", "Haswell"],
      ["arm64", "ARM64", "ALL"],
      ["arm64e", "ARM64", "E"],
    ],
  );
  await withDir(async (run) => {
    for (const [op, names] of NAMED) {
      const r = await run(op, FILE);
      assert.deepEqual(names(r), NAMES, op);
    }
    const [macho, segments] = [await run("inventory.macho", FILE), await run("inventory.segments", FILE)];
    for (const r of [macho, segments])
      assert.deepEqual(
        r.data.slices.map((s: Any) => s.base),
        KEYS.map((k) => k.offset),
      );
    for (const [i, k] of KEYS.entries()) {
      const g = segments.data.slices[i];
      assert.deepEqual(
        g.sections.map(({ name, size, addr }: Any) => ({ name, size, addr })),
        k.sections,
      );
      assert.equal(macho.data.slices[i].header.filetype, k.header.filetype);
      for (const r of [macho, segments]) assert.match(r.text, new RegExp(`^${NAME[k.arch]}\\b.*:`, "m"));
    }
  });
});

test("[+RX-1/slice-names] each slice is found by every spelling of its name, and its symbols are those llvm-nm gives for it", async () => {
  const spellings: Record<string, string[]> = {
    x86_64: ["x86_64", "amd64", "x86-64", "x64", "X86_64"],
    x86_64h: ["x86_64h", "X86_64H"],
    arm64: ["aarch64", "arm64", "ARM64", " aarch64 "],
    arm64e: ["arm64e", "ARM64E"],
  };
  assert.deepEqual(
    OPERATIONS.flatMap((op) => (op.input.properties?.arch ? [op.name] : [])).sort(),
    [...new Set(ASKED.map(([op]) => op))].sort(),
    "every operation that takes `arch` is asked",
  );
  await withDir(async (run) => {
    for (const { arch, offset, size } of KEYS)
      for (const word of spellings[arch]!) {
        assert.equal(await found(run, FILE, word), NAME[arch], word);
        assert.deepEqual(
          rows((await run("inventory.symbols", FILE, { arch: word })).data.items),
          symbolsOf(arch),
          word,
        );
        const own = (await run("inventory.procedures", FILE, { arch: word, search: "_reax_only_" })).data.items;
        assert.deepEqual(
          rows(own),
          symbolsOf(arch).filter((x) => x.includes("_only_")),
        );
        // the variable's bytes in the file are the value this slice was compiled with
        const at = (await run("read.symbol", FILE, { arch: word, name: `_reax_data_${arch}` })).data.symbols[0];
        assert.ok(at.offset > offset && at.offset < offset + size, word);
        assert.equal(FILE.readUInt32LE(at.offset), VALUE[arch], word);
        assert.equal((await run("read.address", FILE, { arch: word, address: at.addr })).data.offset, at.offset, word);
      }
    // without `arch`, the first slice
    assert.equal((await run("inventory.symbols", FILE)).data.arch, "x86_64");
  });
});

test("[+RX-1/slice-names] a word for a kind the file does not have finds the other kind of the same architecture, and the answer names the slice it is about", async () => {
  await withDir(async (run) => {
    // what the programs of macOS 11 and later have
    const system = joined("x86_64", "arm64e");
    for (const word of ["arm64", "aarch64", "arm64e"]) assert.equal(await found(run, system, word), "arm64e", word);
    for (const word of ["x86_64", "amd64", "x86_64h"]) assert.equal(await found(run, system, word), "x86_64", word);
    for (const [only, words] of [
      ["arm64", ["arm64", "aarch64", "arm64e"]],
      ["arm64e", ["arm64", "aarch64", "arm64e"]],
      ["x86_64h", ["x86_64", "amd64", "x86_64h"]],
    ] as const)
      for (const word of words) assert.equal(await found(run, slice(only), word), NAME[only], `${word} in ${only}`);
    // the file has the kind that is asked for, but not first
    const order = joined("arm64e", "arm64", "x86_64h", "x86_64");
    for (const [word, name] of Object.entries({ ...NAME, aarch64: "aarch64", amd64: "x86_64" }))
      assert.equal(await found(run, order, word), name, word);
  });
});

/** Slices of 32-bit arm code that differ only in the version their header gives, by Apple's name for it, and in the
 * name of their one function. */
const VERSIONS = { armv6: 6, armv7: 9, armv7s: 11, armv7k: 12 };
const only = (arch: string) => `_only_${arch}`;
function arm32(arch: keyof typeof VERSIONS): Part {
  const symbols = [{ name: only(arch), type: 0xf, sect: 1, value: base(ARM32) + 0xf00n }];
  const bytes = buildMacho({ cpu: ARM32, symbols });
  bytes.writeUInt32LE(VERSIONS[arch], 8);
  return { bytes };
}
/** The words for a version of 32-bit arm code. */
const VERSION_WORDS = ["armv7", "armv7s", "armv7k", "armv7l", "armhf", "armeabi-v7a", "ARMv7", " armv7s "];
const namesIn = async (run: Run, b: Uint8Array, arch: string) =>
  (await run("inventory.symbols", b, { arch })).data.items.map((x: Any) => x.name);

test("[+RX-1/slice-names] a word for a version of 32-bit arm code, such as armv7s, finds the only slice of such code in a file", async () => {
  await withDir(async (run) => {
    const arm64 = { bytes: slice("arm64") };
    for (const [file, arch] of [
      [arm32("armv7").bytes, "armv7"],
      [arm32("armv6").bytes, "armv6"],
      [universal([arm32("armv7s"), arm64]), "armv7s"],
      [universal([{ bytes: slice("x86_64") }, arm64, arm32("armv7")]), "armv7"],
    ] as const)
      for (const word of [...VERSION_WORDS, "arm", "armnt"]) {
        assert.equal(await found(run, file, word), "arm", word);
        assert.deepEqual(await namesIn(run, file, word), [only(arch)], word);
      }
  });
});

test("[-RX-1/slice-names] where a file has several slices of 32-bit arm code, a word for a version of it is refused with the names of the slices, which find each", async () => {
  await withDir(async (run) => {
    for (const [first, second] of [
      ["armv7", "armv7s"],
      ["armv7s", "armv7"],
      ["armv6", "armv7"],
    ] as const) {
      const file = universal([arm32(first), arm32(second), { bytes: slice("arm64") }]);
      const names = ["arm", "arm#2", "aarch64"];
      for (const [op, args] of ASKED)
        for (const arch of [...VERSION_WORDS, "armv7#2", "armv7s#2", "armv7#1"])
          await assert.rejects(run(op, file, { ...args, arch }), refused(names), `${op} ${arch}`);
      for (const [word, name, arch] of [
        ["arm", "arm", first],
        ["ARM", "arm", first],
        ["armnt", "arm", first],
        ["arm#2", "arm#2", second],
        ["Arm#2", "arm#2", second],
      ] as const) {
        assert.equal(await found(run, file, word), name, word);
        assert.deepEqual(await namesIn(run, file, word), [only(arch)], word);
      }
      assert.equal(await found(run, file, "arm64"), "aarch64");
    }
  });
});

test("[+RX-1/slice-names] session.index stores each slice's own symbols, and search.symbols names the slice of each", async () => {
  await withDir(async (run) => {
    const indexed = await run("session.index", FILE);
    assert.equal(
      indexed.data.symbols,
      KEYS.reduce((n, k) => n + k.nm.length, 0),
    );
    const { items } = (await run("search.symbols", FILE)).data;
    for (const { arch } of KEYS)
      assert.deepEqual(rows(items.filter((x: Any) => x.arch === NAME[arch])), symbolsOf(arch), arch);
    const only = await run("search.symbols", FILE, { query: "_reax_only_" });
    assert.deepEqual(
      only.data.items.map((x: Any) => [x.arch, x.name]),
      KEYS.map((k) => [NAME[k.arch], `_reax_only_${k.arch}`]),
    );
    for (const k of KEYS) assert.match(only.text, new RegExp(` _reax_only_${k.arch}  \\[${NAME[k.arch]}\\]$`, "m"));
  });
});

test("[-RX-1/slice-names] a word that fits no slice is refused with the names of the file's slices", async () => {
  await withDir(async (run) => {
    for (const [op, args] of ASKED) {
      for (const arch of ["riscv64", "arm", "", "#", "aarch64#2", "arm64e#2", "arm64#1", "constructor", "__proto__"])
        await assert.rejects(run(op, FILE, { ...args, arch }), refused(NAMES), `${op} ${arch}`);
      await assert.rejects(run(op, slice("x86_64h"), { ...args, arch: "arm64" }), refused(["x86_64h"]), op);
    }
  });
});

test("[-RX-1/slice-names] the second slice with the subtype of an earlier one is named with its place, found by that name, and stored with its own symbols", async () => {
  await withDir(async (run) => {
    const plain = { bytes: slice("arm64") };
    // an arm64e slice whose header and table say plain arm64
    const again = { bytes: slice("arm64e", 0) };
    const file = universal([{ bytes: slice("x86_64") }, plain, again]);
    const names = ["x86_64", "aarch64", "aarch64#2"];
    for (const [op, own] of NAMED) assert.deepEqual(own(await run(op, file)), names, op);
    for (const [word, name, arch] of [
      ["aarch64", "aarch64", "arm64"],
      ["arm64", "aarch64", "arm64"],
      ["arm64e", "aarch64", "arm64"],
      ["aarch64#2", "aarch64#2", "arm64e"],
      ["arm64#2", "aarch64#2", "arm64e"],
    ] as const) {
      assert.equal(await found(run, file, word), name, word);
      assert.deepEqual(rows((await run("inventory.symbols", file, { arch: word })).data.items), symbolsOf(arch), word);
    }
    await assert.rejects(run("inventory.symbols", file, { arch: "aarch64#3" }), refused(names));
    await run("session.index", file);
    const { items } = (await run("search.symbols", file, { query: "_reax_only_" })).data;
    assert.deepEqual(
      items.map((x: Any) => [x.arch, x.name]),
      [
        ["x86_64", "_reax_only_x86_64"],
        ["aarch64", "_reax_only_arm64"],
        ["aarch64#2", "_reax_only_arm64e"],
      ],
    );
    // what is said of one of them says of which
    const cut = [plain, again].map((x) => ({ ...x, bytes: Buffer.from(x.bytes) }));
    for (const x of cut) x.bytes.writeUInt32LE(0xffffff, 20);
    const { limitations } = await run("inventory.native", universal(cut));
    assert.deepEqual(
      limitations.map((l) => l.split(":")[0]),
      ["slice aarch64", "slice aarch64#2"],
    );
  });
});

test("[-RX-1/slice-names] 64 slices of one subtype have 64 names, and each is stored with its own symbols", async () => {
  await withDir(async (run) => {
    const parts = Array.from({ length: 64 }, (_, i) => {
      const bytes = slice("arm64e");
      const at = bytes.indexOf("_reax_only_arm64e");
      bytes.write(`_reax_only_a${`${i}`.padStart(4, "0")}`, at, "latin1");
      return { bytes };
    });
    const file = universal(parts, true);
    const names = parts.map((_, i) => (i ? `arm64e#${i + 1}` : "arm64e"));
    for (const [op, own] of NAMED) assert.deepEqual(own(await run(op, file)), names, op);
    const only = (i: number) => `_reax_only_a${`${i}`.padStart(4, "0")}e`;
    for (const i of [0, 1, 62, 63]) {
      const { items } = (await run("inventory.symbols", file, { arch: names[i], search: "_only_" })).data;
      assert.deepEqual(
        items.map((x: Any) => x.name),
        [only(i)],
      );
    }
    await run("session.index", file);
    const { items } = (await run("search.symbols", file, { query: "_only_" })).data;
    assert.deepEqual(
      items.map((x: Any) => [x.arch, x.name]),
      names.map((n, i) => [n, only(i)]),
    );
  });
});

test("[-RX-1/slice-names] a slice is named by its own header, without the flags of the subtype, and by the file's table only when it cannot be read", async () => {
  await withDir(async (run) => {
    const named = async (b: Buffer, want: string[], what: string) => {
      for (const [op, names] of NAMED.slice(0, 4)) assert.deepEqual(names(await run(op, b)), want, `${op}: ${what}`);
    };
    // the high byte holds flags: 0x80 is the ABI version of arm64e, and on x86_64 marks a 64-bit library
    for (const [arch, subtype, name] of [
      ["arm64e", 0x80000002, "arm64e"],
      ["arm64e", 0x81000002, "arm64e"],
      ["arm64", 0x80000000, "aarch64"],
      ["arm64", 1, "aarch64"],
      ["x86_64h", 0x80000008, "x86_64h"],
      ["x86_64", 0x80000003, "x86_64"],
      ["x86_64", 2, "x86_64"],
      ["arm64", 8, "aarch64"],
    ] as const) {
      await named(slice(arch, subtype), [name], `${arch} ${subtype}`);
      await named(universal([{ bytes: slice(arch, subtype) }]), [name], `universal ${arch} ${subtype}`);
    }
    // the table says something else than the headers
    const lies = universal([
      { bytes: slice("arm64e"), cpu: ARM, subtype: 0 },
      { bytes: slice("arm64"), cpu: ARM, subtype: 2 },
      { bytes: slice("x86_64h"), cpu: ARM, subtype: 2 },
    ]);
    await named(lies, ["arm64e", "aarch64", "x86_64h"], "a table that is wrong");
    // slices that end after the file does, and one without a header
    const whole = universal([
      { bytes: slice("x86_64h"), cpu: X86, subtype: 0x80000008 },
      { bytes: slice("arm64e"), cpu: ARM, subtype: 0x80000002 },
      { bytes: slice("arm64"), cpu: ARM, subtype: 0x80000002 },
    ]);
    const short = whole.subarray(0, whole.length - 800);
    for (const [op, names] of NAMED.slice(0, 4)) {
      const r = await run(op, short);
      // inventory.macho lists only slices that have a header
      const listed = op === "inventory.macho" ? ["x86_64h", "arm64e"] : ["x86_64h", "arm64e", "arm64e#2"];
      assert.deepEqual(names(r), listed, op);
      assert.equal(r.coverage, "partial", op);
      assert.match(r.limitations.join("\n"), /arm64e#2: .*(runs past the end of the file|has no Mach-O header)/, op);
    }
    const r = await run("inventory.symbols", short, { arch: "arm64e#2" });
    assert.deepEqual([r.data.arch, r.data.page.total, r.coverage], ["arm64e#2", 0, "partial"]);
    const noHeader = Buffer.from(whole);
    noHeader.fill(0, noHeader.readUInt32BE(8 + 20 + 8), noHeader.readUInt32BE(8 + 20 + 8) + 4);
    assert.deepEqual(archs(await run("inventory.native", noHeader)), ["x86_64h", "arm64e", "aarch64"]);
  });
});

/** Two programs in one file, each with one function of its own; asked for by name, an answer about either is complete. */
const PAIR = [X86_64, ARM64].map((cpu) => ({
  bytes: buildMacho({ cpu, symbols: [{ name: `_only_${cpu}`, type: 0xf, sect: 1, value: base(cpu) + 0xf00n }] }),
})) as [Part, Part];
const lookedAt = (r: Result) => r.limitations.filter((x) => x.includes("was looked at"));

test("[+RX-1/slice-names] [+rea.tool/list_names] [+rea.tool/list_procedures] [+rea.tool/address_name] asked without `arch`, an answer about the first of several slices is partial and names the others; asked with it, or about a file with one slice, it is as it was", async () => {
  const others = "only the x86_64 slice was looked at; the file also has aarch64: name one with arch";
  const at = `0x${(base(X86_64) + 0xf00n).toString(16)}`;
  await withDir(async (run) => {
    const file = universal(PAIR);
    for (const [op, args] of [
      ["inventory.symbols", {}],
      ["inventory.procedures", {}],
      ["read.symbol", { name: `_only_${X86_64}` }],
      ["read.symbol", { address: at }],
      ["read.address", { address: at }],
    ] as [string, Any][]) {
      const named = await run(op, file, { ...args, arch: "x86_64" });
      assert.deepEqual([named.data.arch, named.coverage, lookedAt(named)], ["x86_64", "complete", []], op);
      const first = await run(op, file, args);
      assert.deepEqual([first.data, first.text], [named.data, named.text], op);
      assert.deepEqual([first.coverage, first.limitations], ["partial", [others, ...named.limitations]], op);
      for (const one of [PAIR[0].bytes, universal([PAIR[0]])]) {
        const alone = await run(op, one, args);
        assert.deepEqual([alone.coverage, alone.limitations], ["complete", named.limitations], op);
      }
    }
    // a function that only the second slice has is not found without `arch`, and the answer says where it did not look
    const name = `_only_${ARM64}`;
    const missed = await run("read.symbol", file, { name });
    assert.deepEqual([missed.data.found, missed.coverage, lookedAt(missed)], [false, "partial", [others]]);
    assert.equal((await run("read.symbol", file, { name, arch: "arm64" })).data.found, true);
  });
});

test("[+RX-1/slice-names] [+rea.tool/address_to_file_offset] without `arch` a file offset is looked up in the slice that loads it, and nothing is said of the others", async () => {
  await withDir(async (run) => {
    for (const { arch, offset, size, nm } of KEYS) {
      // the slice's variable: where its value is last, after the code that returns it, and where llvm-nm says it is
      const at = FILE.lastIndexOf(words(VALUE[arch]!), offset + size - 4);
      assert.ok(at > offset && at < offset + size, arch);
      const r = await run("read.address", FILE, { offset: at });
      assert.deepEqual([r.data.arch, r.data.offset], [NAME[arch], at]);
      assert.equal(BigInt(r.data.address), BigInt(nm.find((x) => x.name === `_reax_data_${arch}`)!.addr), arch);
      assert.deepEqual(r, await run("read.address", FILE, { offset: at, arch }), arch);
      assert.deepEqual(lookedAt(r), []);
    }
  });
});

test("[-RX-1/slice-names] [-rea.tool/address_to_file_offset] an offset that no slice loads is answered by the first with the limitation, and one slice does not answer for bytes of another that its segment claims", async () => {
  const others = "only the x86_64 slice was looked at; the file also has aarch64: name one with arch";
  await withDir(async (run) => {
    const file = universal(PAIR);
    const starts = [16, 36].map((i) => file.readUInt32BE(i)) as [number, number];
    for (const offset of [0, starts[1] - 1, file.length + 100]) {
      const r = await run("read.address", file, { offset });
      assert.deepEqual([r.data.arch, r.data.address, r.coverage, r.limitations], ["x86_64", null, "partial", [others]]);
      assert.equal(r.data.why, "no segment loads this offset");
      const named = await run("read.address", file, { offset, arch: "x86_64" });
      assert.deepEqual([named.data, named.coverage, named.limitations], [r.data, "complete", []]);
    }
    // the first slice's segment says that it goes on over the second one
    const long = Buffer.from(file);
    long.writeBigUInt64LE(0x10000n, long.indexOf("__TEXT", starts[0]) + 24);
    long.writeBigUInt64LE(0x10000n, long.indexOf("__TEXT", starts[0]) + 40);
    // an empty slice at the start of the second one
    const empty = universal([{ bytes: Buffer.alloc(0), cpu: X86, subtype: 3 }, PAIR[1]]);
    for (const [b, at] of [
      [long, starts[1]],
      [empty, empty.readUInt32BE(36)],
    ] as const) {
      const r = await run("read.address", b, { offset: at + 0xf00 });
      assert.deepEqual(
        [r.data.arch, BigInt(r.data.address), r.coverage],
        ["aarch64", base(ARM64) + 0xf00n, "complete"],
      );
    }
  });
});

test("[-RX-1/slice-names] [-rea.tool/list_names] of more than 8 other slices 8 are named and the rest counted", async () => {
  await withDir(async (run) => {
    for (const [n, more] of [
      [9, ""],
      [10, ", and 1 more"],
      [64, ", and 55 more"],
    ] as const) {
      const named = Array.from({ length: 8 }, (_, i) => `arm64e#${i + 2}`).join(", ");
      const want = `only the arm64e slice was looked at; the file also has ${named}${more}: name one with arch`;
      const r = await run(
        "inventory.symbols",
        universal(
          Array.from({ length: n }, () => ({ bytes: slice("arm64e") })),
          true,
        ),
      );
      assert.deepEqual([r.coverage, lookedAt(r)], ["partial", [want]]);
    }
  });
});

/** The operations that put the notes about every slice of a file into one list. */
const MERGED = ["inventory.overview", "session.index"];
/** How many notes a list stands for: those it shows, and those its last line counts. */
const counted = (notes: string[]) =>
  notes.reduce((n, x) => n + Number(/^(\d+) more limitations are not shown$/.exec(x)?.[1] ?? 1), 0);

test("[+RX-1/slice-names] a note about one of several slices names it, so equal notes about two slices are two, and a file with one slice has them as they are", async () => {
  await withDir(async (run) => {
    // as many debugger entries in each slice of a program, as the linker leaves them
    const { symbols } = SYNTH_MACHO["only-stabs"]!;
    const said = `${symbols!.length} debugger entries (stabs) of the symbol table are not listed`;
    const [intel, arm] = [X86_64, ARM64].map((cpu) => ({ bytes: buildMacho({ cpu, symbols }) })) as [Part, Part];
    const own = (await run("inventory.symbols", intel.bytes)).limitations;
    assert.deepEqual([own.length, own[0]], [2, said]);
    const both = ["x86_64", "aarch64"].flatMap((arch) => own.map((x) => `${arch}: ${x}`));
    for (const op of MERGED) {
      const r = await run(op, universal([intel, arm]));
      assert.deepEqual([r.coverage, r.limitations], ["complete", both], op);
      for (const one of [intel.bytes, universal([intel])]) {
        const alone = await run(op, one);
        assert.deepEqual([alone.coverage, alone.limitations], ["complete", own], op);
      }
    }
    // an answer about one slice says which in `arch`
    const picked = await run("inventory.symbols", universal([intel, arm]), { arch: "arm64" });
    assert.deepEqual([picked.data.arch, picked.limitations], ["aarch64", own]);
  });
});

test("[-RX-1/slice-names] of the notes about several slices 50 are shown and the others counted, with those that a slice's own list does not show", async () => {
  await withDir(async (run) => {
    // 60 segments that say they have a section and hold none: a note each, and a slice's list shows 50
    const segment = (i: number) => {
      const name = Buffer.from(`S${i}`.padEnd(16, "\0"), "latin1");
      return command(0x19, name, Buffer.alloc(32), words(0, 0, 1, 0));
    };
    const bad = [X86_64, ARM64].map((cpu) => ({
      bytes: buildMacho({ cpu, commands: Array.from({ length: 60 }, (_, i) => segment(i)) }),
    }));
    const small = { bytes: buildMacho({ cpu: ARM64, symbols: SYNTH_MACHO["only-stabs"]!.symbols! }) };
    for (const [parts, each, coverage] of [
      [bad, 62, "partial"], // the 60, no symbol table, and no function starts
      [Array.from({ length: 64 }, () => small), 2, "complete"],
    ] as const) {
      const file = universal([...parts], true);
      const one = await run("inventory.symbols", file, { arch: parts === bad ? "x86_64" : "arm64" });
      assert.deepEqual([counted(one.limitations), one.coverage], [each, coverage]);
      // without `arch` it also says that the other slices were not looked at
      const first = await run("inventory.symbols", file);
      assert.deepEqual([counted(first.limitations), first.coverage], [each + 1, "partial"]);
      assert.match(
        first.limitations[0]!,
        /^only the \S+ slice was looked at; the file also has aarch64.*: name one with arch$/,
      );
      const { limitations, coverage: whole } = await run("session.index", file);
      const hidden = parts.length * each - 50;
      assert.deepEqual(
        [limitations.length, limitations.at(-1), whole],
        [51, `${hidden} more limitations are not shown`, coverage],
      );
      const names = archs(await run("inventory.segments", file));
      for (const x of limitations.slice(0, 50)) assert.ok(names.includes(x.split(": ")[0]), x);
      // the overview has them, and what inventory.native could not read
      const more = coverage === "partial" ? counted((await run("inventory.native", file)).limitations) : 0;
      assert.equal(counted((await run("inventory.overview", file)).limitations), parts.length * each + more);
    }
  });
});

type Part = { bytes: Buffer; cpu?: number; subtype?: number };
/** An ar archive with one member, as a static library has it. */
function archive(member: Buffer): Buffer {
  const head = ["a.o/".padEnd(16), "0".padEnd(12), "0".padEnd(6), "0".padEnd(6), "644".padEnd(8)].join("");
  const padded = member.length % 2 ? Buffer.concat([member, Buffer.from("\n")]) : member;
  return Buffer.concat([Buffer.from(`!<arch>\n${head}${`${member.length}`.padEnd(10)}\`\n`, "latin1"), padded]);
}

test("[-RX-1/slice-names] a slice that is no Mach-O file is not read, and each answer about it has one note that says so", async () => {
  const other = (what = "") => `the slice is not a Mach-O file${what}; it is not read`;
  const library = other(" (a static library)");
  await withDir(async (run) => {
    const [x86, arm] = [
      { cpu: X86, subtype: 3 },
      { cpu: ARM, subtype: 0 },
    ];
    for (const [what, first, second, note] of [
      ["static libraries", archive(slice("x86_64")), archive(slice("arm64")), library],
      ["libraries without a member", Buffer.from("!<arch>\n"), Buffer.from("!<arch>\n"), library],
      ["a cut start of a library", Buffer.from("!<arch>"), Buffer.from("!<arch>"), other()],
      ["ELF files", Buffer.from("\x7fELF".padEnd(64, "\0")), Buffer.from("\x7fELF".padEnd(64, "\0")), other()],
      ["three bytes", Buffer.from([0xcf, 0xfa, 0xed]), Buffer.from([0xcf, 0xfa, 0xed]), other()],
      ["nothing", Buffer.alloc(0), Buffer.alloc(0), other()],
    ] as const) {
      const file = universal([
        { bytes: first, ...x86 },
        { bytes: second, ...arm },
      ]);
      const both = [`x86_64: ${note}`, `aarch64: ${note}`];
      for (const op of [...MERGED, "inventory.native", "inventory.segments", "inventory.rust", "read.entropy"]) {
        const r = await run(op, file);
        assert.deepEqual([r.coverage, r.limitations], ["partial", both], `${op}: ${what}`);
      }
      for (const [op, args] of ASKED)
        for (const arch of ["x86_64", "arm64"]) {
          const r = await run(op, file, { ...args, arch });
          assert.deepEqual([r.coverage, r.limitations], ["partial", [note]], `${op} ${arch}: ${what}`);
        }
      const go = await run("inventory.go", file);
      assert.deepEqual([go.coverage, go.limitations[0]], ["partial", note], what);
      const macho = await run("inventory.macho", file);
      assert.match(
        macho.limitations.join("\n"),
        /^x86_64: .* has no Mach-O header .*\naarch64: .* has no Mach-O header/,
      );
      // the only slice of a file has no name in front, as in every other note
      const one = await run("inventory.overview", universal([{ bytes: second, ...arm }]));
      assert.deepEqual([one.coverage, one.limitations], ["partial", [note]], what);
    }
    // a library beside a program's slice: that one is read as it is alone
    const mixed = universal([{ bytes: slice("x86_64") }, { bytes: archive(slice("arm64")), ...arm }]);
    const alone = (await run("inventory.overview", slice("x86_64"))).limitations;
    const beside = await run("inventory.overview", mixed);
    assert.deepEqual(
      [beside.coverage, beside.limitations.sort()],
      ["partial", [`aarch64: ${library}`, ...alone.map((x) => `x86_64: ${x}`)].sort()],
    );
    assert.deepEqual(rows((await run("inventory.symbols", mixed)).data.items), symbolsOf("x86_64"));
    // a Mach-O file starts with one of four numbers, by its word size and byte order
    for (const bits of [32, 64] as const)
      for (const le of [true, false]) {
        const file = universal([{ bytes: Buffer.from(makeMachO({ bits, le })), ...x86 }]);
        const r = await run("inventory.segments", file);
        assert.deepEqual([r.coverage, r.limitations], ["complete", []], `${bits} bits, ${le}`);
        const { links } = (await run("inventory.native", file)).data.slices[0];
        assert.deepEqual(links, ["/usr/lib/libSystem.B.dylib"], `${bits} bits, ${le}`);
      }
  });
});
