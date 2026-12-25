// Model files: GGUF (llama.cpp) and safetensors headers. Reads the metadata and the tensor table
// of files of any size without loading the weights: the header is streamed through a 1 MiB window
// and every count and length is bounded. Checked against a stdlib parser (scripts/oracle-model.py)
// that was itself cross-checked against the gguf package's reader (DECISION-LOG D-10).
import { createHash } from "node:crypto";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { capNotes, jsonKind, members, NAME_CAP, quote, repeatsName, setOwn } from "./limits.ts";

/** Bounds on what a hostile header can make the reader do. */
export const LIMITS = {
  /** Header bytes scanned in all (a real 9B model's is about 6 MB). */
  scan: 256 * 1024 * 1024,
  /** Metadata keys read from a GGUF header, and metadata values that are not text shown from a safetensors one. */
  metadataKeys: 4096,
  tensors: 1 << 20,
  dims: 8,
  keyBytes: 64 * 1024,
  /** A string value is kept up to this many bytes in the result. */
  stringBytes: 16 * 1024,
  /** Array elements shown; the length and a sha256 over all of them stand for the rest. */
  arraySample: 8,
  arrayDepth: 4,
  /** The safetensors specification caps its JSON header at 100 MB; this is smaller. */
  safetensorsHeader: 64 * 1024 * 1024,
  /** Most dimensions of a safetensors tensor. */
  safetensorsDims: 64,
};

export interface Source {
  size: number;
  read(at: number, length: number): Uint8Array;
}

export function fileSource(abs: string): Source & { close(): void } {
  const fd = openSync(abs, "r");
  return {
    size: statSync(abs).size,
    read(at, length) {
      const b = new Uint8Array(length);
      let off = 0;
      while (off < length) {
        const n = readSync(fd, b, off, length - off, at + off);
        if (n === 0) break;
        off += n;
      }
      return b.subarray(0, off);
    },
    close: () => closeSync(fd),
  };
}

export type GgufValue = string | number | boolean | GgufArray;
export interface GgufArray {
  elementType: string;
  length: number;
  first: GgufValue[];
  /** sha256 of the elements as the file stores them (strings with their length prefixes). */
  sha256: string;
}
export interface GgufTensor {
  name: string;
  dims: number[];
  type: string;
  /** From the start of the data section. */
  offset: number;
  /** null for a type this reader has no size for, and for elements that do not fill whole blocks. */
  bytes: number | null;
}
export interface ModelInfo {
  format: "gguf" | "safetensors";
  fileSize: number;
  version: number | null;
  endian: "little" | "big" | null;
  alignment: number | null;
  tensorCount: number;
  /** Where the tensor data starts in the file. */
  dataOffset: number;
  metadata: { key: string; type: string; value: GgufValue }[];
  tensors: Tensor[];
  /** The elements of the tensors in `tensors`, as a decimal string, also when the tensor limit cut the
   * table; "0" when the header could not be read to its end. */
  parameters: string;
  /** Tensor count by element type. */
  types: Record<string, number>;
  /** Things wrong with the file itself. */
  problems: string[];
  /** Things this reader did not read (a cut table, a long value) or does not know (a tensor type), values
   * that do not have the type the format gives them, and bytes of a safetensors file that no tensor has. */
  notes: string[];
}
export interface Tensor {
  name: string;
  /** GGUF type name or safetensors dtype. */
  type: string;
  dims: number[];
  offset: number;
  bytes: number | null;
}

/** ggml type id -> name, elements per block, bytes per block: every type of the gguf package 0.19.0, with
 * the sizes its constants.py gives, but for Q8_1: 36 bytes in ggml's block_q8_1, 40 there (D-10). */
const GGML: Record<number, [string, number, number]> = {
  0: ["F32", 1, 4],
  1: ["F16", 1, 2],
  2: ["Q4_0", 32, 18],
  3: ["Q4_1", 32, 20],
  6: ["Q5_0", 32, 22],
  7: ["Q5_1", 32, 24],
  8: ["Q8_0", 32, 34],
  9: ["Q8_1", 32, 36],
  10: ["Q2_K", 256, 84],
  11: ["Q3_K", 256, 110],
  12: ["Q4_K", 256, 144],
  13: ["Q5_K", 256, 176],
  14: ["Q6_K", 256, 210],
  15: ["Q8_K", 256, 292],
  16: ["IQ2_XXS", 256, 66],
  17: ["IQ2_XS", 256, 74],
  18: ["IQ3_XXS", 256, 98],
  19: ["IQ1_S", 256, 50],
  20: ["IQ4_NL", 32, 18],
  21: ["IQ3_S", 256, 110],
  22: ["IQ2_S", 256, 82],
  23: ["IQ4_XS", 256, 136],
  24: ["I8", 1, 1],
  25: ["I16", 1, 2],
  26: ["I32", 1, 4],
  27: ["I64", 1, 8],
  28: ["F64", 1, 8],
  29: ["IQ1_M", 256, 56],
  30: ["BF16", 1, 2],
  34: ["TQ1_0", 256, 54],
  35: ["TQ2_0", 256, 66],
  39: ["MXFP4", 32, 17],
  40: ["NVFP4", 64, 36],
  41: ["Q1_0", 128, 18],
};
/** The types of the GGUF keys this reader or inventory.model's summary uses, by the GGUF specification;
 * llama.cpp's own writer (the gguf package 0.19.0) has the sizes as uint32, not uint64. A key that
 * starts with a dot follows the architecture's name. */
const GGUF_KEYS: [string, string[]][] = [
  ["general.alignment", ["uint32"]],
  ["general.architecture", ["string"]],
  ["general.name", ["string"]],
  ["general.file_type", ["uint32"]],
  ["general.quantization_version", ["uint32"]],
  [".context_length", ["uint32", "uint64"]],
  [".block_count", ["uint32", "uint64"]],
  [".embedding_length", ["uint32", "uint64"]],
];
const GGUF_ALIGNMENT = 32;
const VALUE_TYPES = [
  "uint8",
  "int8",
  "uint16",
  "int16",
  "uint32",
  "int32",
  "float32",
  "bool",
  "string",
  "array",
  "uint64",
  "int64",
  "float64",
];
/** The bytes of one value of each type; 0 for text and arrays, which give their own length. */
const VALUE_BYTES = [1, 1, 2, 2, 4, 4, 4, 1, 0, 0, 8, 8, 8];

/** Forward cursor over a Source with a bounded scan budget. */
class Cursor {
  pos: number;
  scanned = 0;
  #buf: Uint8Array = new Uint8Array(0);
  #start = 0;
  readonly src: Source;
  little = true;
  /** Bools read whose byte is neither 0 nor 1. */
  oddBools = 0;
  /** sha256 contexts fed by every byte taken, innermost last. */
  hashers: ReturnType<typeof createHash>[] = [];

  constructor(src: Source, pos: number) {
    this.src = src;
    this.pos = pos;
  }

  /** The next `n` bytes (a view valid until the next call), or throws when the file or the budget ends. */
  take(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.src.size) throw new Error("the header runs past the end of the file");
    this.scanned += n;
    if (this.scanned > LIMITS.scan) throw new Error(`the header is larger than the ${LIMITS.scan}-byte scan limit`);
    if (this.pos < this.#start || this.pos + n > this.#start + this.#buf.length) {
      this.#buf = this.src.read(this.pos, Math.max(n, 1 << 20));
      this.#start = this.pos;
      if (this.#buf.length < n) throw new Error("the header runs past the end of the file");
    }
    const out = this.#buf.subarray(this.pos - this.#start, this.pos - this.#start + n);
    this.pos += n;
    for (const h of this.hashers) h.update(out);
    return out;
  }

  /** Advance over `n` bytes in 1 MiB steps, so a huge length costs time (and scan budget), not memory.
   * `bools`: each byte is a bool, and one that is neither 0 nor 1 is counted. */
  skip(n: number, bools = false): void {
    for (let left = n; left > 0; ) {
      const step = Math.min(left, 1 << 20);
      const block = this.take(step);
      if (bools) for (let i = 0; i < step; i++) if (block[i]! > 1) this.oddBools++;
      left -= step;
    }
  }

  view(n: number): DataView {
    const b = this.take(n);
    return new DataView(b.buffer, b.byteOffset, b.byteLength);
  }
  u32 = () => this.view(4).getUint32(0, this.little);
  u64 = (): number => {
    const v = this.view(8).getBigUint64(0, this.little);
    if (v > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`a length or count of ${v} is out of range`);
    return Number(v);
  };
}

function ggufString(c: Cursor, cap: number, notes: string[], what: string): string {
  const n = c.u64();
  if (n > c.src.size) throw new Error(`a string of ${n} bytes is longer than the file`);
  if (n <= cap) return new TextDecoder("utf-8").decode(c.take(n));
  // a long value: skip it, keep its head
  const head = c.take(cap);
  c.skip(n - cap);
  notes.push(`${quote(what)}: value cut at ${cap} of ${n} bytes`);
  return new TextDecoder("utf-8").decode(head);
}

function ggufValue(c: Cursor, type: number, notes: string[], what: string, depth: number): GgufValue {
  switch (type) {
    case 0:
      return c.view(1).getUint8(0);
    case 1:
      return c.view(1).getInt8(0);
    case 2:
      return c.view(2).getUint16(0, c.little);
    case 3:
      return c.view(2).getInt16(0, c.little);
    case 4:
      return c.u32();
    case 5:
      return c.view(4).getInt32(0, c.little);
    case 6:
      return c.view(4).getFloat32(0, c.little);
    case 7: {
      const b = c.view(1).getUint8(0);
      if (b > 1) c.oddBools++;
      return b !== 0;
    }
    case 8:
      return ggufString(c, LIMITS.stringBytes, notes, what);
    case 10:
      return c.view(8).getBigUint64(0, c.little).toString();
    case 11:
      return c.view(8).getBigInt64(0, c.little).toString();
    case 12:
      return c.view(8).getFloat64(0, c.little);
    case 9: {
      if (depth >= LIMITS.arrayDepth) throw new Error(`arrays nested deeper than ${LIMITS.arrayDepth}`);
      const et = c.u32();
      const length = c.u64();
      if (et > 12) throw new Error(`unknown array element type ${et}`);
      if (length > c.src.size) throw new Error(`an array of ${length} elements is longer than the file`);
      const h = createHash("sha256");
      c.hashers.push(h);
      const first: GgufValue[] = [];
      // elements past the sample are not kept: text and arrays are read to find where they end, and
      // elements of one size are stepped over
      const size = VALUE_BYTES[et]!;
      const read = size ? Math.min(length, LIMITS.arraySample) : length;
      try {
        for (let i = 0; i < read; i++) {
          const v = ggufValue(c, et, [], what, depth + 1);
          if (i < LIMITS.arraySample) first.push(v);
        }
        c.skip((length - read) * size, et === 7);
      } finally {
        c.hashers.pop();
      }
      return { elementType: VALUE_TYPES[et]!, length, first, sha256: h.digest("hex") };
    }
    default:
      throw new Error(`unknown value type ${type}`);
  }
}

/** One note that counts the metadata values that do not have the type GGUF gives them, if there are any. */
function ggufFaults({ metadata, alignment }: ModelInfo, oddBools: number): string[] {
  const arch = metadata.find((m) => m.key === "general.architecture")?.value;
  const faults: string[] = [];
  for (const [key, types] of GGUF_KEYS) {
    const m = metadata.find((x) => x.key === (key[0] === "." ? `${arch}${key}` : key));
    const zero = key === "general.alignment" && m?.value === 0;
    if (!m || (types.includes(m.type) && !zero)) continue;
    // null when the header was not read as far as the tensor table
    const instead = key === "general.alignment" && alignment !== null ? ` (the default, ${alignment}, is used)` : "";
    const name = key[0] === "." ? `<architecture>${key}` : key;
    faults.push(`${name} is ${zero ? 0 : `${m.type}, not ${types.join(" or ")}`}${instead}`);
  }
  const n = faults.length + oddBools;
  if (oddBools) faults.push(`${oddBools} bools are neither 0 nor 1 (shown as true)`);
  return n ? [`${n} metadata values are not what GGUF gives them: ${faults.join("; ")}`] : [];
}

export function ggufInfo(src: Source): ModelInfo {
  const info: ModelInfo = {
    format: "gguf",
    fileSize: src.size,
    version: null,
    endian: null,
    alignment: null,
    tensorCount: 0,
    dataOffset: 0,
    metadata: [],
    tensors: [],
    parameters: "0",
    types: {},
    problems: [],
    notes: [],
  };
  const c = new Cursor(src, 4);
  /** The type numbers of the tensors listed whose type is not in GGML. */
  const unknown: number[] = [];
  try {
    // a version number that large is the same number in the other byte order
    const v = c.view(4);
    c.little = v.getUint32(0, true) <= 0xffff;
    info.endian = c.little ? "little" : "big";
    info.version = v.getUint32(0, c.little);
    if (info.version < 2 || info.version > 3) {
      // version 1 (before August 2023) used 32-bit lengths and is not read
      info.problems.push(`GGUF version ${info.version} is not one this reader knows (2 and 3)`);
      info.notes.push("the rest of the header is not read: its layout depends on the version");
      return info;
    }
    const tensorCount = c.u64();
    const kvCount = c.u64();
    info.tensorCount = tensorCount;
    if (kvCount > LIMITS.metadataKeys) {
      info.notes.push(`${kvCount} metadata keys; the first ${LIMITS.metadataKeys} are read`);
    }
    for (let i = 0; i < Math.min(kvCount, LIMITS.metadataKeys); i++) {
      const keyLen = c.u64();
      if (keyLen > LIMITS.keyBytes) throw new Error(`a key of ${keyLen} bytes`);
      const key = new TextDecoder("utf-8").decode(c.take(keyLen));
      const type = c.u32();
      if (type > 12) throw new Error(`key ${quote(key)}: unknown value type ${type}`);
      info.metadata.push({ key, type: VALUE_TYPES[type]!, value: ggufValue(c, type, info.notes, key, 0) });
    }
    if (kvCount > LIMITS.metadataKeys) {
      info.notes.push("the tensor table follows the unread keys and was not read");
      return info;
    }
    const al = info.metadata.find((m) => m.key === "general.alignment");
    info.alignment = al?.type === "uint32" && al.value !== 0 ? (al.value as number) : GGUF_ALIGNMENT;
    if (tensorCount > LIMITS.tensors) {
      info.notes.push(`${tensorCount} tensors; the first ${LIMITS.tensors} are read`);
    }
    let params = 0n;
    for (let i = 0; i < Math.min(tensorCount, LIMITS.tensors); i++) {
      const nameLen = c.u64();
      if (nameLen > LIMITS.keyBytes) throw new Error(`a tensor name of ${nameLen} bytes`);
      const name = new TextDecoder("utf-8").decode(c.take(nameLen));
      const nd = c.u32();
      if (nd > LIMITS.dims) throw new Error(`tensor ${quote(name)}: ${nd} dimensions`);
      const dims: number[] = [];
      for (let d = 0; d < nd; d++) dims.push(c.u64());
      const t = c.u32();
      const offset = c.u64();
      const g = GGML[t];
      let elements = 1n;
      for (const d of dims) elements *= BigInt(d);
      params += elements;
      let bytes: number | null = null;
      if (g && elements % BigInt(g[1]) === 0n) bytes = Number((elements / BigInt(g[1])) * BigInt(g[2]));
      else if (g)
        info.problems.push(
          `tensor ${quote(name)}: ${elements} elements is not a multiple of ${g[0]}'s block of ${g[1]}`,
        );
      const type = g ? g[0] : `unknown(${t})`;
      if (!g) unknown.push(t);
      info.types[type] = (info.types[type] ?? 0) + 1;
      info.tensors.push({ name, type, dims, offset, bytes });
    }
    info.parameters = params.toString();
    info.dataOffset = Math.ceil(c.pos / info.alignment) * info.alignment;
    const bad = info.tensors.filter((t) => t.bytes !== null && info.dataOffset + t.offset + t.bytes > src.size);
    if (bad.length)
      info.problems.push(
        `${bad.length} tensors extend past the end of the file (the first is ${quote(bad[0]!.name)}): the file is cut short`,
      );
    const unaligned = info.tensors.filter((t) => t.offset % info.alignment! !== 0);
    if (unaligned.length) info.problems.push(`${unaligned.length} tensors are not at a multiple of ${info.alignment}`);
  } catch (e) {
    info.notes.push(`GGUF header: ${(e as Error).message}; what follows was not read`);
  } finally {
    // also after a return above
    if (unknown.length)
      info.notes.unshift(
        `${unknown.length} tensors have a type this reader does not know, so their sizes are not given (the first is type ${unknown[0]})`,
      );
    info.notes = capNotes([...ggufFaults(info, c.oddBools), ...info.notes]);
    info.problems = capNotes(info.problems);
  }
  return info;
}

/** The bits of one element, by dtype: every dtype of the safetensors library, version 0.8.0 (Dtype and
 * its bitsize in tensor.rs). */
const ST_BITS: Record<string, number> = {
  F4: 4,
  F6_E2M3: 6,
  F6_E3M2: 6,
  BOOL: 8,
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

/** A list of whole numbers from 0 up, each exact as a JavaScript number. */
const wholes = (x: unknown): x is number[] => Array.isArray(x) && x.every((n) => Number.isSafeInteger(n) && n >= 0);

/** Adds the entries of a safetensors header's __metadata__, which the format has as a map from text to
 * text. Of the other values the first LIMITS.metadataKeys are shown, each as the JSON text the file
 * has for it, up to NAME_CAP characters: a parsed number can differ from that text, and writing a
 * deeply nested value again needs recursion. `repeats` says that the header repeats a name. */
function safetensorsMetadata(info: ModelInfo, header: string, meta: unknown, repeats: boolean): void {
  if (meta === undefined || meta === null) return; // the library reads null as no metadata
  if (typeof meta !== "object" || Array.isArray(meta)) {
    info.notes.push(`the header's __metadata__ is ${jsonKind(meta)}, not an object of text values; it is not shown`);
    return;
  }
  const rows = new Map<string, { key: string; type: string; value: string }>();
  let others = 0;
  for (const key of Object.keys(meta)) {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value === "string") info.metadata.push({ key, type: "string", value });
    else if (others++ < LIMITS.metadataKeys) {
      const row = { key, type: "other", value: "" };
      rows.set(key, row);
      info.metadata.push(row);
    }
  }
  if (!others) return;
  let at = -1;
  for (const m of members(header, header.indexOf("{"))) if (m.name === "__metadata__") at = m.start;
  // of a repeated name the last entry is shown, as JSON.parse has it, so then every member is looked at
  let left = repeats ? Number.POSITIVE_INFINITY : rows.size;
  for (const m of members(header, at)) {
    const row = rows.get(m.name);
    if (row) row.value = header.slice(m.start, m.end);
    if (row && --left === 0) break;
  }
  let cut = 0;
  for (const row of rows.values()) {
    if (row.value.length <= NAME_CAP) continue;
    row.value = row.value.slice(0, NAME_CAP);
    cut++;
  }
  const shown = others > rows.size ? `the first ${rows.size} are` : "they are";
  const how = cut ? `, ${cut} of them cut to ${NAME_CAP} characters` : "";
  info.notes.push(
    `${others} metadata values are not text, as the format has them; ${shown} shown as their JSON text${how}`,
  );
}

/** Says where the tensors do not fill the data as the safetensors library requires (validate in tensor.rs,
 * 0.8.0): the first starts at 0, each of the others where the one before it ends, and the last ends the
 * file. The result shows nothing else of the bytes that no tensor has, so they are a limitation. A tensor
 * that ends before it starts, or past the end of the data, has a problem of its own. */
function safetensorsLayout(info: ModelInfo, dataSize: number): void {
  // by start, then size: an empty tensor may start where the next one does
  const tensors = info.tensors.filter((t) => t.bytes! >= 0);
  tensors.sort((a, b) => a.offset - b.offset || a.bytes! - b.bytes!);
  let gaps = 0;
  let missed = 0;
  let firstGap = 0;
  let inside = 0;
  let firstInside = 0;
  let at = 0;
  for (const t of tensors) {
    const start = Math.min(t.offset, dataSize);
    if (start > at) {
      if (!gaps++) firstGap = at;
      missed += start - at;
    } else if (t.offset < at && !inside++) firstInside = t.offset;
    at = Math.max(at, t.offset + t.bytes!);
  }
  // positions and not names, so that these lines hold no text of the file
  if (gaps)
    info.notes.push(
      `${missed} bytes before or between the tensors belong to none of them (gaps: ${gaps}, the first at byte ${firstGap} of the data)`,
    );
  if (at < dataSize) info.notes.push(`the last ${dataSize - at} bytes of the file belong to no tensor`);
  if (inside)
    info.problems.push(
      `${inside} tensors start inside the bytes of an earlier one (the first at byte ${firstInside} of the data)`,
    );
}

export function safetensorsInfo(src: Source): ModelInfo {
  const info: ModelInfo = {
    format: "safetensors",
    fileSize: src.size,
    version: null,
    endian: null,
    alignment: null,
    tensorCount: 0,
    dataOffset: 0,
    metadata: [],
    tensors: [],
    parameters: "0",
    types: {},
    problems: [],
    notes: [],
  };
  try {
    const len = new DataView(src.read(0, 8).buffer).getBigUint64(0, true);
    if (len > BigInt(LIMITS.safetensorsHeader) || 8 + Number(len) > src.size)
      throw new Error(`a header of ${len} bytes (limit ${LIMITS.safetensorsHeader}, file ${src.size})`);
    const n = Number(len);
    info.dataOffset = 8 + n;
    const text = new TextDecoder("utf-8").decode(src.read(8, n));
    const json = JSON.parse(text) as Record<string, unknown>;
    const repeats = repeatsName(text, json);
    if (repeats)
      info.notes.push("the header gives a name more than once in one object; what is shown is the last entry of each");
    safetensorsMetadata(info, text, json.__metadata__, repeats);
    let params = 0n;
    let unread = 0;
    let cut = false;
    const dataSize = src.size - info.dataOffset;
    for (const [name, raw] of Object.entries(json)) {
      if (name === "__metadata__") continue;
      const t = raw as { dtype?: unknown; shape?: unknown; data_offsets?: unknown } | null;
      if (
        !t ||
        typeof t.dtype !== "string" ||
        !wholes(t.shape) ||
        !wholes(t.data_offsets) ||
        t.data_offsets.length !== 2
      ) {
        info.problems.push(`tensor ${quote(name)}: not a dtype, a shape of whole numbers and two data_offsets`);
        unread++;
        continue;
      }
      if (t.shape.length > LIMITS.safetensorsDims) {
        info.problems.push(`tensor ${quote(name)}: ${t.shape.length} dimensions (limit ${LIMITS.safetensorsDims})`);
        unread++;
        continue;
      }
      if (info.tensors.length >= LIMITS.tensors) {
        info.notes.push(`more than ${LIMITS.tensors} tensors; the rest were not read`);
        cut = true;
        break;
      }
      const [start, end] = t.data_offsets as [number, number];
      let elements = 1n;
      for (const d of t.shape) elements *= BigInt(d);
      params += elements;
      if (Object.hasOwn(ST_BITS, t.dtype)) {
        const bits = elements * BigInt(ST_BITS[t.dtype]!);
        if (bits % 8n !== 0n)
          info.problems.push(`tensor ${quote(name)}: ${elements} ${t.dtype} elements do not fill whole bytes`);
        else if (bits / 8n !== BigInt(end - start))
          info.problems.push(
            `tensor ${quote(name)}: ${elements} ${t.dtype} elements do not fill its ${end - start} bytes`,
          );
      } else info.problems.push(`tensor ${quote(name)}: unknown dtype ${quote(t.dtype)}`);
      if (!(end >= start) || end > dataSize)
        info.problems.push(`tensor ${quote(name)}: bytes ${start} to ${end} lie outside the data`);
      setOwn(info.types, t.dtype, (Object.hasOwn(info.types, t.dtype) ? info.types[t.dtype]! : 0) + 1);
      info.tensors.push({ name, type: t.dtype, dims: t.shape, offset: start, bytes: end - start });
    }
    if (unread)
      info.notes.push(`tensors not read (see problems), and not counted in tensorCount or parameters: ${unread}`);
    // a tensor that was not read may be the one that fills a gap
    if (!unread && !cut) safetensorsLayout(info, dataSize);
    info.tensors.sort((a, b) => a.offset - b.offset);
    info.tensorCount = info.tensors.length;
    info.parameters = params.toString();
  } catch (e) {
    info.notes.push(`safetensors header: ${(e as Error).message}`);
  }
  info.problems = capNotes(info.problems);
  return info;
}
