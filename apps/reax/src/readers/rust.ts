// Rust binaries: the dependency list cargo-auditable embeds (a zlib-compressed JSON document in a
// section named .dep-v0: ELF and PE sections, the Mach-O section __DATA,.dep-v0 in each slice, a
// wasm custom section) and the marks the Rust toolchain leaves in most Rust binaries, such as the
// rustc commit in the /rustc/<commit>/ paths of the standard library's panic locations, so a
// binary built without cargo-auditable is still known to be Rust when it holds one. Checked against
// the RustSec project's rust-audit-info (scripts/oracle-rust.ts, bench/oracle/rust.json).
//
// Every step is bounded, and a damaged section gives what could be read plus a note, never an
// exception: the inflate stops at RUST_INFLATE_CAP, the package and edge lists at their caps, and
// the marker scan reads only read-only data sections, at most RUST_MARKER_CAP bytes in all.
import { constants, inflateSync } from "node:zlib";
import type { LayoutSlice, Region } from "./layout.ts";
import { jsonKind, members, quote, repeatsName, valueEnd } from "./limits.ts";

/** Most bytes the .dep-v0 document may inflate to (cargo-auditable's own reader allows 8 MiB). */
export const RUST_INFLATE_CAP = 8 * 1024 * 1024;
/** Most packages read from one document. */
export const RUST_PACKAGE_CAP = 65_536;
/** Most dependency edges read from one document. */
export const RUST_EDGE_CAP = 1_048_576;
/** Most dependencies one package lists in a result (all are counted in the edges), so one package
 * always fits a page within the response budget. */
export const RUST_LISTED_DEPS_CAP = 4096;
/** Most bytes of read-only data the marker scan reads in one slice. */
export const RUST_MARKER_CAP = 8 * 1024 * 1024;
/** Most /rustc/ occurrences examined for a commit hash in one slice. */
const RUSTC_HITS = 1024;

export interface RustCaps {
  inflate: number;
  packages: number;
  edges: number;
  markers: number;
}
export const RUST_CAPS: RustCaps = {
  inflate: RUST_INFLATE_CAP,
  packages: RUST_PACKAGE_CAP,
  edges: RUST_EDGE_CAP,
  markers: RUST_MARKER_CAP,
};

export interface RustPackage {
  index: number;
  name: string;
  version: string;
  /** "crates.io", "local", "git", "registry" or another source cargo-auditable names. */
  source: string;
  /** "runtime" or "build" (cargo-auditable omits the field for runtime). */
  kind: string;
  features: string[];
  root: boolean;
  /** Indices of the packages this one depends on. */
  dependencies: number[];
  /** The same edges, as "name version". */
  dependsOn: string[];
}

export interface RustDeps {
  /** The section the document was read from and where it is. */
  section: { name: string; offset: number; size: number };
  /** The document's format version (0 when a whole document gives none), or null when it could not be
   * read. */
  format: number | null;
  packages: RustPackage[];
  edges: number;
  /** What was cut or damaged; empty when the document was read whole. */
  notes: string[];
}

export interface RustMarkers {
  /** The rustc commit hash from a /rustc/<40 hex>/ path, or null. */
  rustc: string | null;
  /** ELF .comment's "rustc version ..." line, or null. */
  rustcVersion: string | null;
  /** Each kind of Rust evidence found. */
  markers: string[];
  /** The sections the scan read and how many bytes; complete is false when it was `cut`, when there are
   * sections in `absent`, and when the layout lists no sections and has a note. */
  scope: { sections: string[]; bytes: number; complete: boolean };
  /** True when the cap or the end of the file cut the scan. */
  cut: boolean;
  /** The sections the scan is for that have a size and no bytes in this file: one with only a program's debug
   * information lists the sections of the program. Empty when the scan read others and there is a mark. */
  absent: string[];
}

const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8");

/** The .dep-v0 section of a slice, with its bytes (fewer when it runs past the file's end). */
export function depSection(
  b: Uint8Array,
  s: LayoutSlice,
  format: string,
): { region: Region; bytes: Uint8Array; offset: number; size: number; notes: string[] } | null {
  const region = s.sections.find(
    (x) =>
      x.name === ".dep-v0" &&
      (format === "wasm" ? x.kind === "CUSTOM" : true) &&
      (format === "macho" || format === "macho-fat" ? x.segment === "__DATA" : true),
  );
  if (!region) return null;
  const notes: string[] = [];
  if (region.offset === null)
    return {
      region,
      bytes: new Uint8Array(0),
      offset: 0,
      size: 0,
      notes: ["the .dep-v0 section has no bytes in the file"],
    };
  let offset = region.offset;
  // PE pads raw data to the file alignment; the virtual size is the section's own
  let size = format === "pe" && region.size > 0 ? Math.min(region.size, region.fileSize) : region.fileSize;
  if (format === "wasm") {
    // a custom section's payload starts with its name
    const l = leb(b, offset);
    if (!l)
      return {
        region,
        bytes: new Uint8Array(0),
        offset,
        size: 0,
        notes: ["the .dep-v0 custom section has no readable name"],
      };
    offset += l.n + l.v;
    size -= l.n + l.v;
  }
  if (offset > b.length) {
    notes.push(`the .dep-v0 section starts at ${offset}, past the end of the file (${b.length} bytes)`);
    return { region, bytes: new Uint8Array(0), offset, size, notes };
  }
  if (offset + size > b.length)
    notes.push(`the .dep-v0 section runs past the end of the file (${offset + size} > ${b.length} bytes)`);
  return { region, bytes: b.subarray(offset, Math.min(b.length, offset + size)), offset, size, notes };
}

function leb(b: Uint8Array, o: number): { v: number; n: number } | null {
  let v = 0;
  for (let i = 0; i < 5 && o + i < b.length; i++) {
    const x = b[o + i]!;
    v += (x & 0x7f) * 2 ** (7 * i);
    if ((x & 0x80) === 0) return { v, n: i + 1 };
  }
  return null;
}

/** The inflated document, at most `cap` bytes; a stream that is cut gives what precedes the cut. */
export function inflateDeps(z: Uint8Array, cap: number): { text: Uint8Array | null; notes: string[] } {
  try {
    return { text: inflateSync(z, { maxOutputLength: cap }), notes: [] };
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    if (err.code === "ERR_BUFFER_TOO_LARGE" || err instanceof RangeError)
      return { text: null, notes: [`the .dep-v0 data inflates past the ${cap}-byte cap; its packages are not read`] };
    // a stream cut short: keep what inflates before the cut (still bounded by the cap)
    if (err.code === "Z_BUF_ERROR") {
      try {
        const text = inflateSync(z, { maxOutputLength: cap, finishFlush: constants.Z_SYNC_FLUSH });
        return { text, notes: ["the .dep-v0 zlib stream is cut short; only the data before the cut is read"] };
      } catch {
        // fall through
      }
    }
    return { text: null, notes: [`the .dep-v0 data is not a valid zlib stream (${err.code ?? err.message})`] };
  }
}

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };

/** What can be read of a document JSON.parse refused: its format version, if one was found, and the
 * objects of its first packages list up to the first that does not read whole (a cut or damaged
 * document keeps the packages before the damage). */
function salvage(t: string, max: number): { format?: Json; packages: Json[]; repeats: boolean; lists: number } {
  const found: ReturnType<typeof salvage> = { packages: [], repeats: false, lists: 0 };
  const parse = (from: number, to: number): Json | undefined => {
    try {
      return JSON.parse(t.slice(from, to)) as Json;
    } catch {
      return undefined;
    }
  };
  for (const m of members(t, t.search(/\S/))) {
    if (m.name === "format") {
      found.repeats ||= found.format !== undefined;
      found.format = m.end < 0 ? undefined : parse(m.start, m.end);
    }
    if (m.name !== "packages" || t[m.start] !== "[" || ++found.lists > 1) continue;
    let o = m.start + 1;
    while (found.packages.length < max) {
      while (o < t.length && /[\s,]/.test(t[o]!)) o++;
      const e = t[o] === "{" ? valueEnd(t, o) : -1;
      const p = e < 0 ? undefined : parse(o, e);
      if (p === undefined) break;
      found.packages.push(p);
      found.repeats ||= repeatsName(t.slice(o, e), p);
      o = e;
    }
  }
  return found;
}

/** The packages and edges of an inflated document, every list bounded by `caps`. */
export function parseDeps(text: Uint8Array, caps: RustCaps = RUST_CAPS): Omit<RustDeps, "section"> {
  const notes: string[] = [];
  // Required values that are missing, and values that do not have the type cargo-auditable's schema
  // gives them (the crate auditable-serde: 0.9.0, and 0.4.0 for features, which later versions do not
  // have), counted by what is wrong
  const wrong = new Map<string, number>();
  const fault = (what: string) => wrong.set(what, (wrong.get(what) ?? 0) + 1);
  const t = utf8.decode(text);
  let version: Json | undefined;
  let raw: Json[] = [];
  let repeats = false;
  let lists = 1;
  let damage: string | null = null;
  let doc: Json = null;
  try {
    doc = JSON.parse(t) as Json;
  } catch (e) {
    damage = (e as Error).message.slice(0, 120);
  }
  if (damage !== null) {
    ({ format: version, packages: raw, repeats, lists } = salvage(t, caps.packages + 1));
    notes.push(`the .dep-v0 document is not valid JSON (${damage}); ${raw.length} packages read before the damage`);
    if (version === undefined) notes.push("no format version was found in the damaged .dep-v0 document");
  } else if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    notes.push(`the .dep-v0 document is valid JSON, but ${jsonKind(doc)} and not an object; no packages are read`);
  } else {
    repeats = repeatsName(t, doc);
    version = doc.format === undefined ? 0 : doc.format;
    if (Array.isArray(doc.packages)) raw = doc.packages;
    else notes.push("the .dep-v0 document has no packages list");
  }
  if (repeats || lists > 1)
    notes.push(
      `the .dep-v0 document gives a name more than once in one object; only the last entry of each is read${lists > 1 ? ", but of its packages lists the first" : ""}`,
    );
  const whole = typeof version === "number" && Number.isInteger(version) && version >= 0 && version < 2 ** 32;
  if (version !== undefined && !whole) fault("format version is not a whole number below 4294967296");
  if (raw.length > caps.packages) {
    notes.push(`the .dep-v0 document lists ${raw.length} packages; only the first ${caps.packages} are read`);
    raw = raw.slice(0, caps.packages);
  }
  const packages: RustPackage[] = [];
  let edges = 0;
  let outOfRange = 0;
  let edgeCut = false;
  const str = (v: Json | undefined, d = "") => {
    if (typeof v === "string") return v;
    fault(
      v === undefined ? "names, versions or sources are missing" : "names, versions, sources or kinds are not text",
    );
    return d;
  };
  const list = (v: Json | undefined): Json[] => {
    if (v !== undefined && !Array.isArray(v)) fault("dependencies or features are not a list");
    return Array.isArray(v) ? v : [];
  };
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    if (p === null || typeof p !== "object" || Array.isArray(p)) {
      notes.push(`package ${i} is not an object; the packages after it are not read`);
      break;
    }
    const deps: number[] = [];
    for (const d of list(p.dependencies)) {
      if (edges >= caps.edges) {
        edgeCut = true;
        break;
      }
      if (typeof d !== "number") {
        fault("dependency indices are not numbers");
        continue;
      }
      if (!Number.isInteger(d) || d < 0 || d >= raw.length) {
        outOfRange++;
        continue;
      }
      deps.push(d);
      edges++;
    }
    const features: string[] = [];
    for (const x of list(p.features)) {
      if (typeof x === "string") features.push(x);
      else fault("features are not text");
    }
    if (p.root !== undefined && typeof p.root !== "boolean") fault("root marks are not true or false");
    packages.push({
      index: i,
      name: str(p.name),
      version: str(p.version),
      source: str(p.source),
      kind: p.kind === undefined ? "runtime" : str(p.kind, "runtime"),
      features,
      root: p.root === true,
      dependencies: deps,
      dependsOn: [],
    });
  }
  for (const p of packages)
    p.dependsOn = p.dependencies.map((d) =>
      packages[d] ? `${quote(packages[d].name)} ${quote(packages[d].version)}` : `#${d}`,
    );
  if (wrong.size)
    notes.push(
      `${[...wrong].map(([what, n]) => `${n} ${what}`).join(", ")}; such a field is shown empty or at the format's default, and such an entry of a list is left out`,
    );
  if (outOfRange)
    notes.push(`${outOfRange} dependency indices are out of range (not a package of the list); they are left out`);
  if (edgeCut) notes.push(`the dependency edges pass the ${caps.edges}-edge cap; the rest are not read`);
  return { format: whole ? (version as number) : null, packages, edges, notes };
}

/** The .dep-v0 data of one slice, or null when it has none. Never throws on damage. */
export function rustDeps(b: Uint8Array, s: LayoutSlice, format: string, caps: RustCaps = RUST_CAPS): RustDeps | null {
  const sec = depSection(b, s, format);
  if (!sec) return null;
  const section = {
    name: sec.region.segment ? `${sec.region.segment},${sec.region.name}` : sec.region.name,
    offset: sec.offset,
    size: sec.size,
  };
  // nothing was read, and why is said: there is no stream or document to say more of
  if (!sec.bytes.length && sec.notes.length) return { section, format: null, packages: [], edges: 0, notes: sec.notes };
  const inf = inflateDeps(sec.bytes, caps.inflate);
  if (!inf.text) return { section, format: null, packages: [], edges: 0, notes: [...sec.notes, ...inf.notes] };
  const d = parseDeps(inf.text, caps);
  return { section, ...d, notes: [...sec.notes, ...inf.notes, ...d.notes] };
}

/** The read-only data sections where the toolchain's strings live, by format. */
function markerSections(s: LayoutSlice, format: string): Region[] {
  return s.sections.filter((x) => {
    if (format === "elf") return x.name.startsWith(".rodata") || x.name === ".comment" || x.name === ".rustc";
    if (format === "pe") return x.name === ".rdata";
    if (format === "macho" || format === "macho-fat")
      return x.segment === "__TEXT" && (x.name === "__const" || x.name === "__cstring");
    if (format === "wasm") return x.kind === "DATA" || (x.kind === "CUSTOM" && x.name === "producers");
    return false;
  });
}

const RUSTC = Buffer.from("/rustc/", "latin1");
const HEX = /^[0-9a-f]{40}\/$/;
const PLAIN: [string, string][] = [
  ["/rust/deps/", "standard library dependency paths (/rust/deps/)"],
  ["RUST_BACKTRACE", "the RUST_BACKTRACE variable of the panic handler"],
  // libcore's own panic message, kept when paths are remapped or trimmed (e.g. sharp's MinGW libvips, which bundles librsvg, and resvg-js's MSVC build)
  ["called `Option::unwrap()` on a `None` value", "libcore's Option::unwrap panic message"],
];

/** Rust evidence in a slice, from section names and a capped scan of its read-only data. */
export function rustMarkers(b: Uint8Array, s: LayoutSlice, format: string, cap = RUST_MARKER_CAP): RustMarkers {
  const markers: string[] = [];
  const add = (m: string) => {
    if (!markers.includes(m)) markers.push(m);
  };
  if (s.sections.some((x) => x.name === ".dep-v0")) add("a .dep-v0 section (cargo-auditable)");
  if (format === "elf" && s.sections.some((x) => x.name === ".rustc")) add("a .rustc section (Rust library metadata)");
  let rustc: string | null = null;
  let rustcVersion: string | null = null;
  const scope = { sections: [] as string[], bytes: 0, complete: true };
  const buf = Buffer.from(b.buffer, b.byteOffset, b.byteLength);
  const label = (x: Region) => (x.segment ? `${x.segment},${x.name}` : x.name);
  const absent: string[] = [];
  for (const x of markerSections(s, format)) {
    if (x.offset === null || x.fileSize === 0) {
      if (x.size > 0) absent.push(label(x));
      continue;
    }
    const start = x.offset;
    const want = Math.min(x.fileSize, Math.max(0, b.length - start));
    const room = cap - scope.bytes;
    if (room <= 0) {
      scope.complete = false;
      break;
    }
    const n = Math.min(want, room);
    if (n < x.fileSize) scope.complete = false; // cut by the cap or by the end of the file
    const end = start + n;
    scope.sections.push(label(x));
    scope.bytes += n;
    // only the section's own bytes: a search to the end of the file would run once per section
    const held = buf.subarray(start, end);
    let hits = 0;
    for (let at = held.indexOf(RUSTC); rustc === null && at >= 0 && hits < RUSTC_HITS; hits++) {
      const h = latin1.decode(held.subarray(at + 7, at + 48));
      if (HEX.test(h)) rustc = h.slice(0, 40);
      at = held.indexOf(RUSTC, at + 1);
    }
    for (const [p, m] of PLAIN) if (held.includes(p, 0, "latin1")) add(m);
    if (format === "elf" && x.name === ".comment") {
      const at = held.indexOf("rustc version ", 0, "latin1");
      if (at >= 0) {
        let e = at;
        while (e < held.length && e - at < 256 && held[e] !== 0) e++;
        rustcVersion = latin1.decode(held.subarray(at, e));
        add("rustc's version in .comment");
      }
    }
    if (format === "wasm" && x.name === "producers" && held.includes("rustc", 0, "latin1"))
      add("rustc in the producers section");
  }
  if (rustc) add("the rustc commit in /rustc/<commit>/ paths");
  const cut = !scope.complete;
  if (scope.bytes && markers.length) absent.length = 0;
  if (absent.length) scope.complete = false;
  // a layout that lists none and says why: a WebAssembly component, for one
  if (!s.sections.length && s.notes.length) scope.complete = false;
  return { rustc, rustcVersion, markers, scope, cut, absent };
}
