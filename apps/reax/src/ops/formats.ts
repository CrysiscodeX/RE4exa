// Format-specific depth: inventory.notes (ELF notes) and inventory.go (Go build information and
// the pclntab function table).
import { CoreError } from "@re4exa/core/errors";
import { NATIVE_CAP } from "@re4exa/core/probes/builtin/elf";
import { IDENTIFY_HEAD, identifyBytes } from "@re4exa/core/probes/builtin/identify";
import "../errors.ts";
import { goFunctions, goRecords, goSections, MAX_CARRIED, oldTable } from "../readers/go.ts";
import { LAYOUT_FORMATS, type LayoutSlice, layout, pastEnd } from "../readers/layout.ts";
import { capNotes, prefixNotes } from "../readers/limits.ts";
import { type LoadCommand, type MachoDetail, machoDetail } from "../readers/macho.ts";
import { elfNotes } from "../readers/notes.ts";
import { peSecurity } from "../readers/peconfig.ts";
import { peResources } from "../readers/resources.ts";
import { pageStream } from "./bytes.ts";
import { readHead, target } from "./file.ts";
import { PAGE_INPUT } from "./page.ts";
import type { JsonSchema, OpContext, Operation, OpResult } from "./types.ts";

const ALL = ["linux", "darwin", "win32"] as const;
const PATH: JsonSchema = { type: "string", description: "File path inside the workspace", maxLength: 4096 };

function native(ctx: OpContext, path: unknown) {
  const t = target(ctx, path);
  const { bytes, size } = readHead(t.abs, NATIVE_CAP);
  const format = identifyBytes(bytes.subarray(0, IDENTIFY_HEAD), t.rel, size).format;
  return { ...t, bytes, size, format };
}

/** The layout, or a bad_request that says why the file's tables cannot be read. */
function tables(b: Uint8Array, format: string): LayoutSlice[] {
  try {
    return layout(b, format);
  } catch (e) {
    throw new CoreError("bad_request", { field: "path", why: `its tables cannot be read: ${(e as Error).message}` });
  }
}

export const inventoryNotes: Operation = {
  tool: "inventory",
  name: "inventory.notes",
  summary:
    "The notes of an ELF file and what the well-known ones say: GNU build ID, ABI tag (OS and minimum kernel), the property note (x86 IBT/SHSTK and ISA level, AArch64 BTI/PAC), the Go build ID and FDO packaging metadata.",
  input: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "The ABI a glibc executable was built for",
      workspace: "fixtures",
      args: { path: "hello-x86_64-linux-gnu.2.28-s" },
      expect: { notes: [{ owner: "GNU", typeName: "NT_GNU_ABI_TAG", abi: { os: "Linux", version: "2.0.0" } }] },
    },
  ],
  covers: ["rea.tool/inspect_elf_notes"],
  async run(ctx, args): Promise<OpResult> {
    const f = native(ctx, args.path);
    if (f.format !== "elf")
      throw new CoreError("bad_request", {
        field: "path",
        why: `an ELF file (notes are an ELF feature); this file is ${f.format}`,
      });
    const s = tables(f.bytes, "elf")[0]!;
    const { notes, unread } = elfNotes(f.bytes, s);
    const describe = (n: (typeof notes)[number]) =>
      n.buildId
        ? `build ID ${n.buildId}`
        : n.abi
          ? `${n.abi.os} ${n.abi.version}`
          : n.properties
            ? n.properties.map((p) => `${p.type}: ${p.values.join(", ") || "none"}`).join("; ")
            : n.goBuildId
              ? `Go build ID ${n.goBuildId}`
              : n.packaging
                ? n.packaging
                : n.attribute
                  ? `${n.attribute.name}: ${n.attribute.value}${n.descSize ? `, ${n.descSize} bytes` : ""}`
                  : `${n.descSize} bytes`;
    return {
      data: { file: f.rel, notes },
      text: [
        `${f.rel}: ${notes.length} notes`,
        ...notes.map((n) => `  ${n.in}  ${n.owner} ${n.typeName ?? `type ${n.type}`}: ${describe(n)}`),
      ].join("\n"),
      coverage: unread.length ? "partial" : "complete",
      limitations: unread,
    };
  },
};

export const inventoryResources: Operation = {
  tool: "inventory",
  name: "inventory.resources",
  summary:
    "The resources of a PE file (type, name, language, size and file offset of each) and the contents agents ask about: version information (file and product version and every StringFileInfo value such as CompanyName and OriginalFilename), string tables and the application manifest.",
  input: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "Who a Windows program says made it",
      workspace: "extra",
      args: { path: "rsrc-x86_64-windows.exe" },
      expect: {
        version: { fileVersion: "1.2.3.4", strings: { "040904b0": { CompanyName: "reax fixtures" } } },
      },
    },
  ],
  covers: ["rea.tool/inspect_pe_resources"],
  async run(ctx, args): Promise<OpResult> {
    const f = native(ctx, args.path);
    if (f.format !== "pe")
      throw new CoreError("bad_request", { field: "path", why: `a PE file (EXE or DLL); this file is ${f.format}` });
    const s = tables(f.bytes, "pe")[0]!;
    const r = peResources(f.bytes, s);
    const v = r.version;
    return {
      data: { file: f.rel, ...r },
      text: [
        `${f.rel}: ${r.resources.length} resources`,
        ...r.resources.map(
          (x) => `  ${x.type} ${x.name} lang ${x.language}: ${x.size} bytes at ${x.offset ?? "no file offset"}`,
        ),
        ...(v
          ? [
              `  version: file ${v.fileVersion}, product ${v.productVersion}`,
              ...Object.entries(v.strings).flatMap(([t, kv]) =>
                Object.entries(kv).map(([k, x]) => `    ${t} ${k}: ${x}`),
              ),
            ]
          : []),
        ...r.strings.map((x) => `  string ${x.id}: ${x.text}`),
        ...(r.manifest ? ["  manifest:", ...r.manifest.split("\n").map((l) => `    ${l}`)] : []),
      ].join("\n"),
      coverage: r.notes.length ? "partial" : "complete",
      limitations: r.notes,
    };
  },
};

export const inventoryPe: Operation = {
  tool: "inventory",
  name: "inventory.pe",
  summary:
    "A PE file's exploit mitigations and load configuration: ASLR, high-entropy ASLR, DEP, Control Flow Guard, SafeSEH and forced-integrity bits from the header, and the load configuration directory (security cookie, SEH handler table, CFG check and function table, guard flags, enclave and volatile metadata pointers).",
  input: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "Whether a Windows executable opts into ASLR and DEP",
      workspace: "fixtures",
      args: { path: "hello-x86_64-windows-gnu-s.exe" },
      expect: { mitigations: { aslr: true, dep: true } },
    },
  ],
  covers: ["rea.tool/inspect_pe_load_config"],
  async run(ctx, args): Promise<OpResult> {
    const f = native(ctx, args.path);
    if (f.format !== "pe")
      throw new CoreError("bad_request", { field: "path", why: `a PE file (EXE or DLL); this file is ${f.format}` });
    const s = tables(f.bytes, "pe")[0]!;
    const r = peSecurity(f.bytes, s);
    const m = r.mitigations;
    const lc = r.loadConfig;
    return {
      data: { file: f.rel, ...r },
      text: [
        `${f.rel}: ${m.dllCharacteristics.join(", ") || "no DLL characteristics"}`,
        `  ASLR ${m.aslr}, high-entropy ${m.highEntropyVa}, DEP ${m.dep}, CFG ${m.controlFlowGuard}, SafeSEH ${m.safeSeh ?? "n/a (64-bit)"}`,
        ...(lc
          ? [
              `  load config ${lc.version}, ${lc.size} bytes; guard flags: ${lc.guardFlags.join(", ") || "none"}`,
              ...Object.entries(lc.fields)
                .filter(([, v]) => v !== "0x0")
                .map(([k, v]) => `    ${k}: ${v}`),
            ]
          : ["  no load configuration directory"]),
      ].join("\n"),
      coverage: r.notes.length ? "partial" : "complete",
      limitations: r.notes,
    };
  },
};

/** Each slice of a thin or universal Mach-O file: its architecture, start and size. */
function machoSlices(b: Uint8Array, format: string): { arch: string; base: number; size: number }[] {
  const lay = tables(b, format);
  if (format === "macho") return [{ arch: lay[0]!.arch, base: 0, size: b.length }];
  const d = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const fat64 = d.getUint32(0, false) === 0xcafebabf;
  return lay.map((s, i) => ({
    arch: s.arch,
    base: s.base,
    size: fat64 ? Number(d.getBigUint64(8 + i * 32 + 16, false)) : d.getUint32(8 + i * 20 + 12, false),
  }));
}

/** A load command in the text of the answer: its fields, but of a long row of numbers (LC_DYSYMTAB
 * has 18) only those that are not 0. */
function commandLine(c: LoadCommand): string {
  const all = Object.entries(c.fields);
  if (!all.length) return `  ${c.cmd}: ${c.cmdsize} bytes`;
  const shown = all.length > 10 ? all.filter(([, v]) => v !== 0) : all;
  const zeros = all.length - shown.length;
  return `  ${c.cmd} ${shown.map(([k, v]) => `${k}=${v}`).join(" ")}${zeros ? ` (the other ${zeros} are 0)` : ""}`;
}

export const inventoryMacho: Operation = {
  tool: "inventory",
  name: "inventory.macho",
  summary:
    "A Mach-O file's header and every load command with its fields (of a segment only its name: inventory.segments has the rest; linked dylibs with versions, rpaths, install name, UUID, platform and minimum OS, SDK, entry point, linkedit tables, encryption), per slice, and its code signature: identifier, team, flags such as adhoc and linker-signed, hash type, entitlements, and every page hash recomputed over the file.",
  input: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "The platform and signature of an Apple Silicon executable",
      workspace: "fixtures",
      args: { path: "hello-aarch64-macos-s" },
      expect: { slices: [{ arch: "aarch64", header: { filetype: "EXECUTE" } }] },
    },
  ],
  covers: ["rea.tool/inspect_macho", "rea.tool/inspect_signature"],
  async run(ctx, args): Promise<OpResult> {
    const f = native(ctx, args.path);
    if (f.format !== "macho" && f.format !== "macho-fat")
      throw new CoreError("bad_request", { field: "path", why: `a Mach-O file; this file is ${f.format}` });
    const ranges = machoSlices(f.bytes, f.format);
    const slices: MachoDetail[] = [];
    const limitations: string[] = [];
    for (const s of ranges) {
      if (s.base + s.size > f.bytes.length) limitations.push(`${s.arch}: the slice runs past the end of the file`);
      const m = machoDetail(f.bytes.subarray(s.base, s.base + s.size), s.arch, s.base);
      if (m) {
        slices.push(m);
        limitations.push(...prefixNotes(s.arch, m.notes));
      } else limitations.push(`${s.arch}: the slice at ${s.base} has no Mach-O header and is not listed`);
    }
    const certificate = slices.some((s) => s.signature?.cms)
      ? ["the certificate was not checked, nor that it signed this file: only the hashes were"]
      : [];
    const sigLine = (s: (typeof slices)[number]) => {
      const sig = s.signature;
      if (!sig) return "  unsigned";
      const cd = sig.codeDirectories[0];
      return `  signed ${sig.cms ? "with a certificate" : "ad hoc"}${cd ? `: ${cd.identifier}${cd.team ? ` (team ${cd.team})` : ""}, ${cd.flags.join(" ") || "no flags"}, ${cd.hashType}, ${cd.pagesVerified}/${cd.codeSlots} pages match` : ""}${sig.entitlements ? ", with entitlements" : ""}`;
    };
    return {
      data: { file: f.rel, format: f.format, slices },
      text: [
        `${f.rel}: ${f.format}, ${slices.length} slice${slices.length === 1 ? "" : "s"}`,
        ...slices.flatMap((s) => [
          `${s.arch}: ${s.header.filetype} ${s.header.flags.join(" ")}`,
          ...s.loadCommands.filter((c) => c.cmd !== "LC_SEGMENT_64" && c.cmd !== "LC_SEGMENT").map(commandLine),
          sigLine(s),
        ]),
      ].join("\n"),
      coverage: limitations.length ? "partial" : "complete",
      limitations: [...capNotes(limitations), ...certificate],
    };
  },
};

export const inventoryGo: Operation = {
  tool: "inventory",
  name: "inventory.go",
  summary:
    "A Go binary's build information (Go version, main module, every dependency with version, sum and replacement, build settings such as GOOS, GOARCH and CGO_ENABLED) and its functions from the pclntab, which survive stripping, each with its address (entry; null, with a limitation, when the file does not tell it). Functions filter by name and page with offset and limit.",
  input: {
    type: "object",
    properties: {
      path: PATH,
      search: { type: "string", maxLength: 1024, description: "Keep only functions whose name contains this text" },
      ...PAGE_INPUT,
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
      title: "Which Go and modules built a stripped binary, and where main.main is",
      workspace: "extra",
      args: { path: "go-hello-x86_64-linux", search: "main.main" },
      expect: {
        go: true,
        buildInfo: { goVersion: "go1.24.7", path: "example.com/reaxgo" },
        items: [{ name: "main.main", entry: "0x491ae0" }],
      },
    },
  ],
  covers: ["rea.tool/inspect_go_binary", "leanrea/LEAN-C21", "leanrea/LEAN-C28", "leanrea/LEAN-T10"],
  async run(ctx, args): Promise<OpResult> {
    const f = native(ctx, args.path);
    if (!(LAYOUT_FORMATS as readonly string[]).includes(f.format) || f.format === "wasm")
      throw new CoreError("bad_request", { field: "path", why: `an ELF, PE or Mach-O file; this file is ${f.format}` });
    const s = tables(f.bytes, f.format)[0]!;
    const limitations = [...s.notes];
    const { own: buildInfo, carried, more } = goRecords(f.bytes, s, limitations);
    let fns: ReturnType<typeof goFunctions> = null;
    try {
      fns = goFunctions(f.bytes, s);
    } catch (e) {
      limitations.push(`the pclntab could not be read: ${(e as Error).message}`);
    }
    const q = args.search as string | undefined;
    const p = pageStream(
      (fns?.funcs ?? []).filter((x) => q === undefined || x.name.includes(q)),
      args,
    );
    const { named, empty } = goSections(f.bytes, s);
    const isGo = buildInfo !== null || named || fns?.confirmed === true;
    const outside = pastEnd(s.sections.length ? s.sections : s.segments, f.bytes.length);
    if (outside)
      limitations.push(`${outside} sections or segments run past the end of the file and could not be searched`);
    // no section of a PE file is named after what Go keeps in it, so only its bytes tell a Go program from another
    const code = isGo || f.format !== "pe" ? [] : s.sections.filter((x) => x.perms?.[2] === "x" && x.size > 0);
    const unsearched = code.length > 0 && code.every((x) => x.offset === null || x.fileSize === 0);
    if (unsearched)
      limitations.push(
        "the program's code has no bytes in this file, so it could not be searched in full for Go's build information and function table",
      );
    // a function table that nothing ties to the program may be data it carries
    const table = isGo ? null : (fns?.at ?? null);
    const old = isGo ? null : oldTable(f.bytes, s);
    if (old !== null && (table === null || old < table))
      limitations.push(
        `a function table of Go 1.2 to 1.15 is at file offset ${old}; without build information or a section named after it, it is not known whether it is this program's`,
      );
    else if (table !== null)
      limitations.push(
        `a Go function table is at file offset ${table}, but no section is named after it and no module data points at it, so it is not known whether it is this program's`,
      );
    const go = isGo || (unsearched || table !== null || old !== null ? null : false);
    if (go && !buildInfo)
      limitations.push(
        empty === null
          ? "no build information (Go before 1.13, or removed)"
          : `the section ${empty} has no bytes in this file: the build information was not read`,
      );
    if (buildInfo?.goVersion === null) limitations.push("build information is there, but it names no Go version");
    if (go && !fns) limitations.push("no pclntab of Go 1.16 or later could be read: functions are not listed");
    if (fns) limitations.push(...fns.unread);
    if (f.format === "macho-fat") limitations.push("only the first slice of a universal binary is read");
    if (more)
      limitations.push(
        `more than ${MAX_CARRIED} build information records of other Go programs are in the file; the first ${MAX_CARRIED} are listed`,
      );
    const count = fns?.version
      ? `${fns.funcs.length} functions${q !== undefined ? `, ${p.page.total} matching` : ""}`
      : "functions not listed";
    const others = carried.map(
      (x) => `  carries ${x.goVersion}${x.path ? ` ${x.path}` : ""} at file offset ${x.offset}`,
    );
    const functions = p.items.map((x) => `  ${x.entry ?? "-"}  ${x.name}`);
    const text = go
      ? [
          `${f.rel}: Go ${buildInfo?.goVersion ?? "(version unknown)"}${buildInfo?.path ? `, ${buildInfo.path}` : ""}; ${count}`,
          ...(buildInfo?.deps ?? []).map(
            (d) => `  dep ${d.path} ${d.version}${d.replace ? ` => ${d.replace.path} ${d.replace.version}` : ""}`,
          ),
          ...(buildInfo?.settings ?? []).map((x) => `  build ${x.key}=${x.value}`),
          ...others,
          ...functions,
        ]
      : go === null
        ? [`${f.rel}: not known to be a Go binary${fns ? `; ${count}` : ""}`, ...others, ...functions]
        : carried.length
          ? [`${f.rel}: not a Go binary, but it carries ${more ? "more than " : ""}${carried.length}:`, ...others]
          : [`${f.rel}: not a Go binary (no build information and no pclntab)`];
    return {
      data: { file: f.rel, go, buildInfo, carried, pclntab: fns?.version ?? null, items: p.items, page: p.page },
      text: text.join("\n"),
      coverage: limitations.length ? "partial" : "complete",
      limitations: capNotes(limitations),
    };
  },
};
