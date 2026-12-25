// A value of the wrong type in a document the target supplies is said, never swapped for a default in
// silence: cargo-auditable's package list (inventory.rust), and the headers of safetensors and GGUF
// files (inventory.model). So are a tensor type that is not known and bytes that no tensor has. What
// each format allows was asked of its own library, run apart from reax:
// auditable-serde 0.9.0 (0.4.0 for features, which later versions do not have), safetensors 0.8.0, and
// for GGUF its specification and the gguf package 0.19.0. The tests build their own bytes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { runOperation } from "../src/ops/registry.ts";
import { members, NAME_CAP, repeatsName } from "../src/readers/limits.ts";
import { ggufInfo, LIMITS, safetensorsInfo } from "../src/readers/model.ts";
import { parseDeps } from "../src/readers/rust.ts";
import { SLOW } from "./slow.ts";

// biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
type Any = any;
type Result = { data: Any; coverage: string; limitations: string[] };

/** Runs an operation on given bytes, in a temporary directory. */
async function run(op: string, b: Uint8Array): Promise<Result> {
  const ws = mkdtempSync(join(tmpdir(), "reax-fields-"));
  try {
    writeFileSync(join(ws, "target.bin"), b);
    return (await runOperation(op, { path: "target.bin" }, { workspace: ws, home: join(ws, "home") })) as Result;
  } finally {
    rmSync(ws, { recursive: true, force: true });
  }
}

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n);
  return b;
};
const u64 = (n: number) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(n));
  return b;
};

/** An ELF64 file with one section, .dep-v0, that holds `doc` as cargo-auditable stores it. */
function rustFile(doc: string): Buffer {
  const names = Buffer.from("\0.dep-v0\0.shstrtab\0");
  const data = deflateSync(doc);
  const b = Buffer.alloc(64 + 3 * 64);
  b.write("\x7fELF", 0, "latin1");
  b.set([2, 1, 1], 4);
  b.writeUInt16LE(2, 16);
  b.writeUInt16LE(62, 18);
  b.writeBigUInt64LE(64n, 40);
  b.writeUInt16LE(64, 58);
  b.writeUInt16LE(3, 60);
  b.writeUInt16LE(2, 62);
  const section = (i: number, name: number, type: number, offset: number, size: number) => {
    b.writeUInt32LE(name, 64 + i * 64);
    b.writeUInt32LE(type, 64 + i * 64 + 4);
    b.writeBigUInt64LE(BigInt(offset), 64 + i * 64 + 24);
    b.writeBigUInt64LE(BigInt(size), 64 + i * 64 + 32);
  };
  section(1, 1, 1, b.length, data.length);
  section(2, 9, 3, b.length + data.length, names.length);
  return Buffer.concat([b, data, names]);
}

/** A safetensors file: the header's length, the header, and `data` bytes of tensors. */
const tensorFile = (header: string, data = 0) => {
  const json = Buffer.from(header);
  return Buffer.concat([u64(json.length), json, Buffer.alloc(data)]);
};

const text = (s: string) => Buffer.concat([u64(Buffer.byteLength(s)), Buffer.from(s)]);
const UINT32 = 4;
const BOOL = 7;
const STRING = 8;
const ARRAY = 9;
const UINT64 = 10;
type Entry = [key: string, type: number, value: Buffer];
/** A little-endian GGUF file with these metadata entries and tensor records, and 256 bytes after them. */
const ggufFile = (entries: Entry[], version = 3, tensors: Buffer[] = []) =>
  Buffer.concat([
    Buffer.from("GGUF"),
    u32(version),
    u64(tensors.length),
    u64(entries.length),
    ...entries.map(([key, type, value]) => Buffer.concat([text(key), u32(type), value])),
    ...tensors,
    Buffer.alloc(256),
  ]);
/** The record of one tensor in a GGUF file. */
const record = (name: string, dims: number[], type: number, offset = 0) =>
  Buffer.concat([text(name), u32(dims.length), ...dims.map(u64), u32(type), u64(offset)]);

const source = (b: Buffer) => ({
  size: b.length,
  read: (at: number, length: number) => new Uint8Array(b.subarray(at, at + length)),
});

const P = { name: "a", version: "1.0.0", source: "local" };
/** A document of two packages; the first has `extra` too. */
const doc = (extra: object, top: object = {}) =>
  JSON.stringify({ packages: [{ ...P, ...extra }, P], format: 1, ...top });
/** What reax shows for a package that gives only the required fields. */
const PLAIN = { ...P, kind: "runtime", features: [], root: false, dependencies: [] };
const shown = (x: Any) => ({
  name: x.name,
  version: x.version,
  source: x.source,
  kind: x.kind,
  features: x.features,
  root: x.root,
  dependencies: x.dependencies,
});

test("[+RX-1/document-fields] a package list whose fields have the schema's types is complete, and a field it leaves out has the schema's default", async () => {
  for (const [what, json, first, format] of [
    ["only the required fields", doc({}), {}, 1],
    ["no format version, which is version 0", JSON.stringify({ packages: [P, P] }), {}, 0],
    ["the largest format version", doc({}, { format: 4294967295 }), {}, 4294967295],
    ["the defaults written out", doc({ kind: "runtime", root: false, dependencies: [], features: [] }), {}, 1],
    [
      "every field",
      doc({ kind: "build", root: true, dependencies: [1], features: ["std"] }),
      { kind: "build", root: true, dependencies: [1], features: ["std"] },
      1,
    ],
    ["a field the schema does not have", doc({ other: { a: [1] } }), {}, 1],
  ] as [string, string, object, number][]) {
    const r = await run("inventory.rust", rustFile(json));
    assert.deepEqual([r.coverage, r.limitations], ["complete", []], what);
    assert.deepEqual(r.data.items.map(shown), [{ ...PLAIN, ...first }, PLAIN], what);
    assert.equal(r.data.slices[0].deps.format, format, what);
  }
});

test("[-RX-1/document-fields] a package list's value that is missing or has another type is counted in one limitation, and the result is partial", async () => {
  const without = (k: string) => JSON.stringify({ packages: [{ ...P, [k]: undefined }, P], format: 1 });
  const NOT_TEXT = "names, versions, sources or kinds are not text";
  const MISSING = "names, versions or sources are missing";
  const NO_LIST = "dependencies or features are not a list";
  const NO_NUMBER = "dependency indices are not numbers";
  const NO_FLAG = "root marks are not true or false";
  const NO_VERSION = "format version is not a whole number below 4294967296";
  const cases: [string, string, object, string][] = [
    ["no name", without("name"), { name: "" }, `1 ${MISSING}`],
    ["no version", without("version"), { version: "" }, `1 ${MISSING}`],
    ["no source", without("source"), { source: "" }, `1 ${MISSING}`],
    ["name", doc({ name: 5 }), { name: "" }, `1 ${NOT_TEXT}`],
    ["version", doc({ version: null }), { version: "" }, `1 ${NOT_TEXT}`],
    ["source", doc({ source: ["local"] }), { source: "" }, `1 ${NOT_TEXT}`],
    ["kind", doc({ kind: null }), {}, `1 ${NOT_TEXT}`],
    ["root, as text", doc({ root: "true" }), {}, `1 ${NO_FLAG}`],
    ["root, as null", doc({ root: null }), {}, `1 ${NO_FLAG}`],
    ["root, as a number", doc({ root: 1 }), {}, `1 ${NO_FLAG}`],
    ["dependencies, as text", doc({ dependencies: "1" }), {}, `1 ${NO_LIST}`],
    ["dependencies, as an object", doc({ dependencies: { 0: 1 } }), {}, `1 ${NO_LIST}`],
    ["dependencies, as null", doc({ dependencies: null }), {}, `1 ${NO_LIST}`],
    ["one dependency", doc({ dependencies: ["0", 1, null] }), { dependencies: [1] }, `2 ${NO_NUMBER}`],
    ["features, as text", doc({ features: "std" }), {}, `1 ${NO_LIST}`],
    ["one feature", doc({ features: ["std", 7] }), { features: ["std"] }, "1 features are not text"],
    [
      "several, in one line",
      doc({ name: 5, root: 1, dependencies: 1, features: [1, 2] }),
      { name: "" },
      `1 ${NO_LIST}, 2 features are not text, 1 ${NO_FLAG}, 1 ${NOT_TEXT}`,
    ],
  ];
  for (const [what, json, first, note] of cases) {
    const r = await run("inventory.rust", rustFile(json));
    assert.equal(r.coverage, "partial", what);
    assert.equal(r.limitations.length, 1, what);
    assert.equal(r.limitations[0]!.split(";")[0], note, what);
    assert.deepEqual(r.data.items.map(shown), [{ ...PLAIN, ...first }, PLAIN], what);
  }
  for (const json of ['{"format":1}', doc({}, { packages: { 0: P } }), doc({}, { packages: null })]) {
    const r = await run("inventory.rust", rustFile(json));
    const said = [r.coverage, r.limitations, r.data.items];
    assert.deepEqual(said, ["partial", ["the .dep-v0 document has no packages list"], []], json);
  }
  for (const format of ["1", null, -1, 1.5, 2 ** 32, 1e300]) {
    const r = await run("inventory.rust", rustFile(doc({}, { format })));
    assert.deepEqual([r.coverage, r.data.slices[0].deps.format], ["partial", null], `format ${format}`);
    assert.equal(r.limitations.length, 1, `format ${format}`);
    assert.equal(r.limitations[0]!.split(";")[0], `1 ${NO_VERSION}`, `format ${format}`);
  }
});

test("[-RX-1/document-fields] a package list that is valid JSON but not an object is called that; a cut one says which of its lists is read, and takes its format version from the document alone", () => {
  const read = (json: string) => parseDeps(Buffer.from(json));
  for (const [json, kind] of [
    [`[{"packages":[${JSON.stringify(P)}]}]`, "a list"],
    ['"packages"', "text"],
    ["7", "a number"],
    ["true", "a boolean"],
    ["null", "null"],
  ] as const)
    assert.deepEqual(read(json), {
      format: null,
      packages: [],
      edges: 0,
      notes: [`the .dep-v0 document is valid JSON, but ${kind} and not an object; no packages are read`],
    });

  const p = (name: string, more = "") => `{"name":"${name}","version":"1.0.0","source":"local"${more}}`;
  const names = (d: ReturnType<typeof read>) => d.packages.map((x) => x.name);
  const damage = /^the \.dep-v0 document is not valid JSON \(.*\); (\d+) packages read before the damage$/;
  const TWICE = "the .dep-v0 document gives a name more than once in one object; only the last entry of each is read";
  const NO_FORMAT = "no format version was found in the damaged .dep-v0 document";
  for (const [what, json, packages, format, notes] of [
    ["one list", `{"packages":[${p("a")}],"x`, ["a"], null, [NO_FORMAT]],
    [
      "two lists",
      `{"packages":[${p("a")}],"packages":[${p("b")},${p("c")}`,
      ["a"],
      null,
      [NO_FORMAT, `${TWICE}, but of its packages lists the first`],
    ],
    ["a field twice in a package", `{"format":1,"packages":[${p("a", ',"name":"b"')}`, ["b"], 1, [TWICE]],
    ["two format versions", `{"format":1,"format":8,"packages":[${p("a")}`, ["a"], 8, [TWICE]],
    ["a format version in a package", `{"packages":[${p("a", ',"format":7')}`, ["a"], null, [NO_FORMAT]],
    ["a list inside another value", `{"x":{"packages":[${p("n")}]},"packages":[${p("a")}`, ["a"], null, [NO_FORMAT]],
    ["a format version that may be cut", `{"packages":[${p("a")}],"format":1`, ["a"], null, [NO_FORMAT]],
    ["names with escapes", `{"p\\u0061ckages":[${p("a")}],"form\\u0061t":1,"x`, ["a"], 1, []],
  ] as [string, string, string[], number | null, string[]][]) {
    const d = read(json);
    assert.deepEqual([names(d), d.format], [packages, format], what);
    assert.equal(damage.exec(d.notes[0]!)?.[1], String(packages.length), what);
    assert.deepEqual(d.notes.slice(1), notes, what);
  }
});

/** The bits of one element of each dtype: how many bytes safetensors 0.8.0 accepts for eight of them. */
const BITS: Record<string, number> = {
  BOOL: 8,
  F4: 4,
  F6_E2M3: 6,
  F6_E3M2: 6,
  U8: 8,
  I8: 8,
  F8_E5M2: 8,
  F8_E4M3: 8,
  F8_E8M0: 8,
  F8_E4M3FNUZ: 8,
  F8_E5M2FNUZ: 8,
  I16: 16,
  U16: 16,
  F16: 16,
  BF16: 16,
  I32: 32,
  U32: 32,
  F32: 32,
  C64: 64,
  F64: 64,
  I64: 64,
  U64: 64,
};
const tensor = (dtype: string, shape: number[], bytes: number) =>
  tensorFile(JSON.stringify({ t: { dtype, shape, data_offsets: [0, bytes] } }), bytes);

test("[+RX-1/document-fields] every dtype of safetensors 0.8.0 is known with its size, and metadata that is a map from text to text, null or absent is complete", async () => {
  for (const [dtype, bits] of Object.entries(BITS)) {
    const r = await run("inventory.model", tensor(dtype, [2, 4], bits));
    assert.deepEqual([r.coverage, r.limitations, r.data.problems], ["complete", [], []], dtype);
    const { name, type, dims, bytes } = r.data.items[0];
    assert.deepEqual([name, type, dims, bytes, r.data.parameters], ["t", dtype, [2, 4], bits, "8"], dtype);
  }
  for (const [meta, metadata] of [
    ['"__metadata__":{"b":"[1]","a":"","1":"null"},', { 1: "null", b: "[1]", a: "" }],
    ['"__metadata__":{},', {}],
    ['"__metadata__":null,', {}],
    ["", {}],
  ] as const) {
    const r = await run(
      "inventory.model",
      tensorFile(`{${meta}"t":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}}`, 1),
    );
    assert.deepEqual([r.coverage, r.limitations, r.data.tensorCount], ["complete", [], 1], meta);
    assert.deepEqual(
      r.data.metadata,
      Object.entries(metadata).map(([key, value]) => ({ key, type: "string", value })),
      meta,
    );
  }
});

test("[-RX-1/document-fields] a tensor whose elements do not fill whole bytes, or fill other bytes than it has, and a dtype the format does not have are problems", async () => {
  for (const [dtype, shape, bytes, problem] of [
    ["F4", [1], 1, "tensor t: 1 F4 elements do not fill whole bytes"],
    ["F4", [], 1, "tensor t: 1 F4 elements do not fill whole bytes"],
    ["F4", [3], 2, "tensor t: 3 F4 elements do not fill whole bytes"],
    ["F6_E2M3", [2], 2, "tensor t: 2 F6_E2M3 elements do not fill whole bytes"],
    ["F6_E3M2", [5], 4, "tensor t: 5 F6_E3M2 elements do not fill whole bytes"],
    ["F4", [2], 2, "tensor t: 2 F4 elements do not fill its 2 bytes"],
    ["C64", [1], 4, "tensor t: 1 C64 elements do not fill its 4 bytes"],
    ["F5", [8], 5, "tensor t: unknown dtype F5"],
    ["f32", [1], 4, "tensor t: unknown dtype f32"],
    ["x".repeat(5000), [1], 1, `tensor t: unknown dtype ${"x".repeat(200)}...`],
  ] as [string, number[], number, string][]) {
    const r = await run("inventory.model", tensor(dtype, shape, bytes));
    assert.deepEqual(r.data.problems, [problem], `${dtype.slice(0, 20)} ${shape} ${bytes}`);
  }
  for (const [dtype, shape, bytes] of [
    ["F4", [2], 1],
    ["F4", [0], 0],
    ["F6_E2M3", [4], 3],
  ] as [string, number[], number][])
    assert.deepEqual((await run("inventory.model", tensor(dtype, shape, bytes))).data.problems, []);
});

test("[-RX-1/document-fields] a safetensors tensor with a field of another type is left out, and metadata that is not text is shown as the JSON text the file has, however deep, large or repeated; both are counted", async () => {
  const T = '"t":{"dtype":"U8","shape":[1],"data_offsets":[0,1]}';
  const read = (meta: string) => run("inventory.model", tensorFile(`{"__metadata__":${meta},${T}}`, 1));
  for (const [meta, kind] of [
    ['"hello"', "text"],
    ['["a","b"]', "a list"],
    ["5", "a number"],
    ["0", "a number"],
    ["false", "a boolean"],
    ['""', "text"],
  ] as const) {
    const r = await read(meta);
    const note = `the header's __metadata__ is ${kind}, not an object of text values; it is not shown`;
    assert.deepEqual([r.coverage, r.limitations], ["partial", [note]], meta);
    assert.deepEqual([r.data.metadata, r.data.tensorCount], [[], 1], meta);
  }

  for (const field of [
    '"dtype":5',
    '"dtype":null',
    '"shape":"1"',
    '"shape":[null]',
    '"data_offsets":[0]',
    '"data_offsets":{}',
  ]) {
    const bad = `{"dtype":"U8","shape":[1],"data_offsets":[0,1],${field}}`;
    const r = await run("inventory.model", tensorFile(JSON.stringify({ t: JSON.parse(bad), u: 7 }), 1));
    assert.deepEqual([r.coverage, r.data.tensorCount, r.data.problems.length], ["partial", 0, 2], field);
    const note = "tensors not read (see problems), and not counted in tensorCount or parameters: 2";
    assert.deepEqual(r.limitations, [note], field);
  }

  const NOTE = "metadata values are not text, as the format has them; they are shown as their JSON text";
  const deep = `${"[".repeat(200_000)}${"]".repeat(200_000)}`;
  for (const [what, value, json = value] of [
    ["an object", '{"a": "}\\"", "b": [1, {}]}'],
    ["an empty list", "[]"],
    ["null", "null"],
    ["false", "false"],
    ["a number larger than a double holds exactly", "12345678901234567891"],
    ["a number a double would write otherwise", "1.50E+2"],
    ["200,000 nested lists", deep, deep.slice(0, NAME_CAP)],
  ] as [string, string, string?][]) {
    const r = await read(`{ "k" : ${value} , "s" : "text" }`);
    assert.equal(r.coverage, "partial", what);
    const cut = json === value ? "" : `, 1 of them cut to ${NAME_CAP} characters`;
    assert.deepEqual(r.limitations, [`1 ${NOTE}${cut}`], what);
    assert.deepEqual(
      r.data.metadata,
      [
        { key: "k", type: "other", value: json },
        { key: "s", type: "string", value: "text" },
      ],
      what,
    );
    assert.equal(r.data.tensorCount, 1, what);
  }

  // the last entry of a repeated name, whichever way it is written, as for a tensor
  const twice = await read('{"k":"first","j":1,"\\u006b":2,"j":"text","k":3}');
  assert.deepEqual(twice.data.metadata, [
    { key: "k", type: "other", value: "3" },
    { key: "j", type: "string", value: "text" },
  ]);
  const last = tensorFile(`{"__metadata__":{"k":1},${T},"__metadata__":{"k":2}}`, 1);
  assert.deepEqual((await run("inventory.model", last)).data.metadata, [{ key: "k", type: "other", value: "2" }]);
});

type Range = [name: string, start: number, end: number];
/** A safetensors file of U8 tensors at these ranges, listed in this order. */
const ranges = (tensors: Range[], data: number) =>
  tensorFile(
    `{${tensors.map(([n, a, b]) => `"${n}":{"dtype":"U8","shape":[${b - a}],"data_offsets":[${a},${b}]}`).join()}}`,
    data,
  );

test("[+RX-1/document-fields] safetensors tensors that fill the data one after another are complete, in whatever order they are listed and with empty ones among them", async () => {
  for (const [what, tensors, data] of [
    ["no tensors and no data", [], 0],
    ["one empty tensor", [["a", 0, 0]], 0],
    [
      "listed in another order",
      [
        ["c", 5, 6],
        ["a", 0, 2],
        ["b", 2, 5],
      ],
      6,
    ],
    [
      "empty ones first, between two and last, listed after the tensor that starts there",
      [
        ["a", 0, 2],
        ["b", 2, 5],
        ["first", 0, 0],
        ["mid", 2, 2],
        ["mid2", 2, 2],
        ["last", 5, 5],
      ],
      5,
    ],
  ] as [string, Range[], number][]) {
    const r = await run("inventory.model", ranges(tensors, data));
    assert.deepEqual([r.coverage, r.limitations, r.data.problems], ["complete", [], []], what);
    assert.equal(r.data.tensorCount, tensors.length, what);
  }
});

test("[-RX-1/document-fields] the bytes of a safetensors file that no tensor has are counted, in one limitation before or between the tensors and one after the last; tensors that start inside an earlier one are counted in one problem", async () => {
  const gaps = (bytes: number, n: number, at: number) =>
    `${bytes} bytes before or between the tensors belong to none of them (gaps: ${n}, the first at byte ${at} of the data)`;
  const tail = (bytes: number) => `the last ${bytes} bytes of the file belong to no tensor`;
  const inside = (n: number, at: number) =>
    `${n} tensors start inside the bytes of an earlier one (the first at byte ${at} of the data)`;
  const outside = (name: string, a: number, b: number) => `tensor ${name}: bytes ${a} to ${b} lie outside the data`;
  for (const [what, tensors, data, limitations, problems] of [
    ["before the first", [["a", 3, 4]], 4, [gaps(3, 1, 0)], []],
    ["before an empty one", [["a", 1, 1]], 1, [gaps(1, 1, 0)], []],
    [
      "between two",
      [
        ["a", 0, 1],
        ["b", 2, 3],
      ],
      3,
      [gaps(1, 1, 1)],
      [],
    ],
    [
      "two gaps, listed in another order",
      [
        ["b", 5, 6],
        ["a", 1, 2],
      ],
      6,
      [gaps(4, 2, 0)],
      [],
    ],
    ["after the last", [["a", 0, 1]], 8, [tail(7)], []],
    ["data and no tensors", [], 5, [tail(5)], []],
    ["before and after", [["a", 1, 2]], 4, [gaps(1, 1, 0), tail(2)], []],
    [
      "two at the same bytes",
      [
        ["a", 0, 2],
        ["b", 0, 2],
      ],
      2,
      [],
      [inside(1, 0)],
    ],
    [
      "two inside a longer one, one of them empty",
      [
        ["a", 0, 8],
        ["b", 2, 3],
        ["c", 5, 5],
        ["d", 8, 9],
      ],
      9,
      [],
      [inside(2, 2)],
    ],
    [
      "an overlap and a gap",
      [
        ["a", 0, 4],
        ["b", 1, 2],
        ["c", 6, 7],
      ],
      7,
      [gaps(2, 1, 4)],
      [inside(1, 1)],
    ],
    [
      "a file cut short",
      [
        ["a", 0, 4],
        ["b", 4, 8],
      ],
      5,
      [],
      [outside("b", 4, 8)],
    ],
    ["a tensor past the end", [["a", 9, 10]], 4, [gaps(4, 1, 0)], [outside("a", 9, 10)]],
  ] as [string, Range[], number, string[], string[]][]) {
    const r = await run("inventory.model", ranges(tensors, data));
    assert.deepEqual([r.limitations, r.data.problems], [limitations, problems], what);
    assert.equal(r.coverage, limitations.length ? "partial" : "complete", what);
  }
  // a tensor that ends before it starts has no bytes, so those of the file belong to none
  const back = tensorFile('{"a":{"dtype":"U8","shape":[1],"data_offsets":[3,1]}}', 4);
  const r = await run("inventory.model", back);
  assert.deepEqual([r.coverage, r.limitations], ["partial", [tail(4)]]);
  assert.ok(r.data.problems.includes(outside("a", 3, 1)));
});

test("[+RX-1/document-fields] a GGUF header whose keys have the specification's types is complete, and its alignment is used", async () => {
  for (const [alignment, type] of [
    [64, UINT32],
    [null, UINT64],
  ] as const) {
    const size = (n: number) => (type === UINT32 ? u32(n) : u64(n));
    const entries: Entry[] = [
      ["general.architecture", STRING, text("llama")],
      ["general.name", STRING, text("n")],
      ["general.file_type", UINT32, u32(1)],
      ["general.quantization_version", UINT32, u32(2)],
      ["llama.context_length", type, size(4096)],
      ["llama.block_count", type, size(2)],
      ["llama.embedding_length", type, size(8)],
      ["b", ARRAY, Buffer.concat([u32(BOOL), u64(3), Buffer.from([0, 1, 1])])],
    ];
    if (alignment) entries.push(["general.alignment", UINT32, u32(alignment)]);
    const r = await run("inventory.model", ggufFile(entries));
    assert.deepEqual([r.coverage, r.limitations, r.data.problems], ["complete", [], []]);
    assert.equal(r.data.alignment, alignment ?? 32);
    assert.equal(r.data.dataOffset % (alignment ?? 32), 0);
  }
});

test("[-RX-1/document-fields] GGUF metadata reax uses that has another type than the specification's, a bool that is neither 0 nor 1, and a header of another version make the result partial", async () => {
  const COUNT = "metadata values are not what GGUF gives them:";
  const flags = (...bytes: number[]) => Buffer.concat([u32(BOOL), u64(bytes.length), Buffer.from(bytes)]);
  const list = Buffer.concat([u32(UINT32), u64(1), u32(1)]);
  for (const [what, entries, note] of [
    [
      "an alignment that is text",
      [["general.alignment", STRING, text("64")]],
      "1 @ general.alignment is string, not uint32 (the default, 32, is used)",
    ],
    [
      "a 64-bit alignment",
      [["general.alignment", UINT64, u64(64)]],
      "1 @ general.alignment is uint64, not uint32 (the default, 32, is used)",
    ],
    [
      "an alignment of 0",
      [["general.alignment", UINT32, u32(0)]],
      "1 @ general.alignment is 0 (the default, 32, is used)",
    ],
    [
      "keys of the summary",
      [
        ["general.architecture", STRING, text("llama")],
        ["general.name", UINT32, u32(1)],
        ["general.file_type", ARRAY, list],
        ["general.quantization_version", STRING, text("2")],
        ["llama.context_length", ARRAY, list],
        ["llama.block_count", STRING, text("2")],
        ["llama.embedding_length", BOOL, Buffer.from([1])],
        ["other.block_count", STRING, text("not this architecture's")],
      ],
      "6 @ general.name is uint32, not string; general.file_type is array, not uint32; general.quantization_version is string, not uint32; <architecture>.context_length is array, not uint32 or uint64; <architecture>.block_count is string, not uint32 or uint64; <architecture>.embedding_length is bool, not uint32 or uint64",
    ],
    [
      "an architecture that is not text",
      [["general.architecture", ARRAY, list]],
      "1 @ general.architecture is array, not string",
    ],
    [
      "bools, also past an array's sample",
      [
        ["a", BOOL, Buffer.from([2])],
        ["b", ARRAY, flags(...Array(20).fill(1), 255, 0, 7)],
      ],
      "3 @ 3 bools are neither 0 nor 1 (shown as true)",
    ],
  ] as [string, Entry[], string][]) {
    const r = await run("inventory.model", ggufFile(entries));
    assert.equal(r.coverage, "partial", what);
    assert.deepEqual(r.limitations, [note.replace("@", COUNT)], what);
    assert.deepEqual([r.data.alignment, r.data.metadata.length], [32, entries.length], what);
  }
  // a header that ends before the alignment is needed does not say which one was used
  const cut = ggufFile([
    ["general.alignment", STRING, text("64")],
    ["k", STRING, u64(2 ** 40)],
  ]);
  const early = await run("inventory.model", cut);
  assert.equal(early.limitations[0], `1 ${COUNT} general.alignment is string, not uint32`);
  assert.equal(early.data.alignment, null);

  const other = await run("inventory.model", ggufFile([["k", STRING, text("v")]], 9));
  assert.equal(other.coverage, "partial");
  assert.deepEqual(other.limitations, ["the rest of the header is not read: its layout depends on the version"]);
  assert.deepEqual([other.data.version, other.data.metadata], [9, []]);
});

/** Every tensor type of the gguf package 0.19.0: number, name, elements of a block, bytes of a block, as the
 * package prints them, but for Q8_1: ggml's own block has 36 bytes, the package says 40 (D-10). */
const GGUF_TYPES: [number, string, number, number][] = [
  [0, "F32", 1, 4],
  [1, "F16", 1, 2],
  [2, "Q4_0", 32, 18],
  [3, "Q4_1", 32, 20],
  [6, "Q5_0", 32, 22],
  [7, "Q5_1", 32, 24],
  [8, "Q8_0", 32, 34],
  [9, "Q8_1", 32, 36],
  [10, "Q2_K", 256, 84],
  [11, "Q3_K", 256, 110],
  [12, "Q4_K", 256, 144],
  [13, "Q5_K", 256, 176],
  [14, "Q6_K", 256, 210],
  [15, "Q8_K", 256, 292],
  [16, "IQ2_XXS", 256, 66],
  [17, "IQ2_XS", 256, 74],
  [18, "IQ3_XXS", 256, 98],
  [19, "IQ1_S", 256, 50],
  [20, "IQ4_NL", 32, 18],
  [21, "IQ3_S", 256, 110],
  [22, "IQ2_S", 256, 82],
  [23, "IQ4_XS", 256, 136],
  [24, "I8", 1, 1],
  [25, "I16", 1, 2],
  [26, "I32", 1, 4],
  [27, "I64", 1, 8],
  [28, "F64", 1, 8],
  [29, "IQ1_M", 256, 56],
  [30, "BF16", 1, 2],
  [34, "TQ1_0", 256, 54],
  [35, "TQ2_0", 256, 66],
  [39, "MXFP4", 32, 17],
  [40, "NVFP4", 64, 36],
  [41, "Q1_0", 128, 18],
];

test("[+RX-1/document-fields] every tensor type of the gguf package 0.19.0 is known, with the bytes its blocks take", async () => {
  let at = 0;
  const records: Buffer[] = [];
  for (const [type, name, elements, bytes] of GGUF_TYPES) {
    records.push(record(name, [3 * elements, 2], type, at));
    at = Math.ceil((at + 6 * bytes) / 32) * 32;
  }
  const r = await run("inventory.model", Buffer.concat([ggufFile([], 3, records), Buffer.alloc(at)]));
  assert.deepEqual([r.coverage, r.limitations, r.data.problems], ["complete", [], []]);
  assert.deepEqual(
    r.data.items.map((t: Any) => [t.name, t.type, t.dims, t.bytes]),
    GGUF_TYPES.map(([, name, elements, bytes]) => [name, name, [3 * elements, 2], 6 * bytes]),
  );
});

test("[-RX-1/document-fields] GGUF tensors of a type that is not known have no size; one limitation counts them and gives the first type's number, also when the header is cut", async () => {
  const note = (n: number, type: number) =>
    `${n} tensors have a type this reader does not know, so their sizes are not given (the first is type ${type})`;
  // removed from the format (4, 5, 31 to 33, 36 to 38), newer than the package, and the largest number
  const types = [4, 5, 31, 32, 33, 36, 37, 38, 42, 4294967295];
  const all = [record("f", [2], 0), ...types.map((t) => record(`t${t}`, [4], t))];
  const r = await run("inventory.model", ggufFile([], 3, all));
  assert.deepEqual([r.coverage, r.limitations, r.data.problems], ["partial", [note(10, 4)], []]);
  assert.deepEqual(
    r.data.items.map((t: Any) => [t.type, t.bytes]),
    [["F32", 8], ...types.map((t) => [`unknown(${t})`, null])],
  );
  for (const t of types) assert.deepEqual(ggufInfo(source(ggufFile([], 3, [record("a", [1], t)]))).notes, [note(1, t)]);

  const file = ggufFile([], 3, [record("a", [1], 5), record("b", [1], 4)]);
  const cut = ggufInfo(source(file.subarray(0, file.length - 256 - 1)));
  assert.deepEqual(cut.notes, [
    note(1, 5),
    "GGUF header: the header runs past the end of the file; what follows was not read",
  ]);
});

test("[+RX-1/document-fields] a GGUF array of elements of one size has its first elements, the sha256 of them all and the next key right, and 16 million one-byte elements take less than half a second of processor time, 2.5 on an Intel Mac", () => {
  /** Reads an array of `length` elements with these bytes, and a key after it. */
  const read = (type: number, length: number, bytes: Buffer) =>
    ggufInfo(
      source(
        ggufFile([
          ["a", ARRAY, Buffer.concat([u32(type), u64(length), bytes])],
          ["z", UINT32, u32(77)],
        ]),
      ),
    );
  for (const [type, name, size, value] of [
    [0, "uint8", 1, (b, i) => b.readUInt8(i)],
    [1, "int8", 1, (b, i) => b.readInt8(i)],
    [2, "uint16", 2, (b, i) => b.readUInt16LE(i)],
    [3, "int16", 2, (b, i) => b.readInt16LE(i)],
    [4, "uint32", 4, (b, i) => b.readUInt32LE(i)],
    [5, "int32", 4, (b, i) => b.readInt32LE(i)],
    [6, "float32", 4, (b, i) => b.readFloatLE(i)],
    [7, "bool", 1, (b, i) => b.readUInt8(i) === 1],
    [10, "uint64", 8, (b, i) => String(b.readBigUInt64LE(i))],
    [11, "int64", 8, (b, i) => String(b.readBigInt64LE(i))],
    [12, "float64", 8, (b, i) => b.readDoubleLE(i)],
  ] as [number, string, number, (b: Buffer, at: number) => unknown][])
    for (const length of [0, 1, 7, 8, 9, 1000]) {
      const bytes = Buffer.from(
        Array.from({ length: length * size }, (_, i) => (i * 167 + 129) % (type === BOOL ? 2 : 251)),
      );
      const { metadata, notes } = read(type, length, bytes);
      const first = Array.from({ length: Math.min(length, LIMITS.arraySample) }, (_, i) => value(bytes, i * size));
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      assert.deepEqual(metadata[0]!.value, { elementType: name, length, first, sha256 }, `${length} of ${name}`);
      assert.deepEqual([metadata[1], notes], [{ key: "z", type: "uint32", value: 77 }, []], `${length} of ${name}`);
    }

  const N = 16_000_000;
  for (const type of [0, BOOL]) {
    const bytes = Buffer.alloc(N, 1);
    // in the sample, just past it, on both sides of a step of 1 MiB, and last
    for (const at of [7, 8, 1048583, 1048584, N - 1]) bytes[at] = 2;
    const start = process.cpuUsage();
    const { metadata, notes } = read(type, N, bytes);
    const { user, system } = process.cpuUsage(start);
    const ms = Math.round((user + system) / 1000);
    assert.ok(ms < 500 * SLOW, `${ms} ms of processor time`);
    assert.equal((metadata[0]!.value as Any).sha256, createHash("sha256").update(bytes).digest("hex"));
    assert.deepEqual(metadata[1], { key: "z", type: "uint32", value: 77 });
    assert.deepEqual(
      notes,
      type === BOOL
        ? ["5 metadata values are not what GGUF gives them: 5 bools are neither 0 nor 1 (shown as true)"]
        : [],
    );
  }
});

test("[-RX-1/document-fields] a million values of the wrong type are read promptly and give one line", async () => {
  const many = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i)).join();
  const M = 1_000_000;
  const LIMIT = 30_000 * SLOW; // about ten times what the slowest takes on a busy machine
  const timed = async (op: string, b: Buffer) => {
    const start = performance.now();
    const r = await run(op, b);
    const ms = performance.now() - start;
    assert.ok(ms < LIMIT, `${op}: ${Math.round(ms)} ms`);
    assert.equal(r.coverage, "partial", op);
    assert.equal(r.limitations.length, 1, op);
    assert.ok(r.limitations[0]!.length < 250 && !r.limitations[0]!.includes("\n"), r.limitations[0]);
    return r;
  };
  const model = await timed("inventory.model", tensorFile(`{"__metadata__":{${many(M, (i) => `"k${i}":${i}`)}}}`));
  assert.equal(
    model.limitations[0],
    `1000000 metadata values are not text, as the format has them; the first ${LIMITS.metadataKeys} are shown as their JSON text`,
  );
  assert.equal(model.data.metadata.length, LIMITS.metadataKeys);
  assert.deepEqual(model.data.metadata.at(-1), { key: "k4095", type: "other", value: "4095" });
  const features = await timed("inventory.rust", rustFile(doc({ features: Array(M).fill(7) })));
  assert.match(features.limitations[0]!, /^1000000 features are not text;/);
  const deps = await timed("inventory.rust", rustFile(doc({ dependencies: Array(M).fill("0") })));
  assert.match(deps.limitations[0]!, /^1000000 dependency indices are not numbers;/);
});

test("[+RX-1/document-fields] the member scanner agrees with JSON.parse on random objects, spaced or not, with names repeated and written with escapes", () => {
  let seed = 20261224;
  const random = (n: number) => {
    // a linear congruential generator: the same documents on every run
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return Math.floor((seed / 2 ** 32) * n);
  };
  const pick = <T>(xs: readonly T[]) => xs[random(xs.length)]!;
  const space = () => pick(["", "", " ", "\n\t", "\r\n  "]);
  const string = () => {
    const parts = [
      "a",
      "b",
      '\\"',
      "\\\\",
      "{",
      "}",
      "[",
      "]",
      ":",
      ",",
      "\\u0061",
      "é",
      "\\n",
      "\u{1f600}",
      "\\ud83d",
    ];
    return `"${Array.from({ length: random(4) }, () => pick(parts)).join("")}"`;
  };
  const list = (n: number, item: () => string) =>
    Array.from({ length: n }, () => `${space()}${item()}${space()}`).join();
  const value = (depth: number): string => {
    if (depth > 3 || random(3) === 0) return pick(["0", "-1.5e3", "12", "true", "false", "null", string()]);
    if (random(2)) return `[${list(random(4), () => value(depth + 1))}${space()}]`;
    return object(depth);
  };
  const object = (depth: number): string =>
    `{${list(random(5), () => `${string()}${space()}:${space()}${value(depth + 1)}`)}${space()}}`;
  let repeated = 0;
  for (let i = 0; i < 3000; i++) {
    const t = object(0);
    const parsed = JSON.parse(t) as Record<string, unknown>;
    const last = new Map<string, unknown>();
    let n = 0;
    for (const m of members(t, 0)) {
      last.set(m.name, JSON.parse(t.slice(m.start, m.end)));
      n++;
    }
    assert.deepEqual(Object.fromEntries(last), parsed, t);
    if (n > last.size) {
      repeated++;
      assert.equal(repeatsName(t, parsed), true, t);
    }
    // cut anywhere, it gives the members the cut left whole and no other end: text, a list and an object
    // are whole with their last character, a number only with the character after it
    const at = random(t.length);
    const whole = [...members(t, 0)].filter((m) => (/["\]}]/.test(t[m.end - 1]!) ? m.end <= at : m.end < at));
    const cut = [...members(t.slice(0, at), 0)].filter((m) => m.end >= 0);
    assert.deepEqual(cut, whole, `${t} at ${at}`);
  }
  assert.ok(repeated > 100, `${repeated} objects repeat a name`);
  assert.deepEqual([...members("[1]", 0), ...members("", 0), ...members('{"\\x":1}', 0)], []);
});

test("[-RX-1/document-fields] the tensor limit cuts the table and not the sum of the tensors that are listed; a header that ends inside the table has the sum 0", () => {
  const limit = LIMITS.tensors;
  LIMITS.tensors = 2;
  try {
    const entries = [1, 2, 4].map((n) => `"t${n}":{"dtype":"U8","shape":[${n}],"data_offsets":[0,${n}]}`);
    const st = safetensorsInfo(source(tensorFile(`{${entries.join()}}`, 4)));
    assert.deepEqual([st.tensors.length, st.parameters, st.notes.length], [2, "3", 1]);
    const info = (n: number) => record(`t${n}`, [n], 24);
    const head = [Buffer.from("GGUF"), u32(3), u64(3), u64(0), info(1), info(2)];
    const cut = ggufInfo(source(Buffer.concat([...head, info(4), Buffer.alloc(64)])));
    assert.deepEqual([cut.tensors.length, cut.parameters, cut.notes.length], [2, "3", 1]);
    LIMITS.tensors = limit;
    const ended = ggufInfo(source(Buffer.concat(head)));
    assert.deepEqual([ended.tensors.length, ended.parameters, ended.notes.length], [2, "0", 1]);
  } finally {
    LIMITS.tensors = limit;
  }
});
