// Names that only the exports trie of a Mach-O file has: the operations that list its symbol table say how many there are
// and where to look. The numbers for the committed programs are those of llvm-objdump 18 --macho --exports-trie and
// llvm-nm 18. The other tries are written here, node by node, as mach-o/loader.h describes them.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { isCoreError } from "@re4exa/core/errors";
import { ARM64, base, buildMacho, command, type SynthSymbol, words, X86, X86_64 } from "../scripts/macho-synth.ts";
import { runOperation } from "../src/ops/registry.ts";
import { SLOW } from "./slow.ts";

const EXTRA = join(import.meta.dirname, "..", "fixtures", "extra");
// biome-ignore lint/suspicious/noExplicitAny: a result read in many shapes
type Any = any;

let ws: string;
before(() => {
  ws = mkdtempSync(join(tmpdir(), "reax-exports-"));
});
after(() => rmSync(ws, { recursive: true, force: true }));
const ask = (op: string, b: Uint8Array, args: Any = {}): Promise<Any> => {
  writeFileSync(join(ws, "target"), b);
  return runOperation(op, { path: "target", ...args }, { workspace: ws });
};

const said = (n: number) =>
  `${n} exported names are only in the exports trie and are not listed here: inventory.native lists exported names, up to 5000 with limit`;
const CUT = "the exports trie was not read to its end, so names that only it has may be missing here";
const ofTrie = (r: Any): string[] => r.limitations.filter((x: string) => x.includes("exports trie"));
/** The operations that read a file's symbol table, with what each needs. */
const READERS: [string, Any][] = [
  ["inventory.symbols", {}],
  ["inventory.procedures", {}],
  ["read.symbol", { name: "_main" }],
  ["read.symbol", { address: "0x0" }],
  ["inventory.overview", {}],
];

/** A number of up to 28 bits as four bytes of LEB128. */
const uleb = (v: number) => [v | 0x80, (v >> 7) | 0x80, (v >> 14) | 0x80, (v >> 21) & 0x7f].map((x) => x & 0xff);
const text = (s: string | Buffer) => (typeof s === "string" ? Buffer.from(s) : s);
type Edge = [label: string | Buffer, to: number];
/** A trie: for each node whether a name ends there, and its edges, each to the node of that number. */
function trie(...nodes: [ends: boolean, ...Edge[]][]): Buffer {
  const starts: number[] = [];
  let at = 0;
  for (const [ends, ...edges] of nodes) {
    starts.push(at);
    at += (ends ? 4 : 2) + edges.reduce((n, [label]) => n + text(label).length + 5, 0);
  }
  return Buffer.concat(
    nodes.flatMap(([ends, ...edges]) => [
      Buffer.from([...(ends ? [2, 0, 0] : [0]), edges.length]), // the flags and the address, both 0
      ...edges.flatMap(([label, to]) => [text(label), Buffer.from([0, ...uleb(starts[to] ?? to)])]),
    ]),
  );
}
/** One node for each name, all below the first. */
const flat = (...names: (string | Buffer)[]) =>
  trie([false, ...names.map((x, i): Edge => [x, i + 1])], ...names.map((): [boolean] => [true]));

/** Where a command says that the trie is: LC_DYLD_EXPORTS_TRIE, and LC_DYLD_INFO and LC_DYLD_INFO_ONLY. */
const own = (at: number, size: number) => command(0x80000033, words(at, size));
const info = (cmd: number) => (at: number, size: number) => command(cmd, words(0, 0, 0, 0, 0, 0, 0, 0, at, size));
/** A program with these symbols, and this trie after them. buildMacho takes one byte for a character, so the one letter
 * of two bytes in a name here is written afterwards. */
function program(exported: Buffer, given: SynthSymbol[], cpu = ARM64, place = [own]): Buffer {
  const symbols = given.map((x) => ({ ...x, name: x.name.replaceAll("\u00ef", "##") }));
  const at = buildMacho({ cpu, symbols }).length;
  const b = buildMacho({ cpu, symbols, commands: place.map((x) => x(at, exported.length)) });
  for (let i = b.indexOf("##"); i >= 0; i = b.indexOf("##")) b.write("\u00ef", i);
  return Buffer.concat([b, exported]);
}
const defined = (name: string): SynthSymbol => ({ name, type: 0xf, sect: 1, value: base(ARM64) + 0xf00n });

test("[+RX-1/macho-honest] [+rea.tool/list_names] [+rea.tool/list_procedures] what lists the symbol table of a program that was published with a part of it says how many exported names it lacks, as LLVM counts them, and that inventory.native lists such names", async () => {
  for (const [f, exported, only] of [
    ["rust-deps-aarch64-apple-darwin", 285, 284],
    ["binds-chained-aarch64-macos", 7, 6],
    ["binds-x86_64-macos", 9, 8],
  ] as const) {
    const b = readFileSync(join(EXTRA, f));
    for (const [op, args] of READERS) {
      const r = await ask(op, b, args);
      assert.deepEqual([r.coverage, ofTrie(r)], ["partial", [said(only)]], `${op} ${f}`);
    }
    const listed = new Set((await ask("inventory.symbols", b, { limit: 10000 })).data.items.map((x: Any) => x.name));
    const { names } = (await ask("inventory.native", b, { limit: 5000 })).data.slices[0].exports;
    const left = names.filter((x: string) => !listed.has(x));
    assert.deepEqual([names.length, left.length], [exported, only], f);
    // a search for a name that only the trie has finds nothing, and says that there are such names
    for (const op of ["inventory.symbols", "inventory.procedures"]) {
      const r = await ask(op, b, { search: left[0] });
      assert.deepEqual([r.data.page.total, r.coverage, ofTrie(r)], [0, "partial", [said(only)]], `${op} ${left[0]}`);
    }
  }
});

test("[+RX-1/macho-honest] [-rea.tool/list_names] [-rea.tool/list_procedures] nothing is said when the symbol table has every name of the trie, byte for byte as the trie spells it", async () => {
  const main = defined("_main");
  const i = "_na\u00efve";
  const [head, tail] = [Buffer.from(i).subarray(0, 4), Buffer.from(i).subarray(4)]; // between the two bytes of one letter
  const split: [boolean, ...Edge[]][] = [[false, [head, 1]], [false, [tail, 2]], [true, ["_2", 3]], [true]];
  // a name is kept to 4,096 bytes: of the letter that has the last one and the next, nothing
  const long = `_${"x".repeat(4094)}\u00efy`;
  for (const [what, exported, symbols, only] of [
    ["the same names", flat("_main", "_b"), [main, defined("_b"), defined("_c")], 0],
    ["one more", flat("_main", "_b"), [main], 1],
    ["no name in common", flat("_main", "_b"), [defined("_a")], 2],
    ["no underscore", flat("main"), [main], 1],
    ["the start of a name", flat("_mai", "_main2"), [main], 2],
    ["a name taken from a library and exported again", flat("_main"), [{ name: "_main", type: 1 }], 0],
    ["a debugger entry, which is not listed", flat("_main"), [{ ...main, type: 0x24 }, defined("_b")], 1],
    ["names in parts", trie(...split), [defined(i), defined(`${i}_2`)], 0],
    ["names in parts, one more", trie(...split), [defined(i)], 1],
    ["a name of 4,099 bytes", flat(long), [defined(long)], 0],
    ["another one, and one that is as long", flat(long, `_${"y".repeat(4095)}`), [defined(long)], 1],
    ["no trie", Buffer.alloc(0), [main], 0],
  ] as [string, Buffer, SynthSymbol[], number][])
    for (const place of [own, info(0x22), info(0x80000022)])
      for (const cpu of [ARM64, X86]) {
        const b = program(exported, cpu === X86 ? symbols.map((x) => ({ ...x, value: 0n })) : symbols, cpu, [place]);
        const r = await ask("inventory.symbols", b);
        assert.deepEqual(ofTrie(r), only ? [said(only)] : [], what);
        const cut = symbols.some((x) => x.name === long);
        assert.equal(r.coverage, only || cut ? "partial" : "complete", `${what}: ${r.limitations}`);
      }
  // without a symbol table every name is only in the trie; this header has the other byte order
  const names = flat("_main", "_b");
  const words32 = [0xfeedface, 18, 0, 6, 1, 48, 0, 0x80000022, 48, 0, 0, 0, 0, 0, 0, 0, 0, 76, names.length];
  const ppc = Buffer.concat([words(...words32).swap32(), names]);
  const r = await ask("inventory.symbols", ppc);
  assert.deepEqual([r.data.arch, r.coverage, r.limitations], ["ppc", "partial", [said(2), "no LC_SYMTAB"]]);
});

/** A universal file, whose table has 64-bit offsets, with these parts. */
function universal(parts: Buffer[]): Buffer {
  const table = Buffer.alloc(8 + parts.length * 32);
  table.writeUInt32BE(0xcafebabf, 0);
  table.writeUInt32BE(parts.length, 4);
  let at = table.length;
  parts.forEach((b, i) => {
    [b.readUInt32LE(4), b.readUInt32LE(8), 0, at, 0, b.length].forEach((v, k) => {
      table.writeUInt32BE(v, 8 + i * 32 + k * 4);
    });
    at += b.length;
  });
  return Buffer.concat([table, ...parts]);
}

test("[+RX-1/macho-honest] each slice of a universal file is compared with its own trie", async () => {
  const whole = program(flat("_main"), [defined("_main")], X86_64);
  const less = program(flat("_main", "_b", "_c"), [defined("_main")]);
  const file = universal([whole, less]);
  const [intel, arm] = [
    await ask("inventory.symbols", file, { arch: "x86_64" }),
    await ask("inventory.symbols", file, { arch: "arm64" }),
  ];
  assert.deepEqual([intel.coverage, ofTrie(intel)], ["complete", []]);
  assert.deepEqual([arm.coverage, ofTrie(arm)], ["partial", [said(2)]]);
  assert.deepEqual(ofTrie(await ask("inventory.overview", file)), [`aarch64: ${said(2)}`]);
});

const refused = (b: Buffer): Promise<boolean> =>
  ask("inventory.native", b).then(
    () => false,
    (e) => isCoreError(e, "probe_failed") && /bad ULEB128 in the exports trie/.test(JSON.stringify(e.detail)),
  );

test("[-RX-1/macho-honest] [-rea.tool/list_names] [-rea.tool/list_procedures] a trie that cannot be walked to its end makes the answer partial and says so, never an error and never a number", async () => {
  const [main, b] = [defined("_main"), defined("_b")];
  const good = flat("_main", "_b");
  const at = buildMacho({ cpu: ARM64, symbols: [main, b] }).length;
  const cases: [string, Buffer, ((at: number, size: number) => Buffer)[]?][] = [
    ["a node that leads to itself", trie([false, ["_main", 0]])],
    ["a node that leads back", trie([false, ["_main", 1]], [true, ["_b", 0]])],
    ["two edges to one node", trie([false, ["_main", 1], ["_b", 1]], [true])],
    ["a node past the end", trie([false, ["_main", 1], ["_b", 1 << 20]], [true])],
    ["a node at the end", trie([false, ["_main", 1], ["_b", 28]], [true])],
    ["a label without its end", Buffer.concat([Buffer.from([0, 1]), Buffer.from("_main")])],
    ["a label without a node", Buffer.concat([Buffer.from([0, 1]), Buffer.from("_main\0")])],
    ["a number without its end", Buffer.concat([Buffer.from([0, 1]), Buffer.from("_main\0"), Buffer.alloc(9, 0x80)])],
    ["a number of eleven bytes", Buffer.from([...Array(10).fill(0x80), 0, 0])],
    ["a name with more said of it than there are bytes", Buffer.from([100, 0, 0])],
    ["a node without its number of edges", Buffer.from([0])],
    ["fewer edges than their number", Buffer.from([0, 3, 0x5f, 0, 5, 0, 0])],
    ["a trie that ends after the file", good, [(o, size) => own(o, size + 1)]],
    ["a trie that starts after the file", good, [(_, size) => own(0xfffffff0, size)]],
    ["a command too short to say where the trie is", good, [(o) => command(0x80000033, words(o))]],
    ["LC_DYLD_INFO_ONLY with half its fields", good, [() => command(0x80000022, words(0, 0, 0, 0))]],
    ["two tries", good, [own, info(0x80000022)]],
  ];
  // cut anywhere, it is not whole
  for (let n = 1; n < good.length; n++) cases.push([`${n} of ${good.length} bytes`, good.subarray(0, n)]);
  for (const [what, exported, place] of cases)
    for (const [op, args] of READERS) {
      const file = program(exported, [main, b], ARM64, place);
      // the overview also takes the exports from core's reader, which refuses a file with a number that has no end
      if (op === "inventory.overview" && (await refused(file))) continue;
      const r = await ask(op, file, args);
      assert.deepEqual([r.coverage, r.limitations.includes(CUT)], ["partial", true], `${op}: ${what}`);
      assert.ok(!r.limitations.some((x: string) => x.includes("exported names are only")), `${op}: ${what}`);
    }
  const r = await ask("inventory.symbols", program(good, [main, b]));
  assert.deepEqual([r.coverage, ofTrie(r), r.data.page.total], ["complete", [], 2], `whole, at ${at}`);
  // the last command, too short for the size of the trie: the zeros that follow it are not its own
  for (const short of [
    [0x80000033, 12, 64],
    [0x80000022, 44, 0, 0, 0, 0, 0, 0, 0, 0, 64],
  ]) {
    const file = Buffer.concat([words(0xfeedface, X86, 3, 6, 1, short.length * 4, 0, ...short), Buffer.alloc(64)]);
    const r = await ask("inventory.symbols", file);
    assert.deepEqual([r.coverage, ofTrie(r)], ["partial", [CUT]], `${short}`);
  }
});

/** A chain of `n` nodes, each with an edge of one byte to the next: a name ends at the last, or at every one. */
function chain(n: number, every: boolean): Buffer {
  const size = every ? 10 : 8;
  const b = Buffer.alloc(n * size);
  for (let i = 0; i < n - 1; i++) b.set([...(every ? [2, 0, 0] : [0]), 1, 0x61, 0, ...uleb((i + 1) * size)], i * size);
  b[(n - 1) * size] = 2;
  return b;
}

test("[-RX-1/macho-honest] [-rea.tool/list_names] a trie of 16 MB, 64 slices with one each, and labels that lie in each other are read in bounded time", async () => {
  const symbols = [defined("_main")];
  // 255 edges into 16 MB of ones: a node starts at every one of them, with one edge whose label has all that follow
  const edges = Array.from({ length: 255 }, (_, i) => [i + 1, 0, ...uleb(2 + 255 * 6 + i)]);
  const inside = Buffer.concat([
    Buffer.from([0, 255, ...edges.flat()]),
    Buffer.alloc(16 << 20, 1),
    Buffer.from([0, 0]),
  ]);
  // a name of 4,000 bytes, and below it one more for every 10 bytes and one at the end
  const wide = (bytes: number) => {
    const fans = Math.floor(bytes / (2 + 255 * 10));
    const nodes: [boolean, ...Edge[]][] = [[false, ["p".repeat(4000), 1]], [false]];
    for (let i = 0; i < fans; i++) {
      const edges = Array.from({ length: 254 }, (_, k): Edge => [Buffer.from([k + 1]), nodes.length + k]);
      nodes[nodes.length - 1]!.push(...edges);
      for (let k = 0; k < 254; k++) nodes.push([true]);
      nodes.push([false]);
      nodes.at(-2 - 254)!.push(["\u00ff", nodes.length - 1]);
    }
    nodes.at(-1)![0] = true;
    return trie(...nodes);
  };
  const slice = program(wide(100_000), symbols);
  // 763 names of 3 MB: within the bound of a file of their own, not within the part of it that one of 64 slices has
  const names = program(wide(10_000), symbols);
  for (const [what, file, want] of [
    ["one name at the end of a chain", program(chain(2 << 20, false), symbols), said(1)],
    ["a name at every node of a chain", program(chain(1.6e6, true), symbols), CUT],
    ["labels that lie in each other", program(inside, symbols), CUT],
    ["64 slices", universal(Array.from({ length: 64 }, () => slice)), CUT],
    ["one slice", names, said(763)],
    ["64 slices that share the bound", universal(Array.from({ length: 64 }, () => names)), CUT],
  ] as const) {
    const start = process.cpuUsage();
    const r = await ask("inventory.symbols", file, { arch: "arm64" });
    const { user, system } = process.cpuUsage(start);
    assert.deepEqual([r.coverage, ofTrie(r)], ["partial", [want]], what);
    assert.ok((user + system) / 1e6 < 10 * SLOW, `${what}: ${(user + system) / 1e6} s of processor time`);
  }
  // slices that lie in each other are refused, so none shares its trie with another
  const table = universal(Array.from({ length: 64 }, () => Buffer.from(slice)));
  for (let i = 1; i < 64; i++) table.copy(table, 8 + i * 32 + 8, 16, 32);
  await assert.rejects(
    ask("inventory.symbols", table),
    (e) => isCoreError(e, "bad_request") && /overlap/.test(JSON.stringify(e.detail)),
  );
});
