// identify.file and inventory.native: what a file is, and what a native binary links, exports and
// imports, for ELF, PE, Mach-O (thin and universal) and WebAssembly in one shape. Built on core's
// bounds-checked parsers; every list says whether it is complete.

import { CoreError } from "@re4exa/core/errors";
import { sliceArch } from "@re4exa/core/probes/arch";
import { NATIVE_CAP, type NativeList, parseElf } from "@re4exa/core/probes/builtin/elf";
import { IDENTIFY_HEAD, identifyBytes } from "@re4exa/core/probes/builtin/identify";
import { parseMachO, withoutTrie } from "@re4exa/core/probes/builtin/macho";
import { parsePe } from "@re4exa/core/probes/builtin/pe";
import { parseWasm } from "@re4exa/core/probes/builtin/wasm";
import { NATIVE_NAME_CAP } from "@re4exa/core/probes/util";
import "../errors.ts";
import { fatSlices, layout, notMacho, pastEnd, sliceNames } from "../readers/layout.ts";
import { capNotes, prefixNotes } from "../readers/limits.ts";
import { symbols } from "../readers/symbols.ts";
import { readHead, target } from "./file.ts";
import type { Operation, OpResult } from "./types.ts";

const ALL = ["linux", "darwin", "win32"] as const;

// One spelling per architecture, shared with the core verifier so reax's facts and its checks agree.
const arch = sliceArch;

export interface NameList {
  count: number;
  names: string[];
  /** Every name is listed: none cut by the limit, and the parser read the whole table. */
  complete: boolean;
}

export interface NativeSlice {
  arch: string;
  bits: number;
  kind: string;
  interpreter: string | null;
  /** The library's name for itself: ELF DT_SONAME, the DLL name in a PE export directory, or a
   * Mach-O install name (LC_ID_DYLIB). Not a link; a Mach-O install name can carry the path of the
   * machine it was built on. Null when the file declares none. */
  ownName: string | null;
  /** Shared libraries or DLLs loaded at start-up. */
  links: string[];
  /** False when a library can be missing from `links`: the table that names them was not read whole (a cut or
   * damaged file, or a limit). */
  linksComplete: boolean;
  exports: NameList;
  imports: NameList;
  markers: string[];
}

function list(names: string[], total: number, parserComplete: boolean, limit: number): NameList {
  const sorted = [...names].sort();
  return {
    count: total,
    names: sorted.slice(0, limit),
    complete: parserComplete && sorted.length === total && total <= limit,
  };
}

/** Whether core's parser gives a list whole. */
const whole = (r: { incomplete?: NativeList[] }, l: NativeList) => !r.incomplete?.includes(l);

/** `limitations` names only what could not be read. A list that core cut at its own limit was read and counted: its
 * complete field says that names are missing. `cuts` says what that field cannot, for inventory.native, which shows the
 * lists: that not every marker is given, or that exports are counted and none is named. */
export function inventoryBytes(
  b: Uint8Array,
  format: string,
  limit: number,
): { slices: NativeSlice[]; limitations: string[]; cuts?: string[] } {
  const limitations: string[] = [];
  if (format === "elf") {
    const e = parseElf(b, NATIVE_NAME_CAP); // past it a list says it is not complete
    const lay = layout(b, "elf")[0]!;
    const outside = pastEnd(lay.segments, b.length);
    return {
      slices: [
        {
          arch: arch(e.machine),
          bits: e.bits,
          kind: e.type === "dyn" && !e.interpreter ? "shared-object" : e.type === "dyn" ? "executable (PIE)" : e.type,
          interpreter: e.interpreter,
          ownName: e.soname,
          links: [...e.needed].sort(),
          linksComplete: !outside && whole(e, "links"),
          exports: list(e.exports.first, e.exports.count, whole(e, "exports"), limit),
          imports: list(e.imports.first, e.imports.count, whole(e, "imports"), limit),
          markers: e.markers,
        },
      ],
      limitations: [
        ...e.notes,
        ...lay.notes,
        ...(outside ? [`${outside} segments run past the end of the file; what they hold could not be read`] : []),
      ],
    };
  }
  if (format === "pe") {
    const p = parsePe(b);
    const imports = p.imports.flatMap((i) => i.functions.map((f) => `${i.dll}!${f}`));
    // what reax's own reader of the same tables could not read counts as well
    const own = symbols(b, "pe")[0]!;
    const read = (l: NativeList) => whole(p, l) && whole(own, l);
    return {
      slices: [
        {
          arch: arch(p.machine),
          bits: p.bits,
          kind: p.kind === "dll" ? "dll" : "executable",
          interpreter: null,
          ownName: p.exports.dll,
          links: [...new Set(p.imports.map((i) => i.dll))].sort((a, c) => a.localeCompare(c)),
          linksComplete: read("links"),
          exports: list(p.exports.names, p.exports.count, read("exports"), limit),
          imports: list(imports, imports.length, read("imports") && read("links"), limit),
          markers: p.markers,
        },
      ],
      limitations: [...p.notes, ...(own.linkage ?? [])],
    };
  }
  if (format === "macho" || format === "macho-fat") {
    let parts: ReturnType<typeof fatSlices> = [];
    if (format === "macho-fat") {
      try {
        parts = fatSlices(b);
      } catch (e) {
        throw new CoreError("bad_request", {
          field: "path",
          why: `its slices cannot be read: ${(e as Error).message}`,
        });
      }
    }
    const m = parseMachO(b);
    const names = sliceNames(m.slices.map((s) => s.cpu));
    const cuts: string[] = [];
    const slices = m.slices.map((s, i) => {
      const which = `slice ${names[i]}`;
      const part = parts[i];
      const other = part && part.offset + part.size <= b.length ? notMacho(b, part) : null;
      // as the readers of layout and symbols say it, so that the overview has it once
      if (other) limitations.push(...(parts.length > 1 ? prefixNotes(names[i]!, [other]) : [other]));
      else if (s.error) limitations.push(`${which}: ${s.error}`);
      limitations.push(...prefixNotes(which, s.notes ?? []));
      const unnamed = withoutTrie(s.exports.count);
      if (s.cuts?.includes(unnamed)) cuts.push(`${which}: ${unnamed}`);
      return {
        arch: names[i]!,
        bits: s.bits,
        kind: s.filetype === "execute" ? "executable" : s.filetype,
        interpreter: null,
        ownName: s.id,
        links: s.dylibs.map((d) => d.name).sort(),
        linksComplete: !s.error && whole(s, "links"),
        exports: list(s.exports.names, s.exports.count, s.exports.complete, limit),
        imports: list(s.imports.names, s.imports.count, s.imports.complete, limit),
        markers: s.markers,
      };
    });
    return { slices, limitations, ...(cuts.length ? { cuts } : {}) };
  }
  if (format === "wasm") {
    const w = parseWasm(b);
    const { customSections: custom, ...cut } = w.declared ?? {};
    const imports = w.imports.map((i) => `${i.module}.${i.name}`);
    const exports = w.exports.map((e) => e.name);
    return {
      slices: [
        {
          arch: "wasm32",
          bits: 32,
          kind: "module",
          interpreter: null,
          ownName: null,
          links: [...new Set(w.modules ?? w.imports.map((i) => i.module))].sort(),
          linksComplete: !cut.imports || w.modules !== undefined,
          exports: list(exports, cut.exports ?? exports.length, true, limit),
          imports: list(imports, cut.imports ?? imports.length, true, limit),
          markers: w.customSections.map((c) => `custom:${c}`),
        },
      ],
      // the layout reader's own limits are not those of the lists here; but where it stopped at one, it could not see
      // whether the module lacks a section
      limitations: layout(b, "wasm")[0]!
        .notes.filter((n) => !/^\d+ names are cut:/.test(n))
        .map((n) => n.replace(/^(more than \d+ sections);.*/s, "not checked whether a section is missing: $1")),
      ...(custom ? { cuts: [`${custom} custom sections; the markers name the first ${w.customSections.length}`] } : {}),
    };
  }
  throw new CoreError("bad_request", {
    field: "path",
    why: `a native binary (ELF, PE, Mach-O or WebAssembly), not ${format}`,
  });
}

function render(file: string, format: string, slices: NativeSlice[]): string {
  const lines = [`${file}: ${format}`];
  for (const s of slices) {
    lines.push(`- ${s.arch} ${s.bits}-bit ${s.kind}${s.interpreter ? `, interpreter ${s.interpreter}` : ""}`);
    if (s.ownName) lines.push(`  own name: ${s.ownName}`);
    const all = s.linksComplete ? "" : ", not all listed";
    lines.push(`  links (${s.links.length}${all}): ${s.links.join(", ") || "none"}`);
    const show = (label: string, l: NameList) =>
      `  ${label} (${l.count}${l.complete ? "" : ", not all listed"}): ${l.names.slice(0, 50).join(", ") || "none"}${l.names.length > 50 ? ", ..." : ""}`;
    lines.push(show("exports", s.exports), show("imports", s.imports));
  }
  return lines.join("\n");
}

export const identifyFile: Operation = {
  tool: "identify",
  name: "identify.file",
  summary: "What a file is: format, format families and MIME type, from its first 256 KiB and its name.",
  input: {
    type: "object",
    properties: { path: { type: "string", description: "File path inside the workspace", maxLength: 4096 } },
    required: ["path"],
    additionalProperties: false,
  },
  effect: "read",
  cost: "cheap",
  untrusted: true, // the file's name: behind a symlink the target chose, it is the target's text
  platforms: [...ALL],
  examples: [
    {
      title: "A universal Mach-O",
      workspace: "fixtures",
      args: { path: "hello-universal-macos-s" },
      expect: { format: "macho-fat" },
    },
    {
      title: "A PE DLL",
      workspace: "fixtures",
      args: { path: "lib-x86_64-windows-gnu-s.dll" },
      expect: { format: "pe" },
    },
  ],
  covers: ["leanrea/LEAN-C04"],
  async run(ctx, args): Promise<OpResult> {
    const t = target(ctx, args.path);
    const { bytes, size } = readHead(t.abs, IDENTIFY_HEAD);
    const id = identifyBytes(bytes, t.rel, size);
    return {
      data: { file: t.rel, size, format: id.format, families: id.families, mime: id.mime },
      text: `${t.rel}: ${id.format} (${id.families.join(", ") || "no family"}), ${size} bytes`,
      coverage: "complete",
      limitations: [],
    };
  },
};

export const inventoryNative: Operation = {
  tool: "inventory",
  name: "inventory.native",
  summary:
    "One-call inventory of a native binary: per architecture slice, its kind, interpreter, own name (soname, DLL name or install name), linked libraries, exported and imported symbols, and language markers.",
  input: {
    type: "object",
    properties: {
      path: { type: "string", description: "File path inside the workspace", maxLength: 4096 },
      limit: {
        type: "integer",
        description: "Most export or import names listed per slice",
        minimum: 1,
        maximum: 5000,
        default: 200,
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
      title: "The exports of a shared library",
      workspace: "fixtures",
      args: { path: "lib-x86_64-linux-gnu.2.28-s.so" },
      expect: {
        format: "elf",
        slices: [{ exports: { names: ["reax_add", "reax_apply", "reax_counter", "reax_mul", "reax_version"] } }],
      },
    },
    {
      title: "Both slices of a universal binary",
      workspace: "fixtures",
      args: { path: "hello-universal-macos-s" },
      expect: { format: "macho-fat", slices: [{ arch: "x86_64" }, { arch: "aarch64" }] },
    },
  ],
  covers: [
    "rea.tool/list_architectures",
    "rea.tool/inspect_native_exports",
    "rea.tool/inspect_pe_imports",
    "leanrea/LEAN-T11",
    "leanrea/LEAN-T15",
  ],
  async run(ctx, args): Promise<OpResult> {
    const t = target(ctx, args.path);
    const { bytes, size } = readHead(t.abs, NATIVE_CAP);
    const id = identifyBytes(bytes.subarray(0, IDENTIFY_HEAD), t.rel, size);
    const limit = Number(args.limit ?? 200);
    const { slices, limitations, cuts = [] } = inventoryBytes(bytes, id.format, limit);
    limitations.push(...cuts);
    const complete =
      slices.every((s) => s.linksComplete && s.exports.complete && s.imports.complete) && !limitations.length;
    // a list that core cut is longer than any limit here, so it counts too; exports that are counted and not named are
    // not cut, and have a line of their own
    const cut = slices.some((s) => (s.exports.names.length && s.exports.count > limit) || s.imports.count > limit);
    if (cut || (!complete && !limitations.length))
      limitations.push("not every name is listed: the lists whose complete field is false are cut");
    return {
      data: { file: t.rel, format: id.format, slices },
      text: render(t.rel, id.format, slices),
      coverage: complete ? "complete" : "partial",
      limitations:
        id.format === "elf"
          ? capNotes([
              "exports and imports are the dynamic symbol table; inventory.symbols also lists .symtab",
              ...limitations,
            ])
          : capNotes(limitations),
    };
  },
};
