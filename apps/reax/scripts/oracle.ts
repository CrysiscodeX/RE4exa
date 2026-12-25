// Answer keys for reax's byte-level operations, from tools that share no code with reax:
// - ASCII strings: llvm-strings (LLVM 18), `-a -t d -n 4`;
// - UTF-16LE strings: GNU strings (binutils), `-a -e l -t d -n 4`;
// - byte search: Python's `re`, a lookahead per offset so overlapping matches are all found.
// The keys are committed (bench/oracle/) and re-derived in CI's fixtures job with --check, so the
// tests on macOS and Windows compare against them without the tools (DECISION-LOG D-4).
//   node scripts/oracle.ts [--check]
//   node scripts/oracle.ts rust   write only bench/oracle/rust.json (rust-audit-info; no LLVM needed)
//   node scripts/oracle.ts names  write only bench/oracle/names.json (llvm-readobj 18)
//   node scripts/oracle.ts set    write only bench/oracle/set.json (scripts/oracle-set.py, Python stdlib)
//   node scripts/oracle.ts go     write only bench/oracle/go.json (Go's own packages and go tool nm)
//   node scripts/oracle.ts imports  write only bench/oracle/imports.json (llvm-nm 18, llvm-objdump 18)
//   node scripts/oracle.ts functions  write only bench/oracle/functions.json (GNU readelf, llvm-readobj 18, llvm-nm 18)
//   node scripts/oracle.ts machofacts write only bench/oracle/machofacts.json (llvm-objdump 18, llvm-nm 18, GNU readelf,
//                                     Apple's loader.h in the pinned zig)
//   node scripts/oracle.ts slices     write only bench/oracle/slices.json (llvm-lipo, llvm-nm and llvm-objdump 18)
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildNotesElf, FORMS, SYNTH_NOTES } from "./elf-notes-synth.ts";
import {
  CHAINED_FIXTURE,
  EXPORTS_FIXTURE,
  extraManifest,
  FACTS_ELF,
  FACTS_MACHO,
  OBJECT_FIXTURE,
  SLICES_FIXTURE,
} from "./extra-fixtures.ts";
import { deriveNameFixtures, NAME_SLOT, NAME_SOURCE } from "./name-fixtures.ts";
import { BIND_TABLES, importsKey, weakKey } from "./oracle-binds.ts";
import {
  buildAttributesKey,
  goKey,
  goNmKey,
  machoKey,
  modelKey,
  notesKey,
  pefileKey,
  peSecKey,
  resourceTree,
} from "./oracle-formats.ts";
import { entropyKey, type LayoutKey, layoutKey, sectionRanges } from "./oracle-layout.ts";
import { machofactsJson } from "./oracle-machofacts.ts";
import { RUST_AUDIT_INFO_TOOL, rustKey } from "./oracle-rust.ts";
import { chainedKey, exportsKey, objectKey, slicesKey, symbolsKey } from "./oracle-symbols.ts";
import { buildSynth, SYNTH } from "./pe-synth.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
export const ORACLE_DIR = join(REAX, "bench", "oracle");
export const STRINGS_KEY = join(ORACLE_DIR, "strings.json");
export const SEARCH_KEY = join(ORACLE_DIR, "search.json");
export const LAYOUT_KEY = join(ORACLE_DIR, "layout.json");
export const ENTROPY_KEY = join(ORACLE_DIR, "entropy.json");
export const SYMBOLS_KEY = join(ORACLE_DIR, "symbols.json");
export const NOTES_KEY = join(ORACLE_DIR, "notes.json");
export const GO_KEY = join(ORACLE_DIR, "go.json");
export const RESOURCES_KEY = join(ORACLE_DIR, "resources.json");
export const MACHO_KEY = join(ORACLE_DIR, "macho.json");
export const MODEL_KEY = join(ORACLE_DIR, "model.json");
export const PESEC_KEY = join(ORACLE_DIR, "pesec.json");
export const RUST_KEY = join(ORACLE_DIR, "rust.json");
export const NAMES_KEY = join(ORACLE_DIR, "names.json");
export const SET_KEY = join(ORACLE_DIR, "set.json");
export const FUNCTIONS_KEY = join(ORACLE_DIR, "functions.json");
export const MACHOFACTS_KEY = join(ORACLE_DIR, "machofacts.json");
export const SLICES_KEY = join(ORACLE_DIR, "slices.json");
export const IMPORTS_KEY = join(ORACLE_DIR, "imports.json");
const EXTRA = join(REAX, "fixtures", "extra");

/** Where each slice of a universal binary starts, from llvm-objdump (0 for a thin file). */
function sliceBases(path: string, format: string): number[] {
  if (format !== "macho-fat") return [0];
  const out = run(["llvm-objdump-18", "llvm-objdump"], ["--macho", "--universal-headers", path]).out;
  return [...out.matchAll(/^\s*offset (\d+)$/gm)].map((m) => Number(m[1]));
}

function run(cands: string[], args: string[]): { bin: string; out: string } {
  for (const bin of cands) {
    const r = spawnSync(bin, args, { encoding: "latin1", maxBuffer: 1 << 28 });
    if (r.error) continue;
    if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")}: ${r.stderr.trim()}`);
    return { bin, out: r.stdout };
  }
  throw new Error(`none of ${cands.join(", ")} is installed`);
}

/** `strings -t d` lines: a right-aligned decimal offset, one space, the string. */
function parseStrings(out: string): [number, string][] {
  const rows: [number, string][] = [];
  for (const line of out.split("\n")) {
    if (line === "") continue;
    const m = /^ *(\d+) (.*)$/s.exec(line);
    if (!m) throw new Error(`unexpected strings line: ${JSON.stringify(line)}`);
    rows.push([Number(m[1]), m[2]!]);
  }
  return rows;
}

export function oracleStrings(path: string): { ascii: [number, string][]; utf16le: [number, string][] } {
  return {
    ascii: parseStrings(run(["llvm-strings-18", "llvm-strings"], ["-a", "-t", "d", "-n", "4", path]).out),
    utf16le: parseStrings(run(["strings"], ["-a", "-e", "l", "-t", "d", "-n", "4", path]).out),
  };
}

/** A long list as its count, digest and first rows (the corpus keys, which must stay small). */
export function digestRows<T>(rows: T[]): { count: number; sha256: string; first: T[] } {
  return {
    count: rows.length,
    sha256: createHash("sha256")
      .update(rows.map((r) => JSON.stringify(r)).join("\n"))
      .digest("hex"),
    first: rows.slice(0, 16),
  };
}

export interface SearchCase {
  hex?: string;
  text?: string;
  ignore_case?: boolean;
}

/** The same patterns on every fixture: selective ones and ones that match overlapping runs. */
export const SEARCH_CASES: SearchCase[] = [
  { text: "reax" },
  { text: "REAX_", ignore_case: true },
  { hex: "48 89 e5" },
  { hex: "ff 25 ?? ?? ?? ??" },
  { hex: "00 00 00 00" },
  { hex: "?? 00 ?? 00 ?? 00 ?? 00" },
  { text: "lib" },
];

const PY = `
import json, re, sys
cases = json.loads(sys.argv[2])
data = open(sys.argv[1], 'rb').read()
out = []
for c in cases:
    if 'hex' in c:
        toks = c['hex'].split()
        pat = b''.join(b'.' if t == '??' else re.escape(bytes([int(t, 16)])) for t in toks)
        flags = re.S
    else:
        pat = re.escape(c['text'].encode('utf-8'))
        flags = re.S | (re.I if c.get('ignore_case') else 0)
    out.append([m.start() for m in re.finditer(b'(?=' + pat + b')', data, flags)])
print(json.dumps(out))
`;

export function oracleSearch(path: string, cases = SEARCH_CASES): number[][] {
  const r = spawnSync("python3", ["-I", "-c", PY, path, JSON.stringify(cases)], {
    encoding: "utf8",
    maxBuffer: 1 << 28,
  });
  if (r.error || r.status !== 0) throw new Error(`python3 search oracle: ${r.error?.message ?? r.stderr}`);
  return JSON.parse(r.stdout) as number[][];
}

function versions(): Record<string, string> {
  // the line that carries the version (llvm-strings prints its own name first)
  const first = (s: string) => (s.split("\n").find((l) => /\d+\.\d+/.test(l)) ?? "").trim();
  return {
    "llvm-strings": first(run(["llvm-strings-18", "llvm-strings"], ["--version"]).out),
    strings: first(run(["strings"], ["--version"]).out),
    python3: first(run(["python3"], ["--version"]).out),
  };
}

/** The Rust fixtures (fixtures/extra/rust-*): rust-audit-info's document for each. */
export function rustJson(): string {
  const files: Record<string, unknown> = {};
  for (const f of Object.keys(extraManifest()).filter((x) => x.startsWith("rust-"))) files[f] = rustKey(join(EXTRA, f));
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  return `${JSON.stringify({ note, tool: RUST_AUDIT_INFO_TOOL, files }, null, 1)}\n`;
}

/** The crafted symbol names (scripts/name-fixtures.ts): the bytes written, and what llvm-readobj's
 * JSON output reads back for each derived file (it shows bytes that are not UTF-8 as U+FFFD). The
 * symbol must be found exactly once, by the construction's name. */
export function namesJson(): string {
  const dir = mkdtempSync(join(tmpdir(), "reax-names-"));
  const cases: Record<string, unknown> = {};
  try {
    for (const d of deriveNameFixtures(dir, BIN)) {
      const out = run(["llvm-readobj-18", "llvm-readobj"], ["--elf-output-style=JSON", "--symbols", d.path]).out;
      // run() reads latin1; llvm-readobj writes UTF-8
      const doc = JSON.parse(Buffer.from(out, "latin1").toString("utf8")) as {
        Symbols: { Symbol: { Name: { Name: string }; Value: number; Size: number } }[];
      }[];
      const want = d.name.toString("utf8");
      const hits = doc[0]!.Symbols.map((x) => x.Symbol).filter((x) => x.Name.Name === want);
      if (hits.length !== 1)
        throw new Error(`${d.case.id}: llvm-readobj lists ${hits.length} symbols named ${JSON.stringify(want)}`);
      cases[d.case.id] = {
        sha256: d.sha256,
        hex: d.case.hex,
        readobj: hits.map((x) => ({ name: x.Name.Name, value: `0x${x.Value.toString(16)}`, size: x.Size })),
      };
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  const tool = "llvm-readobj 18 --elf-output-style=JSON --symbols";
  return `${JSON.stringify({ note, tool, source: NAME_SOURCE, slot: NAME_SLOT, cases }, null, 1)}\n`;
}

/** The Go fixtures (fixtures/extra/go-*): what Go's own packages read, and, of those that keep their
 * symbol table (go-symtab-*), the functions go tool nm lists. */
function goJson(): string {
  const files: Record<string, unknown> = {};
  for (const [f, e] of Object.entries(extraManifest())) {
    if (!f.startsWith("go-")) continue;
    const p = join(EXTRA, f);
    const k = goKey(p) as { funcs: { name: string; entry: string }[] };
    // every function, as a digest (thousands of runtime functions), plus the program's own in full
    files[f] = {
      ...k,
      funcs: digestRows(k.funcs),
      mainFuncs: k.funcs.filter((x) => x.name.startsWith("main.")),
      ...(f.startsWith("go-symtab-") ? { nm: digestRows(goNmKey(p, e.format)) } : {}),
    };
  }
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  const tool = "Go's debug/buildinfo and debug/gosym (scripts/oracle-go); nm: go tool nm";
  return `${JSON.stringify({ note, tool, files })}\n`;
}

/** The key of inventory.notes: `files`, and beside it `made`, what GNU readelf lists in the made files with
 * GNU build attribute notes of every kind (scripts/elf-notes-synth.ts), one line for each note as readelf has. */
function notesJson(files: Record<string, ReturnType<typeof notesKey>>): string {
  const dir = mkdtempSync(join(tmpdir(), "reax-notes-"));
  try {
    const made = FORMS.map((form) => {
      const p = join(dir, form.name);
      writeFileSync(p, buildNotesElf(form, SYNTH_NOTES));
      const notes = buildAttributesKey(p).map((x) => `   ${JSON.stringify(x)}`);
      return `  ${JSON.stringify(form.name)}: [\n${notes.join(",\n")}\n  ]`;
    });
    const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
    // --check leaves `tools` out: another version may give the same answers
    const tools = { made: `${run(["readelf"], ["--version"]).out.split("\n")[0]} (-nW)` };
    const doc = JSON.stringify({ note, tool: "llvm-readobj 18 --notes", tools, files }, null, 1);
    return `${doc.replace(/^ "files": /m, (at) => ` "made": {\n${made.join(",\n")}\n },\n${at}`)}\n`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** setup's configuration fixtures (fixtures/set), read by Python's json in a separate process. */
function setJson(): string {
  const r = spawnSync("python3", ["-I", join(import.meta.dirname, "oracle-set.py"), join(REAX, "fixtures", "set")], {
    encoding: "utf8",
    maxBuffer: 1 << 26,
  });
  if (r.error || r.status !== 0) throw new Error(`python3 set oracle: ${r.error?.message ?? r.stderr}`);
  const key = JSON.parse(r.stdout) as Record<string, unknown>;
  const tool = `scripts/oracle-set.py (${run(["python3"], ["--version"]).out.trim()} json, hashlib)`;
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  return `${JSON.stringify({ note, tool, ...key }, null, 1)}\n`;
}

/** The fixtures about functions (fixtures/extra): the object file, the DLL with chained unwind data
 * and the wasm module with several export names. */
const FUNCTION_KEYS: Record<string, (path: string) => unknown> = {
  [OBJECT_FIXTURE]: objectKey,
  [CHAINED_FIXTURE]: chainedKey,
  [EXPORTS_FIXTURE]: exportsKey,
};

function functionsJson(): string {
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  const readelf = run(["readelf"], ["--version"]).out.split("\n")[0];
  const tool = `${readelf} (-SW, -Ws); llvm-readobj 18 (--unwind, --coff-exports); llvm-nm 18`;
  const files = Object.fromEntries(Object.entries(FUNCTION_KEYS).map(([f, key]) => [f, key(join(EXTRA, f))]));
  return `${JSON.stringify({ note, tool, files }, null, 1)}\n`;
}

/** The universal object file with two kinds of x86_64 and of arm64 code (fixtures/extra). */
function slicesJson(): string {
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  const tool = "llvm-lipo 18 (-archs), llvm-nm 18 (-arch), llvm-objdump 18 (--macho, --arch)";
  return `${JSON.stringify({ note, tool, files: { [SLICES_FIXTURE]: slicesKey(join(EXTRA, SLICES_FIXTURE)) } }, null, 1)}\n`;
}

/** What each slice of every committed Mach-O file imports, by lipo's name of the slice, and what it binds weakly. */
function importsJson(): string {
  const formats = JSON.parse(readFileSync(join(REAX, "bench", "oracle-facts.json"), "utf8")).facts as Record<
    string,
    { format: string }
  >;
  const machO = (files: Record<string, { format: string }>) =>
    Object.keys(files).filter((f) => files[f]!.format === "macho" || files[f]!.format === "macho-fat");
  const files: Record<string, Record<string, string[]>> = {};
  const weak: Record<string, Record<string, Record<string, string[]>>> = {};
  for (const [f, p] of [
    ...machO(formats).map((f) => [f, join(BIN, f)] as const),
    ...machO(extraManifest()).map((f) => [`extra/${f}`, join(EXTRA, f)] as const),
  ]) {
    const archs = run(["llvm-lipo-18", "llvm-lipo"], ["-archs", p]).out.trim().split(/\s+/);
    const each = <T>(key: (path: string, arch: string | null) => T) =>
      Object.fromEntries(archs.map((a) => [a, key(p, archs.length > 1 ? a : null)]));
    files[f] = each(importsKey);
    const names = each(weakKey);
    if (Object.values(names).some((x) => Object.keys(x).length)) weak[f] = names;
  }
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  const tool = `llvm-nm 18; llvm-objdump 18 --macho ${BIND_TABLES.join(" ")} --exports-trie --weak-bind --rebase`;
  return `${JSON.stringify({ note, tool, files, weak }, null, 1)}\n`;
}

export function build(): Record<
  | "strings"
  | "search"
  | "layout"
  | "entropy"
  | "symbols"
  | "notes"
  | "go"
  | "resources"
  | "macho"
  | "pesec"
  | "model"
  | "rust"
  | "names"
  | "set"
  | "functions"
  | "machofacts"
  | "slices"
  | "imports",
  string
> {
  const files = readdirSync(BIN).sort();
  const v = versions();
  const strings: Record<string, ReturnType<typeof oracleStrings>> = {};
  const search: Record<string, ReturnType<typeof digestRows<number>>[]> = {};
  const layouts: Record<string, LayoutKey & { format: string; bases: number[] }> = {};
  const entropy: Record<string, ReturnType<typeof entropyKey>> = {};
  const syms: Record<string, ReturnType<typeof symbolsKey>> = {};
  const notes: Record<string, ReturnType<typeof notesKey>> = {};
  const resources: Record<string, unknown> = {};
  const macho: Record<string, unknown> = {};
  const pesec: Record<string, unknown> = {};
  const model: Record<string, unknown> = {};
  // the format of each native fixture, as LLVM read it for the benchmark's answer key
  const formats = JSON.parse(readFileSync(join(REAX, "bench", "oracle-facts.json"), "utf8")).facts as Record<
    string,
    { format: string }
  >;
  for (const f of files) {
    const p = join(BIN, f);
    strings[f] = oracleStrings(p);
    search[f] = oracleSearch(p).map((offs) => digestRows(offs));
    const format = formats[f]?.format;
    if (format) {
      const bases = sliceBases(p, format);
      const key = layoutKey(p, format);
      layouts[f] = { format, bases, ...key };
      entropy[f] = entropyKey(p, sectionRanges(key, format, bases));
      syms[f] = symbolsKey(
        p,
        format,
        key.slices.map((x) => x.arch),
      );
      if (format === "elf") notes[f] = notesKey(p);
      if (format === "pe") {
        resources[f] = { tree: resourceTree(p), pefile: pefileKey(p) };
        pesec[f] = peSecKey(p);
      }
      if (format === "macho" || format === "macho-fat") macho[f] = machoKey(p, format === "macho-fat");
    } else entropy[f] = entropyKey(p, []);
  }
  // synthetic PE32 and PE32+ images with every load configuration field set (scripts/pe-synth.ts)
  const synthDir = mkdtempSync(join(tmpdir(), "reax-synth-"));
  for (const c of SYNTH) {
    const p = join(synthDir, `${c.name}.exe`);
    writeFileSync(p, buildSynth(c));
    // LLVM 18 and pefile order ProcessHeapFlags and ProcessAffinityMask differently in the PE32 layout
    pesec[`synthetic/${c.name}`] = { ...peSecKey(p), pefile: pefileKey(p, "oracle-pe-loadconfig.py") };
  }
  rmSync(synthDir, { recursive: true, force: true });
  // the extra fixtures (fixtures/extra): notes and Go, the features the zig corpus lacks
  // (Mach-O extras are not in the macho or layout keys, which cover fixtures/bin only.)
  for (const [f, e] of Object.entries(extraManifest())) {
    const p = join(EXTRA, f);
    // these have keys of their own (rust.json, go.json, functions.json, machofacts.json); LLVM's and
    // pefile's keys leave them out
    if (f === FACTS_MACHO || f === FACTS_ELF) continue;
    if (f.startsWith("rust-") || f.startsWith("go-symtab-") || f in FUNCTION_KEYS) continue;
    if (e.format === "elf") notes[`extra/${f}`] = notesKey(p);
    if (e.format === "gguf" || e.format === "safetensors") model[f] = modelKey(p);
    if (e.format === "pe") {
      resources[`extra/${f}`] = { tree: resourceTree(p), pefile: pefileKey(p) };
      pesec[`extra/${f}`] = peSecKey(p);
    }
  }
  const note = "Generated by scripts/oracle.ts from independent tools; do not edit.";
  return {
    strings: `${JSON.stringify({ note, tools: { ascii: v["llvm-strings"], utf16le: v.strings }, min: 4, files: strings })}\n`,
    search: `${JSON.stringify({ note, tool: v.python3, cases: SEARCH_CASES, files: search }, null, 1)}\n`,
    layout: `${JSON.stringify({ note, tool: "llvm-readobj 18 (--sections, --program-headers, --macho-segment); llvm-objdump --universal-headers", files: layouts })}\n`,
    entropy: `${JSON.stringify({ note, tool: v.python3, block: 4096, files: entropy })}\n`,
    symbols: `${JSON.stringify({ note, tool: "llvm-nm, llvm-readobj, llvm-objdump, llvm-dwarfdump 18", files: syms })}\n`,
    notes: notesJson(notes),
    go: goJson(),
    resources: `${JSON.stringify({ note, tool: "llvm-readobj 18 --coff-resources; pefile 2024.8.26", files: resources }, null, 1)}\n`,
    macho: `${JSON.stringify({ note, tool: "llvm-objdump 18 --macho --private-headers", files: macho })}\n`,
    model: `${JSON.stringify({ note, tool: "scripts/oracle-model.py (Python stdlib), cross-checked against the gguf and safetensors packages", files: model })}\n`,
    pesec: `${JSON.stringify({ note, tool: "llvm-readobj 18 --file-headers --coff-load-config", files: pesec })}\n`,
    rust: rustJson(),
    names: namesJson(),
    set: setJson(),
    functions: functionsJson(),
    machofacts: machofactsJson(),
    slices: slicesJson(),
    imports: importsJson(),
  };
}

if (import.meta.main && process.argv[2] === "rust") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(RUST_KEY, rustJson());
  console.log(`wrote ${RUST_KEY}`);
} else if (import.meta.main && process.argv[2] === "names") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(NAMES_KEY, namesJson());
  console.log(`wrote ${NAMES_KEY}`);
} else if (import.meta.main && process.argv[2] === "set") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(SET_KEY, setJson());
  console.log(`wrote ${SET_KEY}`);
} else if (import.meta.main && process.argv[2] === "go") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(GO_KEY, goJson());
  console.log(`wrote ${GO_KEY}`);
} else if (import.meta.main && process.argv[2] === "functions") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(FUNCTIONS_KEY, functionsJson());
  console.log(`wrote ${FUNCTIONS_KEY}`);
} else if (import.meta.main && process.argv[2] === "machofacts") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(MACHOFACTS_KEY, machofactsJson());
  console.log(`wrote ${MACHOFACTS_KEY}`);
} else if (import.meta.main && process.argv[2] === "slices") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(SLICES_KEY, slicesJson());
  console.log(`wrote ${SLICES_KEY}`);
} else if (import.meta.main && process.argv[2] === "imports") {
  mkdirSync(ORACLE_DIR, { recursive: true });
  writeFileSync(IMPORTS_KEY, importsJson());
  console.log(`wrote ${IMPORTS_KEY}`);
} else if (import.meta.main) {
  const out = build();
  const pairs: [string, string][] = [
    [STRINGS_KEY, out.strings],
    [SEARCH_KEY, out.search],
    [LAYOUT_KEY, out.layout],
    [ENTROPY_KEY, out.entropy],
    [SYMBOLS_KEY, out.symbols],
    [NOTES_KEY, out.notes],
    [GO_KEY, out.go],
    [RESOURCES_KEY, out.resources],
    [MACHO_KEY, out.macho],
    [PESEC_KEY, out.pesec],
    [MODEL_KEY, out.model],
    [RUST_KEY, out.rust],
    [NAMES_KEY, out.names],
    [SET_KEY, out.set],
    [FUNCTIONS_KEY, out.functions],
    [MACHOFACTS_KEY, out.machofacts],
    [SLICES_KEY, out.slices],
    [IMPORTS_KEY, out.imports],
  ];
  if (process.argv.includes("--check")) {
    // tool versions may differ between machines; the answers may not
    const strip = (s: string) => {
      const j = JSON.parse(s) as Record<string, unknown>;
      delete j.tools;
      delete j.tool;
      return JSON.stringify(j);
    };
    const stale = pairs.filter(([p, s]) => !existsSync(p) || strip(readFileSync(p, "utf8")) !== strip(s));
    for (const [p] of stale) console.error(`${p} is not the tools' current answer; run node scripts/oracle.ts`);
    if (stale.length) process.exit(1);
    console.log(`the byte-level answer keys match the tools (${readdirSync(BIN).length} fixtures)`);
  } else {
    mkdirSync(ORACLE_DIR, { recursive: true });
    for (const [p, s] of pairs) writeFileSync(p, s);
    console.log(`wrote ${pairs.map(([p]) => p).join(", ")}`);
  }
}
