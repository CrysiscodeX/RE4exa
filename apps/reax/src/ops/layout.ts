// inventory.segments, read.address and read.entropy: where a binary's parts are, how its addresses
// map to file offsets, and how random its bytes look.
import { CoreError } from "@re4exa/core/errors";
import { normalizeArch, sliceArch } from "@re4exa/core/probes/arch";
import { NATIVE_CAP } from "@re4exa/core/probes/builtin/elf";
import { IDENTIFY_HEAD, identifyBytes } from "@re4exa/core/probes/builtin/identify";
import "../errors.ts";
import {
  addressToOffset,
  entropy,
  isObjectFile,
  LAYOUT_FORMATS,
  type LayoutSlice,
  layout,
  offsetToAddress,
  pastEnd,
  type Region,
  sectionEntropy,
  sectionsWith,
} from "../readers/layout.ts";
import { capNotes, prefixNotes, quote } from "../readers/limits.ts";
import { pageStream, SCAN_CAP } from "./bytes.ts";
import { ForwardReader, readHead, target } from "./file.ts";
import { PAGE_INPUT } from "./page.ts";
import type { JsonSchema, OpContext, Operation, OpResult } from "./types.ts";

const ALL = ["linux", "darwin", "win32"] as const;
const PATH: JsonSchema = { type: "string", description: "File path inside the workspace", maxLength: 4096 };
export const ARCH: JsonSchema = {
  type: "string",
  maxLength: 32,
  description: "Which slice of a universal binary, by its arch (arm64 is aarch64); the first slice if omitted",
};

interface Loaded {
  rel: string;
  abs: string;
  format: string;
  size: number;
  /** An ELF object file: an address is an offset in a section. */
  object: boolean;
  slices: LayoutSlice[];
}

function layoutOf(ctx: OpContext, path: unknown): Loaded {
  const t = target(ctx, path);
  const { bytes, size } = readHead(t.abs, NATIVE_CAP);
  const format = identifyBytes(bytes.subarray(0, IDENTIFY_HEAD), t.rel, size).format;
  if (!(LAYOUT_FORMATS as readonly string[]).includes(format))
    throw new CoreError("bad_request", {
      field: "path",
      why: `a native binary (ELF, PE, Mach-O or WebAssembly); this file is ${format}`,
    });
  try {
    return { ...t, format, size, object: isObjectFile(bytes, format), slices: layout(bytes, format) };
  } catch (e) {
    throw new CoreError("bad_request", { field: "path", why: `its tables cannot be read: ${(e as Error).message}` });
  }
}

/** The slice an `arch` argument asks for: the one it names, in any spelling (arm64#2 is aarch64#2). When the file has
 * no such slice, the first of the same architecture: arm64 and arm64e each find the only arm slice of a file, and the
 * result's `arch` says which kind it is. A slice's name does not say which version of 32-bit arm code it holds: armv7
 * and the like find the only slice of such code, and none where there are several. */
export function pickSlice<T extends { arch: string }>(slices: readonly T[], arch: unknown): T {
  if (arch === undefined) return slices[0]!;
  const [word = "", ...place] = String(arch).split("#");
  const name = [sliceArch(word), ...place].join("#");
  const version = sliceArch(word) === "arm" && word.trim().toLowerCase() !== "arm";
  const arm = slices.filter((x) => normalizeArch(x.arch.split("#")[0]!) === "arm");
  const s =
    version && arm.length > 1
      ? undefined
      : (slices.find((x) => x.arch === name) ?? slices.find((x) => normalizeArch(x.arch) === normalizeArch(name)));
  if (!s) throw new CoreError("bad_request", { field: "arch", why: `one of ${slices.map((x) => x.arch).join(", ")}` });
  return s;
}

/** How many of the slices that were not looked at are named. */
const OTHERS_CAP = 8;

/** What an answer about one slice of a file did not read when no `arch` was given: the file's other slices. */
export function otherSlices<T extends { arch: string }>(slices: readonly T[], s: T, arch: unknown): string[] {
  if (arch !== undefined || slices.length < 2) return [];
  const others = slices.filter((x) => x !== s).map((x) => x.arch);
  const more = others.length - OTHERS_CAP;
  const named = `${others.slice(0, OTHERS_CAP).join(", ")}${more > 0 ? `, and ${more} more` : ""}`;
  return [`only the ${s.arch} slice was looked at; the file also has ${named}: name one with arch`];
}

/** Which of a file's several slices loads a file offset. They lie apart, so only the last that starts at or before the
 * offset can. */
function sliceAt(slices: readonly LayoutSlice[], offset: number): LayoutSlice | undefined {
  if (slices.length < 2) return undefined;
  const start = Math.max(...slices.map((x) => x.base).filter((base) => base <= offset));
  return slices.find((x) => x.base === start && offsetToAddress(x, offset).addr !== null);
}

/** How many of the sections that have one address of an object file are named. */
const PLACE_CAP = 20;

/** read.address for an ELF object file, by address or (when that is null) by file offset. An address
 * is an offset in a section there, so every loaded section that is longer has it: where several do,
 * none is picked. */
function inObject(l: Loaded, s: LayoutSlice, addr: bigint | null, from: number): OpResult {
  const byAddress = addr !== null;
  const asked = byAddress ? `0x${addr.toString(16)}` : `file offset ${from}`;
  const found = byAddress
    ? sectionsWith(s, addr)
    : s.sections.filter((x) => x.offset !== null && from >= x.offset && from < x.offset + x.fileSize);
  /** Where the address is in the file, if this section has bytes there. */
  const offsetIn = (x: Region, at: bigint): number | null => {
    if (x.offset === null || at >= BigInt(x.fileSize)) return null;
    const o = x.offset + Number(at);
    return o < l.size ? o : null;
  };
  const addressIn = (x: Region) => `0x${(from - x.offset!).toString(16)}`;
  const describe = (x: Region) => {
    if (!byAddress) return `${addressIn(x)} in it`;
    const o = offsetIn(x, addr);
    return o === null ? "no bytes in the file" : `file offset ${o}`;
  };
  const one = found.length === 1 ? found[0]! : null;
  const offset = byAddress ? one && offsetIn(one, addr) : from;
  const address = byAddress ? asked : one && addressIn(one);
  const more = found.length - PLACE_CAP;
  const several =
    found.length > 1
      ? `${byAddress ? `${asked} is an offset in a section, and ${found.length} sections have it` : `${asked} is in ${found.length} sections`}: ${found
          .slice(0, PLACE_CAP)
          .map((x) => `${quote(x.name)} (${describe(x)})`)
          .join(", ")}${more > 0 ? `, and ${more} more` : ""}; none is picked`
      : null;
  let why: string | null = null;
  if (several) why = `${found.length} sections have it`;
  else if (!one) why = byAddress ? "no loaded section is that long" : "no section holds this offset";
  else if (offset === null) why = `${quote(one.name)} has no bytes in the file there`;
  const name = one?.name ?? null;
  const answer = byAddress ? `file offset ${offset} (0x${offset?.toString(16)})` : address;
  return {
    data: { file: l.rel, arch: s.arch, address, offset, segment: name, section: name, why },
    text: `${l.rel} ${s.arch}: ${several ?? `${asked} -> ${why ?? `${answer}, in ${name}`}`}`,
    coverage: several || s.notes.length ? "partial" : "complete",
    limitations: [
      ...s.notes,
      ...(several ? [several] : []),
      `this is an object file: an address is an offset in its section${byAddress ? "; sections that are not loaded are left out" : ""}`,
    ],
  };
}

const regionLine = (g: LayoutSlice["sections"][number]) =>
  `  ${g.name || "(unnamed)"}${g.segment ? ` [${g.segment}]` : ""}  ${g.kind}  addr ${g.addr ?? "-"}  size ${g.size}  file ${g.offset ?? "-"}+${g.fileSize}  ${g.perms ?? ""}`;

export const inventorySegments: Operation = {
  tool: "inventory",
  name: "inventory.segments",
  summary:
    "The layout of a native binary, per architecture slice: its segments and sections with virtual address, size, file offset, bytes in the file, permissions, type and flags.",
  input: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "The sections of a PE DLL",
      workspace: "fixtures",
      args: { path: "lib-x86_64-windows-gnu-s.dll" },
      expect: { format: "pe", slices: [{ arch: "x86_64", sections: [{ name: ".text", addr: "0x180001000" }] }] },
    },
  ],
  covers: ["rea.tool/list_segments", "rea.tool/inspect_binary_layout"],
  async run(ctx, args): Promise<OpResult> {
    const l = layoutOf(ctx, args.path);
    const limitations = capNotes(
      l.slices.flatMap((s) => prefixNotes(s.arch, s.entryNote ? [...s.notes, s.entryNote] : s.notes)),
    );
    const text = [
      `${l.rel}: ${l.format}, ${l.slices.length} slice${l.slices.length === 1 ? "" : "s"}`,
      ...l.slices.flatMap((s) => [
        `${s.arch}${s.base ? ` at file offset ${s.base}` : ""}${s.imageBase ? `, image base ${s.imageBase}` : ""}: ${s.segments.length} segments, ${s.sections.length} sections`,
        ...(s.segments.length ? [" segments:", ...s.segments.map(regionLine)] : []),
        " sections:",
        ...s.sections.map(regionLine),
      ]),
    ].join("\n");
    return {
      data: { file: l.rel, format: l.format, slices: l.slices },
      text,
      coverage: limitations.length ? "partial" : "complete",
      limitations,
    };
  },
};

export const readAddress: Operation = {
  tool: "read",
  name: "read.address",
  summary:
    "Map a virtual address to its file offset, or a file offset to its virtual address, through the segments that load the file, and name the section that holds it. In an ELF object file, where an address is an offset in a section, it names the sections that have it, 20 at most.",
  input: {
    type: "object",
    properties: {
      path: PATH,
      address: { type: "string", maxLength: 24, description: 'A virtual address, hex ("0x1000") or decimal' },
      offset: { type: "integer", minimum: 0, description: "A file offset" },
      arch: {
        ...ARCH,
        description:
          "Which slice of a universal binary, by its arch (arm64 is aarch64); if omitted, the offset's or the first",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "Where .text of a PE DLL starts in the file",
      workspace: "fixtures",
      args: { path: "lib-x86_64-windows-gnu-s.dll", address: "0x180001000" },
      expect: { offset: 1024, section: ".text" },
    },
  ],
  covers: ["rea.tool/address_to_file_offset"],
  async run(ctx, args): Promise<OpResult> {
    if ((args.address === undefined) === (args.offset === undefined))
      throw new CoreError("bad_request", { field: "address", why: "exactly one of address or offset" });
    const l = layoutOf(ctx, args.path);
    if (l.format === "wasm")
      throw new CoreError("bad_request", { field: "path", why: "WebAssembly has no load addresses; use file offsets" });
    const from = args.arch === undefined ? (args.offset as number | undefined) : undefined;
    const own = from === undefined ? undefined : sliceAt(l.slices, from);
    const s = own ?? pickSlice(l.slices, args.arch);
    const unread = capNotes([...(own ? [] : otherSlices(l.slices, s, args.arch)), ...s.notes]);
    if (args.address !== undefined) {
      const a = String(args.address).trim();
      if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(a))
        throw new CoreError("bad_request", { field: "address", why: 'hex ("0x...") or decimal digits' });
      const addr = BigInt(a);
      if (l.object) return inObject(l, s, addr, 0);
      const m = addressToOffset(s, addr);
      const why =
        m.region === null
          ? "no segment loads this address"
          : m.offset === null
            ? `${m.region.name} holds it only in memory (no bytes in the file)`
            : null;
      return {
        data: {
          file: l.rel,
          arch: s.arch,
          address: `0x${addr.toString(16)}`,
          offset: m.offset,
          segment: m.region?.name ?? null,
          section: m.section?.name ?? null,
          why,
        },
        text: `${l.rel} ${s.arch}: 0x${addr.toString(16)} -> ${m.offset !== null ? `file offset ${m.offset} (0x${m.offset.toString(16)})` : why}${m.section ? `, in ${m.section.name}` : ""}`,
        coverage: unread.length ? "partial" : "complete",
        limitations: unread,
      };
    }
    const offset = args.offset as number;
    if (l.object) return inObject(l, s, null, offset);
    const m = offsetToAddress(s, offset);
    const why = m.addr === null ? "no segment loads this offset" : null;
    return {
      data: {
        file: l.rel,
        arch: s.arch,
        offset,
        address: m.addr,
        segment: m.region?.name ?? null,
        section: m.section?.name ?? null,
        why,
      },
      text: `${l.rel} ${s.arch}: file offset ${offset} -> ${m.addr ?? why}${m.section ? `, in ${m.section.name}` : ""}`,
      coverage: unread.length ? "partial" : "complete",
      limitations: unread,
    };
  },
};

const round6 = (x: number) => Math.round(x * 1e6) / 1e6;

export const readEntropy: Operation = {
  tool: "read",
  name: "read.entropy",
  summary:
    "Shannon entropy (bits per byte, 0 to 8) of any file: the whole file, each block of a fixed size, and for native binaries each section's bytes. High entropy suggests compressed or encrypted data. Blocks page with offset and limit.",
  input: {
    type: "object",
    properties: {
      path: PATH,
      block: { type: "integer", minimum: 256, maximum: 1 << 20, default: 4096, description: "Block size in bytes" },
      ...PAGE_INPUT,
    },
    required: ["path"],
    additionalProperties: false,
  },
  effect: "read",
  cost: "medium",
  untrusted: true, // section names, and the file's name
  platforms: [...ALL],
  examples: [
    {
      title: "A small WebAssembly module in one block",
      workspace: "fixtures",
      args: { path: "lib-wasm32-freestanding-s.wasm" },
      expect: { size: 295, page: { total: 1 } },
    },
  ],
  covers: ["rea.tool/inspect_byte_entropy"],
  async run(ctx, args): Promise<OpResult> {
    const t = target(ctx, args.path);
    const r = new ForwardReader(t.abs);
    try {
      if (r.size > SCAN_CAP) throw new CoreError("target_too_large", { size: r.size, limit: SCAN_CAP });
      const block = args.block as number;
      const whole = new Uint32Array(256);
      const blocks = function* () {
        for (let at = 0; at < r.size; at += block) {
          const c = new Uint32Array(256);
          const end = Math.min(r.size, at + block);
          for (let p = at; p < end; p++) {
            const x = r.byte(p);
            c[x]!++;
            whole[x]!++;
          }
          yield { offset: at, size: end - at, entropy: round6(entropy(c, end - at)) };
        }
      };
      const p = pageStream(blocks(), args);
      const fileEntropy = round6(entropy(whole, r.size));
      // per-section entropy for the formats reax lays out
      let sections: { slice: string; name: string; offset: number; size: number; entropy: number }[] = [];
      const head = readHead(t.abs, Math.min(r.size, IDENTIFY_HEAD));
      const format = identifyBytes(head.bytes, t.rel, r.size).format;
      const limitations: string[] = [];
      const native = (LAYOUT_FORMATS as readonly string[]).includes(format);
      if (native && r.size > NATIVE_CAP)
        limitations.push(
          `section entropy is missing: the file is over the ${NATIVE_CAP}-byte limit for reading tables`,
        );
      if (native && r.size <= NATIVE_CAP) {
        try {
          const all = readHead(t.abs, NATIVE_CAP).bytes;
          const slices = layout(all, format);
          for (const s of slices) limitations.push(...prefixNotes(s.arch, s.notes));
          const outside = slices.reduce((n, s) => n + pastEnd(s.sections, all.length), 0);
          if (outside) limitations.push(`${outside} sections run past the end of the file; their entropy is missing`);
          const read = sectionEntropy(all, slices, 1);
          if (read.overlapping)
            limitations.push(`${read.overlapping} sections overlap others; their entropy was not computed`);
          sections = read.sections.map((x) => ({
            slice: x.slice.arch,
            name: x.section.name,
            offset: x.offset,
            size: x.section.fileSize,
            entropy: round6(x.entropy),
          }));
        } catch (e) {
          limitations.push(`section entropy is missing: the tables cannot be read (${(e as Error).message})`);
        }
      }
      const high = sections.filter((s) => s.entropy >= 7.2);
      return {
        data: { file: t.rel, size: r.size, block, entropy: fileEntropy, sections, items: p.items, page: p.page },
        text: [
          `${t.rel}: ${r.size} bytes, entropy ${fileEntropy} bits per byte; ${p.page.total} blocks of ${block}${p.page.next !== null ? `, next offset ${p.page.next}` : ""}`,
          ...(sections.length
            ? [
                `sections: ${sections.map((s) => `${s.name}=${s.entropy}`).join(", ")}`,
                ...(high.length
                  ? [`high (>= 7.2, likely compressed or encrypted): ${high.map((s) => s.name).join(", ")}`]
                  : []),
              ]
            : []),
          ...p.items.map((b) => `  ${b.offset}+${b.size}: ${b.entropy}`),
        ].join("\n"),
        coverage: limitations.length ? "partial" : "complete",
        limitations: capNotes(limitations),
      };
    } finally {
      r.close();
    }
  },
};
