// pe.info: COFF and optional headers, sections, import directory (DLLs and functions), delay
// imports, export directory, and the CLR header marker for .NET assemblies.

import type { Json } from "../../evidence/jcs.ts";
import { type AssayProbe, asciiAt, fail, NATIVE_NAME_CAP, u16, u32, u64parts } from "../util.ts";
import { libFindings, NAME_BYTES, NATIVE_CAP, NativeBudget, type NativeList, pastCap, Unread } from "./elf.ts";

/** Section headers read: the Windows loader's limit, by Microsoft's PE specification. */
const SECTIONS = 96;
/** Longest DLL name kept, in bytes: a Windows file name has at most 255 characters. */
const DLL_NAME_BYTES = 256;
/** Descriptors read from each import directory. */
const DLLS = 4096;
const CUT = `a DLL's to ${DLL_NAME_BYTES} bytes, a function's to ${NAME_BYTES}`;

const MACHINES: Record<number, string> = {
  332: "i386",
  34404: "amd64",
  43620: "arm64",
  448: "arm",
  452: "armnt",
  512: "ia64",
  20580: "riscv64",
};
const SUBSYSTEMS: Record<number, string> = {
  1: "native",
  2: "windows-gui",
  3: "windows-cui",
  7: "posix-cui",
  9: "windows-ce-gui",
  10: "efi-application",
  11: "efi-boot-driver",
  12: "efi-runtime-driver",
  14: "xbox",
  16: "windows-boot-application",
};

export interface PeInfo {
  machine: string;
  bits: 32 | 64;
  kind: "exe" | "dll";
  subsystem: string;
  timestamp: number;
  timestampIso: string;
  entryRva: number;
  sections: string[];
  imports: { dll: string; functions: string[]; delay?: boolean }[];
  /** A function exported without a name is given, and counted, as #ordinal. */
  exports: { dll: string | null; count: number; names: string[] };
  markers: string[];
  /** What could not be read. */
  notes: string[];
  /** The lists given only up to a limit, with how many the file has; absent when none is. */
  cuts?: string[];
  /** The lists that hold less than the file has; absent when each is whole. */
  incomplete?: NativeList[];
}

/** A descriptor of an import directory: its DLL's name and function table, as the file has them
 * (0: none), and what turns such a value into an RVA. */
interface ReadDll {
  name: number;
  table: number;
  toRva: (v: number) => number;
}

export function parsePe(b: Uint8Array): PeInfo {
  if (!asciiAt(b, 0, "MZ")) fail("not a PE file (no MZ header)");
  const lf = u32(b, 0x3c);
  if (!asciiAt(b, lf, "PE\0\0")) fail("PE signature not found");
  const coff = lf + 4;
  const machine = u16(b, coff);
  const nsec = u16(b, coff + 2);
  const ts = u32(b, coff + 4);
  const optSize = u16(b, coff + 16);
  const chars = u16(b, coff + 18);
  const opt = coff + 20;
  const magic = u16(b, opt);
  if (magic !== 0x10b && magic !== 0x20b) fail("PE: unknown optional header magic", { magic });
  const plus = magic === 0x20b;
  const entryRva = u32(b, opt + 16);
  const imageBase = plus ? u64parts(b, opt + 24) : { hi: 0, lo: u32(b, opt + 28) };
  const subsystem = u16(b, opt + 68);
  const nrva = Math.min(u32(b, opt + (plus ? 108 : 92)), 16);
  const ddBase = opt + (plus ? 112 : 96);
  const dirs: { rva: number; size: number }[] = [];
  for (let i = 0; i < nrva; i++) {
    // the count alone says how many there are, as in LLVM's reader: also past the optional header's
    // declared size, where the section table can overlap them
    if (ddBase + i * 8 + 8 > b.length) break;
    dirs.push({ rva: u32(b, ddBase + i * 8), size: u32(b, ddBase + i * 8 + 4) });
  }
  const secs: { name: string; va: number; vsize: number; raw: number; rawSize: number }[] = [];
  const secBase = opt + optSize;
  for (let i = 0; i < Math.min(nsec, SECTIONS); i++) {
    const o = secBase + i * 40;
    const nameBytes = b.subarray(o, o + 8);
    if (nameBytes.length < 8) fail("PE: section table past end");
    let e = 0;
    while (e < 8 && nameBytes[e] !== 0) e++;
    secs.push({
      name: Buffer.from(nameBytes.subarray(0, e)).toString("latin1"),
      vsize: u32(b, o + 8),
      va: u32(b, o + 12),
      rawSize: u32(b, o + 16),
      raw: u32(b, o + 20),
    });
  }
  const unread = new Unread();
  if (dirs.length < nrva)
    unread.add(
      `the file ends inside its data directories: ${nrva}, of which the first ${dirs.length} were read`,
      // directory 13, the delay-load imports, is the last one that gives names
      ...(dirs.length > 13 ? [] : (["links", "exports", "imports"] as const)),
    );
  if (nsec > SECTIONS)
    unread.add(
      `exports and imports may be missing: ${nsec} sections, of which the first ${SECTIONS} were read`,
      "links",
      "exports",
      "imports",
    );
  /** The file offset of an RVA, or -1. RVA 0 is the file's own header: tables use it for "none". */
  const rva = (r: number): number => {
    if (r <= 0) return -1;
    for (const s of secs) {
      const span = Math.max(s.vsize, s.rawSize);
      if (r >= s.va && r < s.va + span) {
        const off = s.raw + (r - s.va);
        return off < b.length ? off : -1;
      }
    }
    return r < (secs[0]?.va ?? 0) && r < b.length ? r : -1;
  };
  const budget = new NativeBudget(b.length);
  let cutNames = 0;
  /** The name at a file offset, "" once the budget for names is spent. */
  const nameAt = (o: number, max = NAME_BYTES): string => {
    const s = budget.name(b, o, b.length, max);
    if (!s || s.cut) cutNames++;
    return s?.text ?? "";
  };
  const str = (r: number, max = NAME_BYTES): string | null => {
    const o = rva(r);
    return o >= 0 ? nameAt(o, max) : null;
  };

  /** How many of `n` table entries of `size` bytes at a file offset are in the file. */
  const held = (at: number, size: number, n: number) => ({
    at,
    count: at < 0 ? 0 : Math.min(n, Math.floor((b.length - at) / size)),
  });

  let functions = 0;
  let functionsCut = false;
  let noTable = 0;
  let noName = 0;
  /** The functions in the table at an RVA. */
  const thunks = (start: number, toRva: ReadDll["toRva"]): string[] => {
    const fns: string[] = [];
    let o = rva(start);
    if (o < 0) {
      noTable++;
      return fns;
    }
    for (; ; functions++) {
      const t = plus ? u64parts(b, o) : { hi: 0, lo: u32(b, o) };
      if (t.hi === 0 && t.lo === 0) break;
      if (functions >= NATIVE_NAME_CAP) {
        functionsCut = true;
        break;
      }
      const ordinal = plus ? (t.hi & 0x80000000) !== 0 : (t.lo & 0x80000000) !== 0;
      if (ordinal) fns.push(`#${t.lo & 0xffff}`);
      else {
        const hint = toRva(t.lo & 0x7fffffff); // two bytes, then the name
        const n = hint > 0 ? rva(hint + 2) : -1;
        if (n >= 0) fns.push(nameAt(n));
        else noName++;
      }
      o += plus ? 8 : 4;
    }
    return fns;
  };

  const imports: PeInfo["imports"] = [];
  /** An import directory's descriptors, up to its zero one; `read` gives a descriptor's DLL. */
  const descriptors = (dir: number, what: string, size: number, read: (o: number) => ReadDll | null) => {
    const d = dirs[dir];
    if (!d || d.rva === 0) return;
    let o = rva(d.rva);
    if (o < 0) unread.add(`${what} not mapped`, "links", "imports");
    let unnamed = 0;
    for (let i = 0; o >= 0; i++, o += size) {
      const x = read(o);
      if (!x) break;
      if (i >= DLLS) {
        unread.add(`${what}: more than ${DLLS} DLLs; the first ${DLLS} were read`, "links", "imports");
        break;
      }
      const cutBefore = cutNames;
      const dll = str(x.toRva(x.name), DLL_NAME_BYTES);
      if (cutNames > cutBefore) unread.lists.add("links"); // the note comes below, with the functions' names
      if (dll === null) unnamed++;
      else {
        const functions = x.table ? thunks(x.toRva(x.table), x.toRva) : [];
        imports.push({ dll, functions, ...(dir === 13 ? { delay: true } : {}) });
      }
    }
    if (unnamed) unread.add(`${what}: ${unnamed} descriptors have an unmapped name`, "links", "imports");
  };
  descriptors(1, "import directory", 20, (o) => {
    const oft = u32(b, o);
    const name = u32(b, o + 12);
    const ft = u32(b, o + 16);
    return oft || name || ft ? { name, table: oft || ft, toRva: (v) => v } : null;
  });
  descriptors(13, "import directory for delay loading", 32, (o) => {
    const attrs = u32(b, o);
    const name = u32(b, o + 4);
    const table = u32(b, o + 16);
    // without attribute bit 0, of an older linker, the descriptor and the table it names hold
    // addresses, not RVAs
    const base = attrs & 1 || imageBase.hi !== 0 ? 0 : imageBase.lo;
    return attrs || name || table ? { name, table, toRva: (v) => v - base } : null;
  });
  // about functions: their DLLs are listed all the same
  if (functionsCut) unread.add(`import function cap reached: the first ${NATIVE_NAME_CAP} were read`, "imports");
  if (noTable) unread.add(`import tables: the functions of ${noTable} DLLs could not be read`, "imports");
  if (noName) unread.add(`import names: ${noName} could not be read and are not listed`, "imports");
  if (cutNames) unread.add(`import names: ${cutNames} are cut (${CUT}) or missing`, "imports");
  cutNames = 0;

  const exportsOut: PeInfo["exports"] = { dll: null, count: 0, names: [] };
  const exp = dirs[0];
  if (exp && exp.rva !== 0) {
    const o = rva(exp.rva);
    if (o >= 0) {
      const own = u32(b, o + 12);
      exportsOut.dll = str(own, DLL_NAME_BYTES);
      if (own !== 0 && exportsOut.dll === null) unread.add("the DLL's own name is not mapped");
      if (cutNames) unread.add(`the DLL's own name is cut to ${DLL_NAME_BYTES} bytes or missing`);
      cutNames = 0;
      const first = u32(b, o + 16);
      const nFunctions = u32(b, o + 20);
      const nNames = u32(b, o + 24);
      const names = exportsOut.names;
      const no = rva(u32(b, o + 32));
      let lost = no < 0 ? nNames : 0;
      for (let i = 0; no >= 0 && i < Math.min(nNames, NATIVE_NAME_CAP); i++) {
        const s = str(u32(b, no + i * 4));
        if (s !== null) names.push(s);
        else lost++;
      }
      // a function that no name's index leads to is exported by its ordinal alone; indices and
      // ordinals have 16 bits, so nothing can import a function past those
      const table = held(rva(u32(b, o + 28)), 4, nFunctions);
      const indices = held(rva(u32(b, o + 36)), 2, nNames);
      let unnamed = 0;
      if (indices.count === nNames) {
        const named = new Uint8Array(0x10000);
        for (let i = 0; i < nNames; i++) named[u16(b, indices.at + i * 2)] = 1;
        for (let i = 0; i < Math.min(table.count, named.length); i++) {
          if (named[i] || u32(b, table.at + i * 4) === 0) continue; // 0: an ordinal nothing uses
          unnamed++;
          if (names.length < NATIVE_NAME_CAP) names.push(`#${first + i}`);
        }
      }
      exportsOut.count = nNames + unnamed;
      if (lost) unread.add(`export names: ${lost} could not be read and are not listed`, "exports");
      if (table.count < nFunctions || indices.count < nNames)
        unread.add("export tables: not all in the file: functions exported without a name may be missing", "exports");
      if (exportsOut.count - lost > names.length)
        unread.cut(`export names: ${exportsOut.count}, of which the first ${names.length} are listed`, "exports");
      if (cutNames) unread.add(`export names: ${cutNames} are cut (${CUT}) or missing`, "exports");
    } else unread.add("export directory not mapped", "exports");
  }
  const markers: string[] = [];
  if (dirs[14] && dirs[14].rva !== 0) markers.push("dotnet-clr");
  if (secs.some((s) => s.name === ".symtab") && secs.some((s) => s.name === ".data")) markers.push("go");
  return {
    machine: MACHINES[machine] ?? `0x${machine.toString(16)}`,
    bits: plus ? 64 : 32,
    kind: chars & 0x2000 ? "dll" : "exe",
    subsystem: SUBSYSTEMS[subsystem] ?? `${subsystem}`,
    timestamp: ts,
    timestampIso: new Date(ts * 1000).toISOString(),
    entryRva,
    sections: secs.map((s) => s.name),
    imports,
    exports: exportsOut,
    markers,
    notes: unread.notes,
    ...unread.incomplete(),
  };
}

export const peInfo: AssayProbe = {
  id: "pe.info",
  version: "3", // 3: every limit reached is a limitation; up to NATIVE_NAME_CAP functions
  predicate: "pe.info",
  summary: "PE machine, subsystem, timestamp, sections, imported DLLs and functions, exports, .NET marker",
  appliesTo: (i) => i.format === "pe",
  platforms: ["linux", "darwin", "win32"],
  cost: "cheap",
  confidence: "observed",
  sweep: ["each"],
  async run(ctx) {
    const b = await ctx.read(undefined, NATIVE_CAP);
    const info = parsePe(b);
    return {
      result: info as unknown as Json,
      findings: libFindings(info.imports.map((i) => i.dll.toLowerCase())),
      limitations: [
        "LoadLibrary/GetProcAddress at run time is not in the import table",
        "the timestamp field is often a build hash in reproducible builds",
        ...info.notes,
        ...(info.cuts ?? []),
        ...pastCap(ctx.subject.size),
      ],
    };
  },
};
