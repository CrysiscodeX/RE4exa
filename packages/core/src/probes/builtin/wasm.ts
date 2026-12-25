// wasm.info: WebAssembly core module sections, imports and exports (by section, bounded).

import type { Json } from "../../evidence/jcs.ts";
import { type Finding, findingKey } from "../../evidence/record.ts";
import { type AssayProbe, bytesAt, fail, u32, utf8 } from "../util.ts";
import { pastCap } from "./elf.ts";

const SECTION_NAMES = [
  "custom",
  "type",
  "import",
  "function",
  "table",
  "memory",
  "global",
  "export",
  "start",
  "element",
  "code",
  "data",
  "datacount",
  "tag",
];
const KINDS = ["func", "table", "memory", "global", "tag"];
/** Bytes of a module read into memory. */
const WASM_CAP = 256 * 1024 * 1024;
/** Most sections, and most custom section names, given in the result. */
const LISTED = 256;
/** Most imports read. Those that are not listed are read for their modules. */
const IMPORTS_READ = 1_000_000;

export interface WasmInfo {
  version: number;
  sections: { id: number; name: string; size: number }[];
  imports: { module: string; name: string; kind: string }[];
  exports: { name: string; kind: string }[];
  customSections: string[];
  /** When `imports` was cut, every module the file imports from; absent when a limit was reached first. */
  modules?: string[];
  /** Imports or exports were cut. */
  truncated: boolean;
  /** For each list that was cut, how many the module declares; absent when none was. */
  declared?: Partial<Record<WasmList, number>>;
}

type WasmList = "sections" | "customSections" | "imports" | "exports";

class Cur {
  b: Uint8Array;
  p: number;
  end: number;
  constructor(b: Uint8Array, p: number, end: number) {
    this.b = b;
    this.p = p;
    this.end = end;
  }
  byte(): number {
    if (this.p >= this.end) fail("wasm: read past section end", { offset: this.p });
    return this.b[this.p++]!;
  }
  leb(maxBytes = 5): number {
    let v = 0;
    let mul = 1;
    for (let i = 0; i < maxBytes; i++) {
      const c = this.byte();
      v += (c & 0x7f) * mul;
      if ((c & 0x80) === 0) {
        if (!Number.isSafeInteger(v)) fail("wasm: LEB128 value too large");
        return v;
      }
      mul *= 128;
    }
    return fail("wasm: LEB128 too long", { offset: this.p });
  }
  /** The name at the cursor, or "" when it is only passed over. */
  name(wanted = true): string {
    const n = this.leb();
    if (n > 65_536 || this.p + n > this.end) fail("wasm: name past section end", { offset: this.p });
    const s = wanted ? utf8(this.b.subarray(this.p, this.p + n)) : "";
    this.p += n;
    return s;
  }
  limits(): void {
    const flags = this.leb();
    const wide = (flags & 4) !== 0;
    this.leb(wide ? 10 : 5);
    if (flags & 1) this.leb(wide ? 10 : 5);
  }
}

export function parseWasm(b: Uint8Array, cap = 10_000): WasmInfo {
  if (!bytesAt(b, 0, [0, 0x61, 0x73, 0x6d])) fail("not a WebAssembly module");
  const version = u32(b, 4);
  if (version !== 1) fail("wasm: only core modules (version 1) are parsed; components are not", { version });
  const out: WasmInfo = { version, sections: [], imports: [], exports: [], customSections: [], truncated: false };
  const top = new Cur(b, 8, b.length);
  const all = { sections: 0, customSections: 0, imports: 0, exports: 0 };
  const modules = new Set<string>();
  let importsRead = 0;
  let guard = 0;
  while (top.p < b.length) {
    if (guard++ > 100_000) fail("wasm: too many sections");
    const id = top.byte();
    const size = top.leb();
    const start = top.p;
    const end = start + size;
    if (end > b.length) fail("wasm: section past end of file", { id });
    all.sections++;
    if (out.sections.length < LISTED) out.sections.push({ id, name: SECTION_NAMES[id] ?? `unknown-${id}`, size });
    const c = new Cur(b, start, end);
    if (id === 0) {
      all.customSections++;
      if (out.customSections.length < LISTED) out.customSections.push(c.name());
    } else if (id === 2) {
      const n = c.leb();
      all.imports += n;
      for (let i = 0; i < n && importsRead < IMPORTS_READ; i++, importsRead++) {
        const listed = out.imports.length < cap;
        const module = c.name(modules.size <= cap);
        const name = c.name(listed);
        const kind = c.byte();
        if (kind === 0) c.leb();
        else if (kind === 1) {
          c.byte();
          c.limits();
        } else if (kind === 2) c.limits();
        else if (kind === 3) {
          c.byte();
          c.byte();
        } else if (kind === 4) {
          c.byte();
          c.leb();
        } else fail("wasm: unknown import kind", { kind });
        modules.add(module);
        if (listed) out.imports.push({ module, name, kind: KINDS[kind]! });
        else out.truncated = true;
      }
    } else if (id === 7) {
      const n = c.leb();
      all.exports += n;
      for (let i = 0; i < n; i++) {
        if (out.exports.length >= cap) {
          out.truncated = true;
          break;
        }
        const name = c.name();
        const kind = c.byte();
        c.leb();
        out.exports.push({ name, kind: KINDS[kind] ?? `unknown-${kind}` });
      }
    }
    top.p = end;
  }
  for (const list of Object.keys(all) as WasmList[])
    if (out[list].length < all[list]) out.declared = { ...out.declared, [list]: all[list] };
  if (out.declared?.imports === importsRead && modules.size <= cap) out.modules = [...modules];
  return out;
}

const LIST_NAMES: Record<WasmList, string> = {
  sections: "sections",
  customSections: "custom sections",
  imports: "imports",
  exports: "exports",
};

/** A limitation for each list that was cut. */
export function wasmCuts(w: WasmInfo): string[] {
  return (Object.keys(w.declared ?? {}) as WasmList[]).map(
    (list) => `${w.declared![list]} ${LIST_NAMES[list]}, of which the first ${w[list].length} are listed`,
  );
}

export const wasmInfo: AssayProbe = {
  id: "wasm.info",
  version: "2", // 2: every list that is cut is a limitation, with how many the module declares
  predicate: "wasm.info",
  summary: "WebAssembly sections, imports (module/name/kind) and exports",
  appliesTo: (i) => i.format === "wasm",
  platforms: ["linux", "darwin", "win32"],
  cost: "cheap",
  confidence: "observed",
  sweep: ["each"],
  async run(ctx) {
    const b = await ctx.read(undefined, WASM_CAP);
    const info = parseWasm(b);
    const findings: Finding[] = [...new Set(info.modules ?? info.imports.map((i) => i.module))]
      .sort()
      .map((m) => ({ key: findingKey("wasm.import", { module: m }), class: "wasm.import", label: m }));
    return {
      result: info as unknown as Json,
      findings,
      limitations: [...wasmCuts(info), ...pastCap(ctx.subject.size, WASM_CAP)],
    };
  },
};
