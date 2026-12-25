// inventory.symbols, inventory.procedures, read.symbol and inventory.overview: what a binary names,
// where its functions are, what is at an address, and a one-call summary.
import { CoreError } from "@re4exa/core/errors";
import { NATIVE_CAP } from "@re4exa/core/probes/builtin/elf";
import { IDENTIFY_HEAD, identifyBytes } from "@re4exa/core/probes/builtin/identify";
import "../errors.ts";
import {
  hasAddress,
  LAYOUT_FORMATS,
  layout,
  offsetFinder,
  pastEnd,
  type Region,
  sectionEntropy,
} from "../readers/layout.ts";
import { capNotes, hiddenNote, prefixNotes, quote, splitNotes } from "../readers/limits.ts";
import { isIndirect, type Procedure, type Sym, type SymbolSlice, symbols } from "../readers/symbols.ts";
import { pageStream } from "./bytes.ts";
import { readHead, target } from "./file.ts";
import { ARCH, otherSlices, pickSlice } from "./layout.ts";
import { inventoryBytes } from "./native.ts";
import { PAGE_INPUT } from "./page.ts";
import type { JsonSchema, OpContext, Operation, OpResult } from "./types.ts";

const ALL = ["linux", "darwin", "win32"] as const;
const PATH: JsonSchema = { type: "string", description: "File path inside the workspace", maxLength: 4096 };
/** Most symbols of one name read.symbol gives. */
const MATCH_CAP = 1000;
/** Most sections of an object file read.symbol names for one offset. */
const PLACE_CAP = 20;
/** Most other names inventory.procedures gives for one procedure. */
const ALIAS_CAP = 20;
const SEARCH: JsonSchema = { type: "string", maxLength: 1024, description: "Keep only names containing this text" };

function load(ctx: OpContext, path: unknown) {
  const t = target(ctx, path);
  const { bytes, size } = readHead(t.abs, NATIVE_CAP);
  const format = identifyBytes(bytes.subarray(0, IDENTIFY_HEAD), t.rel, size).format;
  if (!(LAYOUT_FORMATS as readonly string[]).includes(format))
    throw new CoreError("bad_request", {
      field: "path",
      why: `a native binary (ELF, PE, Mach-O or WebAssembly); this file is ${format}`,
    });
  let slices: SymbolSlice[];
  try {
    slices = symbols(bytes, format);
  } catch (e) {
    throw new CoreError("bad_request", { field: "path", why: `its tables cannot be read: ${(e as Error).message}` });
  }
  return { ...t, bytes, size, format, slices };
}

/** What a result over these slices may claim (the rule is SymbolSlice's): partial when anything in
 * its scope was not read. `unread` adds what the operation itself could not read. A note about one of several slices
 * names it. */
function claim(slices: readonly SymbolSlice[], unread: readonly string[] = []) {
  const named = (s: SymbolSlice, notes: readonly string[]) => (slices.length > 1 ? prefixNotes(s.arch, notes) : notes);
  const own = splitNotes(unread);
  const read = splitNotes(slices.flatMap((s) => named(s, s.unread)));
  // both lists start from the same tables' notes, so what one hides the other hides too
  const hidden = hiddenNote(Math.max(own.hidden, read.hidden));
  const missing = new Set([...own.shown, ...read.shown]);
  const coverage: OpResult["coverage"] = missing.size || hidden.length ? "partial" : "complete";
  const notes = slices.flatMap((s) => named(s, s.notes));
  return { coverage, limitations: capNotes([...new Set([...missing, ...notes]), ...hidden]) };
}

/** claim() for every slice of a file: session.index stores all of them. */
export const symbolsClaim = (ctx: OpContext, path: unknown) => claim(load(ctx, path).slices);

/** A symbol's address in the text of a result, or why it has none. */
export const addressText = (x: Pick<Sym, "addr" | "defined" | "section" | "source">) =>
  x.addr ?? (x.section === "*COM*" ? "common" : isIndirect(x) ? "indirect" : x.defined ? "no address" : "undefined");

/** The same in full, for one symbol: where it is, or why it has no address. */
function whereText(x: Sym & { offset: number | null }): string {
  if (x.section === "*COM*") return "common, not placed before linking";
  if (isIndirect(x)) return "indirect, another name for a symbol";
  if (!x.defined) return `undefined${x.library ? `, from ${x.library}` : ""}`;
  return x.addr === null ? "no address" : `at ${x.addr} (file offset ${x.offset ?? "none"})`;
}

const contains = (name: string | null, q: string | undefined, fold: boolean) =>
  q === undefined || (name !== null && (fold ? name.toLowerCase().includes(q.toLowerCase()) : name.includes(q)));

export const inventorySymbols: Operation = {
  tool: "inventory",
  name: "inventory.symbols",
  summary:
    "The symbols a native binary names (ELF .symtab and .dynsym with versions, PE exports and imports, Mach-O nlist, wasm imports, exports and names): address, size, kind, binding, section and library. Filters by name, kind and defined or undefined; pages with offset and limit.",
  input: {
    type: "object",
    properties: {
      path: PATH,
      arch: ARCH,
      search: SEARCH,
      ignore_case: { type: "boolean", default: false, description: "Match search without regard to case" },
      kind: { type: "string", enum: ["any", "function", "object", "tls", "other"], default: "any" },
      defined: { type: "string", enum: ["any", "defined", "undefined"], default: "any" },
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
      title: "The functions a C++ binary defines whose names mention reax",
      workspace: "fixtures",
      args: { path: "shapes-x86_64-linux-gnu.2.28-g", search: "reax", kind: "function", defined: "defined" },
      expect: { page: { total: 2 } },
    },
  ],
  covers: ["rea.tool/list_names"],
  async run(ctx, args): Promise<OpResult> {
    const l = load(ctx, args.path);
    const s = pickSlice(l.slices, args.arch);
    const fold = args.ignore_case === true;
    const known = ["function", "object", "tls"];
    const among = (x: Sym) =>
      contains(x.name, args.search as string | undefined, fold) &&
      (args.defined === "any" || (args.defined === "defined") === x.defined);
    const want = (x: Sym) =>
      among(x) && (args.kind === "any" || x.kind === args.kind || (args.kind === "other" && !known.includes(x.kind)));
    const p = pageStream(s.symbols.filter(want), args);
    const { coverage, limitations } = claim([s], otherSlices(l.slices, s, args.arch));
    // a Mach-O file says of no undefined symbol what it is, an ELF file not of every one; a wasm import always has a kind
    const unsaid = (x: Sym) => !x.defined && x.kind === "other" && l.format !== "wasm" && among(x);
    const left = known.includes(String(args.kind)) ? s.symbols.filter(unsaid).length : 0;
    if (left)
      limitations.push(
        `${left} undefined symbols are not in this list, for the file does not say what kind they are: kind=other lists them`,
      );
    if (args.kind === "tls" && l.format.startsWith("macho"))
      limitations.push(
        "the thread-local variables that a Mach-O file names are listed as kind=object, in section __thread_vars",
      );
    return {
      data: { file: l.rel, format: l.format, arch: s.arch, items: p.items, page: p.page },
      text: [
        `${l.rel} ${s.arch}: ${p.page.total} symbols${p.page.next !== null ? `; next offset ${p.page.next}` : ""}`,
        ...p.items.map(
          (x) =>
            `  ${addressText(x)}  ${x.kind} ${x.bind}  ${x.name}${x.version ? `${x.versionHidden || !x.defined ? "@" : "@@"}${x.version}` : ""}${x.library ? `  [${x.library}]` : ""}${x.section ? `  (${x.section})` : ""}`,
        ),
      ].join("\n"),
      coverage,
      limitations,
    };
  },
};

/** The names that function symbols give the start of each procedure, beside its own: in the order of the symbol
 * table, each once. A procedure without any is not in the map. In an object file a start is an offset in a section. */
function otherNames({ symbols: syms, procedures, places }: SymbolSlice): Map<Procedure, Set<string>> {
  const starts = new Map<Region | null | undefined, Map<string, Procedure>>();
  procedures.forEach((p, i) => {
    const place = places?.procedures[i];
    const here = starts.get(place);
    if (here) here.set(p.addr, p);
    else starts.set(place, new Map([[p.addr, p]]));
  });
  const others = new Map<Procedure, Set<string>>();
  syms.forEach((x, i) => {
    if (x.kind !== "function" || !x.defined || x.addr === null || x.name === "") return;
    const place = places?.symbols[i];
    // an absolute symbol is in no section, and so is one whose section number could not be found
    if (place === null && x.section !== "*ABS*") return;
    const p = starts.get(place)?.get(x.addr);
    if (!p || p.name === x.name) return;
    const names = others.get(p);
    if (names) names.add(x.name);
    else others.set(p, new Set([x.name]));
  });
  return others;
}

export const inventoryProcedures: Operation = {
  tool: "inventory",
  name: "inventory.procedures",
  summary:
    "The procedures (functions) of a native binary with start address, size and name where known, merged from the tables reax reads: symbols, ELF .eh_frame, PE exports, .pdata, entry point, TLS, CFG and SafeSEH tables, Mach-O function starts, wasm function bodies. Finds functions in stripped binaries. Filters by any of its names; pages with offset and limit.",
  input: {
    type: "object",
    properties: {
      path: PATH,
      arch: ARCH,
      search: SEARCH,
      ignore_case: { type: "boolean", default: false, description: "Match search without regard to case" },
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
      title: "Functions of a stripped ELF executable, from its unwind table",
      workspace: "fixtures",
      args: { path: "shapes-x86_64-linux-gnu.2.28-s" },
      expect: { page: { total: 4 }, items: [{ addr: "0x10014e0", size: 43 }] },
    },
  ],
  covers: ["rea.tool/list_procedures", "rea.tool/search_procedures"],
  async run(ctx, args): Promise<OpResult> {
    const l = load(ctx, args.path);
    const s = pickSlice(l.slices, args.arch);
    const fold = args.ignore_case === true;
    const q = args.search as string | undefined;
    const others = otherNames(s);
    const found = (x: Procedure) =>
      contains(x.name, q, fold) || [...(others.get(x) ?? [])].some((name) => contains(name, q, fold));
    const p = pageStream(s.procedures.filter(found), args);
    const long = p.items.filter((x) => (others.get(x)?.size ?? 0) > ALIAS_CAP).length;
    const items: (Procedure & { aliases?: string[] })[] = p.items.map((x) => {
      const names = others.get(x);
      return names ? { ...x, aliases: [...names].slice(0, ALIAS_CAP) } : x;
    });
    const unnamed = s.procedures.filter((x) => x.name === null).length;
    const nameless = s.procedures.filter((x) => x.name === null && !others.has(x)).length;
    const more = long
      ? [`${long} of the procedures asked for have over ${ALIAS_CAP} other names; a row has the first ${ALIAS_CAP}`]
      : [];
    const { coverage, limitations } = claim([s], [...otherSlices(l.slices, s, args.arch), ...more]);
    if (q !== undefined && nameless) limitations.push(`${nameless} procedures have no name and cannot match a search`);
    return {
      data: { file: l.rel, format: l.format, arch: s.arch, items, page: p.page },
      text: [
        `${l.rel} ${s.arch}: ${p.page.total} procedures${unnamed ? ` (${unnamed} unnamed)` : ""}${p.page.next !== null ? `; next offset ${p.page.next}` : ""}`,
        ...items.map(
          (x) =>
            `  ${x.addr}  ${x.size ?? "?"} bytes${partsText(x)}  ${x.name ?? `sub_${x.addr.slice(2)}`}${x.aliases ? ` (also ${x.aliases.join(", ")})` : ""}  [${x.sources.join(",")}]${s.places ? `  (${x.section})` : ""}`,
        ),
      ].join("\n"),
      coverage,
      limitations,
    };
  },
};

/** True when an address is in a range; one whose size is not known holds at least its start. */
const holds = (x: { addr: string; size: number | null }, a: bigint) =>
  BigInt(x.addr) <= a && a < BigInt(x.addr) + BigInt(x.size ?? 1);

/** The procedure that holds an address, itself or in a part that lies apart from it; where several
 * do, the one whose range starts nearest. */
function containing(procs: Procedure[], a: bigint): Procedure | null {
  let best: Procedure | null = null;
  let from = -1n;
  for (const p of procs)
    for (const x of p.parts ? [p, ...p.parts] : [p])
      if (holds(x, a) && BigInt(x.addr) > from) {
        best = p;
        from = BigInt(x.addr);
      }
  return best;
}

/** The procedure that starts nearest, at or below an address. */
function lastStart(procs: readonly Procedure[], a: bigint): Procedure | null {
  let best: Procedure | null = null;
  for (const p of procs) {
    const start = BigInt(p.addr);
    if (start <= a && (!best || start > BigInt(best.addr))) best = p;
  }
  return best;
}

/** The nearest procedure that starts at or below an address in the same section, when its size is not
 * known: the address may be in it. */
function perhaps(last: Procedure | null, sections: Region[], a: bigint): Procedure | null {
  if (!last || last.size !== null) return null;
  const start = BigInt(last.addr);
  const both = (x: Region) =>
    x.name === last.section && x.addr !== null && [start, a].every((v) => holds({ addr: x.addr!, size: x.size }, v));
  return sections.some(both) ? last : null;
}

/** Tells whether a symbol without a size may name an address as far as the procedures go: `last` is lastStart()'s,
 * and what one that starts before it names ends there at the latest. */
const reaches = (last: Procedure | null) => {
  const start = BigInt(last?.addr ?? 0);
  return (x: Sym) => BigInt(x.addr!) >= start;
};

/** True for a symbol that names code or data at its address, not a source file, a section, a value
 * (absolute, common) or an offset in a thread's storage. */
const namesPlace = (x: Sym) =>
  x.addr !== null &&
  x.name !== "" &&
  x.section !== "*ABS*" &&
  x.section !== "*COM*" &&
  (x.kind === "function" || x.kind === "object" || (x.kind === "other" && x.section !== null));

/** Tells whether a symbol without a size may name an address: at its own address, or where both are
 * in the section it belongs to. */
function sameSection(sections: Region[], a: bigint): (x: Sym) => boolean {
  /** Where each section that holds the address starts, by the name a symbol gives it. */
  const starts = new Map<string, bigint>();
  for (const { segment, name, addr, size } of sections) {
    if (addr === null || !holds({ addr, size }, a)) continue;
    const key = segment === null ? name : `${segment},${name}`;
    const before = starts.get(key);
    if (before === undefined || BigInt(addr) < before) starts.set(key, BigInt(addr));
  }
  return (x) => BigInt(x.addr!) >= ((x.section === null ? undefined : starts.get(x.section)) ?? a);
}

/** The nearest symbol at or below an address that names code or data, and whether its size covers
 * the address (null when it has none). A symbol without a size counts only where `own` allows it;
 * if none that starts nearest may name the address, or its size ends before it, one whose size covers
 * the address does. */
function nearest(
  syms: readonly Sym[],
  a: bigint,
  own: (x: Sym) => boolean,
  names = namesPlace,
): { sym: Sym; delta: number; covers: boolean | null } | null {
  let best: Sym | null = null;
  let from = -1n;
  let around: Sym | null = null;
  let aroundFrom = -1n;
  for (const x of syms) {
    if (!names(x)) continue;
    const start = BigInt(x.addr!);
    if (start > a) continue;
    const size = BigInt(x.size ?? 0);
    if (start > aroundFrom && a < start + size) {
      around = x;
      aroundFrom = start;
    }
    if (start > from) {
      best = null;
      from = start;
    }
    if (start === from && !best && (size > 0n || own(x))) best = x;
  }
  const ended = best?.size ? a >= from + BigInt(best.size) : false;
  const sym = ended ? (around ?? best) : (best ?? around);
  if (!sym) return null;
  const delta = Number(a - BigInt(sym.addr!));
  return { sym, delta, covers: sym.size !== null && sym.size > 0 ? delta < sym.size : null };
}

type Near = ReturnType<typeof nearest>;

/** "name+0x10" for an address in a procedure ("name-0x10" in a part that lies before it), or else
 * at a symbol. */
function labelOf(proc: Procedure | null, near: Near, a: bigint): string | null {
  if (proc) {
    const delta = a - BigInt(proc.addr);
    const far = delta < 0n ? `-0x${(-delta).toString(16)}` : `+0x${delta.toString(16)}`;
    return `${proc.name || `sub_${proc.addr.slice(2)}`}${far}`;
  }
  return near && `${near.sym.name}+0x${near.delta.toString(16)}${near.covers === false ? " (past its end)" : ""}`;
}

const partsText = (p: Procedure) => {
  if (!p.parts) return "";
  const n = p.parts.length;
  return `, and ${n} ${n === 1 ? "part" : "parts"} apart from it (${p.parts.reduce((sum, x) => sum + x.size, 0)} bytes)`;
};

/** namesPlace() for an object file, where a thread's variable is at an offset in its section too. */
const namesOffset = (x: Sym) => namesPlace(x) || (x.kind === "tls" && x.name !== "");

/** True for a mapping symbol, which marks where code or data starts and names neither. */
const marks = (s: SymbolSlice, x: Sym) => x.kind === "other" && s.mapping !== undefined && s.mapping.test(x.name);

/** Every section of an object file that has a function or a symbol at an offset, functions first. */
function placesAt(s: SymbolSlice, places: NonNullable<SymbolSlice["places"]>, a: bigint) {
  const by = new Map<Region, { procs: Procedure[]; syms: Sym[] }>();
  const group = (place: Region | null | undefined) => {
    if (!place || a >= BigInt(place.size)) return undefined;
    const g = by.get(place) ?? { procs: [], syms: [] };
    by.set(place, g);
    return g;
  };
  s.procedures.forEach((p, i) => {
    group(places.procedures[i])?.procs.push(p);
  });
  s.symbols.forEach((x, i) => {
    group(places.symbols[i])?.syms.push(x);
  });
  const found = [...by].map(([place, g]) => ({
    place,
    proc: containing(g.procs, a),
    near: nearest(g.syms, a, reaches(lastStart(g.procs, a)), (x) => namesOffset(x) && !marks(s, x)),
  }));
  return [...found.filter((x) => x.proc), ...found.filter((x) => !x.proc && x.near && x.near.covers !== false)];
}

export const readSymbol: Operation = {
  tool: "read",
  name: "read.symbol",
  summary:
    "Look up a symbol or procedure: by name, its address, size, file offset and section; by address, the symbol and procedure that contain it and the offset into them.",
  input: {
    type: "object",
    properties: {
      path: PATH,
      name: { type: "string", maxLength: 4096, description: "An exact symbol name" },
      address: { type: "string", maxLength: 24, description: 'A virtual address, hex ("0x1000") or decimal' },
      arch: ARCH,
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
      title: "Where main is, and what a mid-function address belongs to",
      workspace: "fixtures",
      args: { path: "shapes-x86_64-linux-gnu.2.28-g", address: "0x10015b8" },
      expect: { procedure: { name: "main", addr: "0x10015b0" }, delta: 8 },
    },
  ],
  covers: [
    "rea.tool/address_name",
    "rea.tool/procedure_address",
    "rea.tool/procedure_info",
    "rea.tool/resolve_containing_procedure",
  ],
  async run(ctx, args): Promise<OpResult> {
    if ((args.name === undefined) === (args.address === undefined))
      throw new CoreError("bad_request", { field: "name", why: "exactly one of name or address" });
    const l = load(ctx, args.path);
    const s = pickSlice(l.slices, args.arch);
    const others = otherSlices(l.slices, s, args.arch);
    const lay = layout(l.bytes, l.format).find((x) => x.arch === s.arch) ?? layout(l.bytes, l.format)[0]!;
    const offsetOf = offsetFinder(lay);
    const { places } = s;
    const loaded = lay.sections.filter(hasAddress);
    /** The sections of a linked ELF file that are not loaded, by name; null for a name that several have. */
    const unloaded = new Map<string | null, Region | null>();
    if (!places)
      for (const x of lay.sections)
        if (x.addr !== null && x.perms === null) unloaded.set(x.name, unloaded.has(x.name) ? null : x);
    for (const x of loaded) unloaded.delete(x.name);
    const storage = lay.segments.find((g) => g.kind === "PT_TLS") ?? null;
    /** What a symbol's value is an offset in, undefined when it is an address: in an object file its section, in a
     * linked one the storage of a thread or a section that is not loaded. */
    const valueIn = (x: Sym, i: number): Region | null | undefined => {
      if (places) return places.symbols[i] ?? null;
      return x.kind === "tls" ? storage : unloaded.get(x.section);
    };
    /** Where an address is in the file, or an offset in a place. */
    const fileOffset = (addr: string | null, place: Region | null | undefined) => {
      if (addr === null) return null;
      const a = BigInt(addr);
      if (place === undefined) return l.format === "wasm" ? Number(a) : offsetOf(a);
      if (!place || place.offset === null || a >= BigInt(place.fileSize)) return null;
      const o = place.offset + Number(a);
      return o < l.size ? o : null;
    };
    if (args.name !== undefined) {
      const name = String(args.name);
      const syms: { x: Sym; place: Region | null | undefined }[] = [];
      s.symbols.forEach((x, i) => {
        if (x.name === name) syms.push({ x, place: valueIn(x, i) });
      });
      const procs = s.procedures.filter((x) => x.name === name);
      const items = syms.slice(0, MATCH_CAP).map(({ x, place }) => ({ ...x, offset: fileOffset(x.addr, place) }));
      const more =
        syms.length > MATCH_CAP ? [`${syms.length} symbols have this name; the first ${MATCH_CAP} are listed`] : [];
      const first = syms[0];
      const beside =
        first?.place === undefined
          ? s.procedures
          : s.procedures.filter((_, i) => first.place && places?.procedures[i] === first.place);
      const proc = procs[0] ?? (first?.x.addr ? containing(beside, BigInt(first.x.addr)) : null);
      const { coverage, limitations } = claim([s], [...others, ...more]);
      if (!items.length && !procs.length) {
        const c = `_${name}`;
        if (l.format.startsWith("macho") && s.symbols.some((x) => x.name === c))
          limitations.push(`the file has a symbol ${quote(c)}: in a Mach-O file the names of C functions start with _`);
        const names = otherNames(s);
        const nameless = s.procedures.filter((x) => x.name === null && !names.has(x)).length;
        if (nameless)
          limitations.push(`${nameless} procedures are listed without a name: the one asked for may be among them`);
      }
      return {
        data: {
          file: l.rel,
          arch: s.arch,
          name,
          found: items.length > 0 || procs.length > 0,
          symbols: items,
          procedure: proc,
        },
        text:
          items.length || procs.length
            ? [
                `${l.rel} ${s.arch}: ${name}`,
                ...items.map(
                  (x) =>
                    `  ${whereText(x)}  ${x.kind} ${x.bind}${x.size !== null ? `, ${x.size} bytes` : ""}${x.section ? `, in ${x.section}` : ""}  [${x.source}]`,
                ),
                ...(proc
                  ? [
                      `  procedure ${proc.addr}, ${proc.size ?? "?"} bytes${partsText(proc)} [${proc.sources.join(",")}]`,
                    ]
                  : []),
              ].join("\n")
            : `${l.rel} ${s.arch}: no symbol named ${JSON.stringify(name)}`,
        coverage,
        limitations,
      };
    }
    const a = String(args.address).trim();
    if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(a))
      throw new CoreError("bad_request", { field: "address", why: 'hex ("0x...") or decimal digits' });
    const addr = BigInt(a);
    const at = `0x${addr.toString(16)}`;
    let proc: Procedure | null = null;
    let near: Near = null;
    let place: Region | null = null;
    /** What an object file has at the offset, when that is more than one thing. */
    let several = "";
    /** Set when the procedure is only the nearest start, and its size is not known. */
    let unsure = "";
    let cut = false;
    if (places) {
      const found = placesAt(s, places, addr);
      const functions = found.filter((x) => x.proc);
      const one = functions.length === 1 ? functions[0] : found.length === 1 ? found[0] : undefined;
      if (one) ({ proc, near, place } = one);
      if (found.length > 1) {
        const list = found
          .slice(0, PLACE_CAP)
          .map((x) => `${quote(labelOf(x.proc, x.near, addr)!)} (${quote(x.place.name)})`);
        cut = found.length > PLACE_CAP;
        several = `${at} is an offset in a section, and ${found.length} sections have a symbol there: ${list.join(", ")}${cut ? `, and ${found.length - PLACE_CAP} more` : ""}; ${one ? "this result is for the first, the only function" : "none is picked: ask by name"}`;
      }
    } else {
      proc = containing(s.procedures, addr);
      const last = lastStart(s.procedures, addr);
      const [own, reach] = [sameSection(loaded, addr), reaches(last)];
      const names = (x: Sym) => namesPlace(x) && !unloaded.has(x.section) && !marks(s, x);
      near = nearest(s.symbols, addr, (x) => own(x) && reach(x), names);
      if (!proc) {
        proc = perhaps(last, loaded, addr);
        if (proc)
          unsure = `the size of ${quote(proc.name || `sub_${proc.addr.slice(2)}`)} is not known: ${at} may lie past its end, in a function this file does not list`;
      }
    }
    const label = labelOf(proc, near, addr);
    const { coverage, limitations } = claim([s], [...others, ...(cut ? [several] : [])]);
    if (several && !cut) limitations.push(several);
    if (unsure) limitations.push(unsure);
    return {
      data: {
        file: l.rel,
        arch: s.arch,
        address: at,
        offset: fileOffset(at, places ? place : undefined),
        label,
        procedure: proc,
        delta: proc ? Number(addr - BigInt(proc.addr)) : null,
        symbol: near?.sym ?? null,
        symbolDelta: near?.delta ?? null,
        symbolCovers: near?.covers ?? null,
      },
      text: `${l.rel} ${s.arch}: ${label || !several ? `${at} is ${label ?? "in no known procedure or symbol"}${proc?.parts?.some((x) => holds(x, addr)) ? ", in a part that lies apart from it" : unsure ? ", if it is that long: its size is not known" : ""}` : several}`,
      coverage,
      limitations,
    };
  },
};

export const inventoryOverview: Operation = {
  tool: "inventory",
  name: "inventory.overview",
  summary:
    "One call for a first look at a native binary: per slice its architecture, kind, entry point, links, how many sections, segments, symbols (defined and undefined) and procedures it has, and which sections look compressed or encrypted.",
  input: { type: "object", properties: { path: PATH }, required: ["path"], additionalProperties: false },
  effect: "read",
  cost: "cheap",
  untrusted: true,
  platforms: [...ALL],
  examples: [
    {
      title: "A first look at a Linux shared library",
      workspace: "fixtures",
      args: { path: "lib-x86_64-linux-gnu.2.28-s.so" },
      expect: { format: "elf", slices: [{ arch: "x86_64", kind: "shared-object" }] },
    },
  ],
  covers: ["rea.tool/binary_overview"],
  async run(ctx, args): Promise<OpResult> {
    const l = load(ctx, args.path);
    const inv = inventoryBytes(l.bytes, l.format, 50);
    const lay = layout(l.bytes, l.format);
    const random = sectionEntropy(l.bytes, lay, 256);
    const slices = l.slices.map((s, i) => {
      const n = inv.slices[i];
      const g = lay[i]!;
      return {
        arch: s.arch,
        kind: n?.kind ?? null,
        entry: g.entry,
        links: n?.links ?? [],
        sections: g.sections.length,
        segments: g.segments.length,
        symbols: {
          defined: s.symbols.filter((x) => x.defined).length,
          undefined: s.symbols.filter((x) => !x.defined).length,
        },
        procedures: { total: s.procedures.length, named: s.procedures.filter((p) => p.name !== null).length },
        highEntropySections: random.sections
          .filter((x) => x.slice === g && x.entropy >= 7.2)
          .map((x) => x.section.name),
      };
    });
    // every limitation inventoryBytes gives names something it could not read
    const unread = [...inv.limitations];
    const outside = lay.reduce((n, g) => n + pastEnd(g.sections, l.bytes.length), 0);
    if (outside) unread.push(`${outside} sections run past the end of the file; their entropy could not be computed`);
    if (random.overlapping)
      unread.push(`${random.overlapping} sections overlap others; their entropy was not computed`);
    if (!unread.length && !inv.slices.every((x) => x.linksComplete)) unread.push("the links could not all be read");
    for (const g of lay) if (g.entryNote) unread.push(`${g.arch}: ${g.entryNote}`);
    return {
      data: { file: l.rel, format: l.format, size: l.size, slices },
      text: [
        `${l.rel}: ${l.format}, ${l.size} bytes, ${slices.length} slice${slices.length === 1 ? "" : "s"}`,
        ...slices.map(
          (s) =>
            `  ${s.arch} ${s.kind ?? ""}${s.entry ? `, entry ${s.entry}` : ""}: ${s.sections} sections, ${s.segments} segments; ${s.symbols.defined} defined and ${s.symbols.undefined} undefined symbols; ${s.procedures.total} procedures (${s.procedures.named} named); links ${s.links.join(", ") || "none"}${s.highEntropySections.length ? `; high entropy: ${s.highEntropySections.join(", ")}` : ""}`,
        ),
      ].join("\n"),
      ...claim(l.slices, unread),
    };
  },
};
