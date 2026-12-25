// Builds the extra fixtures: binaries whose features the zig corpus does not have (a GNU build ID
// and property note, Go build information with a module dependency). They are committed and
// pinned by digest in fixtures/extra/manifest.json; the answer keys are re-derived from the
// committed bytes in CI (scripts/oracle.ts), so a rebuild is never needed to check reax. This
// script records how they were made and is run by hand when one is added.
//   node scripts/extra-fixtures.ts           build into fixtures/extra and write the manifest
//   node scripts/extra-fixtures.ts models   (re)write only the model files, keeping the rest as committed
//   node scripts/extra-fixtures.ts rust     (re)write only the Rust files, keeping the rest as committed
//   node scripts/extra-fixtures.ts go       (re)write only the Go files that keep their symbol table
//   node scripts/extra-fixtures.ts functions (re)write only the object file, the DLL with chained
//                                            unwind data and the wasm module with several export
//                                            names, keeping the rest as committed
//   node scripts/extra-fixtures.ts facts    (re)write only the two object files with common symbols
//   node scripts/extra-fixtures.ts slices   (re)write only the universal object file with two kinds of
//                                            x86_64 and of arm64 code (clang and llvm-lipo 18)
//   node scripts/extra-fixtures.ts binds    (re)write only the stripped Mach-O programs whose bind
//                                            tables name more than their symbol table
//   node scripts/extra-fixtures.ts --check   the committed files match the manifest
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalisePE } from "./fixtures.ts";

const REAX = join(import.meta.dirname, "..");
export const EXTRA = join(REAX, "fixtures", "extra");
export const EXTRA_MANIFEST = join(EXTRA, "manifest.json");

export interface ExtraFixture {
  sha256: string;
  size: number;
  format: string;
  made: string;
}

function sh(cmd: string, args: string[], opts: { cwd?: string; env?: Record<string, string> } = {}): string {
  const r = spawnSync(cmd, args, { encoding: "utf8", cwd: opts.cwd, env: { ...process.env, ...opts.env } });
  if (r.error || r.status !== 0) throw new Error(`${cmd} ${args.join(" ")}: ${r.error?.message ?? r.stderr}`);
  return r.stdout.trim();
}

const C_SRC = `#include <stdio.h>
#include <string.h>
const char reax_note_tag[] = "reax-extra-fixture";
int reax_len(const char *s) { return (int)strlen(s); }
int main(int argc, char **argv) { printf("%s %d\\n", reax_note_tag, reax_len(argc > 1 ? argv[1] : "")); return 0; }
`;

const GO_MAIN = `package main

import (
	"fmt"

	"example.com/reaxlib"
)

func main() { fmt.Println(reaxlib.Greet("reax")) }
`;
const GO_LIB = `package reaxlib

// Greet is the dependency's one function, so the binary links the module.
func Greet(who string) string { return "hello, " + who }
`;

/** A PE with a version resource, a string table and a manifest (compiled from .rc by zig). */
const RC_SRC =
  '#include <winver.h>\n1 VERSIONINFO\nFILEVERSION 1,2,3,4\nPRODUCTVERSION 1,2,0,0\nFILEFLAGSMASK 0x3fL\nFILEFLAGS 0x0L\nFILEOS VOS_NT_WINDOWS32\nFILETYPE VFT_APP\nFILESUBTYPE 0x0L\nBEGIN\n  BLOCK "StringFileInfo"\n  BEGIN\n    BLOCK "040904b0"\n    BEGIN\n      VALUE "CompanyName", "reax fixtures"\n      VALUE "FileDescription", "reax resource fixture"\n      VALUE "FileVersion", "1.2.3.4"\n      VALUE "OriginalFilename", "rsrc-x86_64-windows.exe"\n      VALUE "ProductName", "reax"\n      VALUE "ProductVersion", "1.2"\n    END\n  END\n  BLOCK "VarFileInfo"\n  BEGIN\n    VALUE "Translation", 0x409, 1200\n  END\nEND\nSTRINGTABLE\nBEGIN\n  101 "reax string one"\n  102 "reax string two"\nEND\n1 24 "app.manifest"\n';
const RC_MANIFEST =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">\n  <assemblyIdentity name="reax.fixture" version="1.2.3.4" type="win32"/>\n</assembly>\n';
export const ZIG = process.env.REAX_ZIG ?? "/tmp/reax-zig/ziglang/zig";

function build(): Record<string, ExtraFixture> {
  mkdirSync(EXTRA, { recursive: true });
  const tmp = mkdtempSync(join(tmpdir(), "reax-extra-"));
  const out: Record<string, ExtraFixture> = {};
  try {
    // C with a SHA-1 build ID and the x86 IBT/SHSTK property note
    writeFileSync(join(tmp, "note.c"), C_SRC);
    const gcc = sh("gcc", ["--version"]).split("\n")[0]!;
    const cName = "c-notes-x86_64-linux-gnu";
    sh("gcc", ["-O1", "-fcf-protection=full", "-Wl,--build-id=sha1", "-o", join(EXTRA, cName), join(tmp, "note.c")]);
    out[cName] = { ...digest(cName), format: "elf", made: `${gcc}: gcc -O1 -fcf-protection=full -Wl,--build-id=sha1` };
    // PE resources: VERSIONINFO, STRINGTABLE and RT_MANIFEST
    writeFileSync(join(tmp, "res.rc"), RC_SRC);
    writeFileSync(join(tmp, "app.manifest"), RC_MANIFEST);
    writeFileSync(join(tmp, "main.c"), "int main(void) { return 0; }\n");
    const zigv = sh(ZIG, ["version"]);
    const rName = "rsrc-x86_64-windows.exe";
    sh(ZIG, ["cc", "-target", "x86_64-windows-gnu", "-O1", "-s", "-o", join(EXTRA, rName), "main.c", "res.rc"], {
      cwd: tmp,
    });
    out[rName] = {
      ...digest(rName),
      format: "pe",
      made: `zig ${zigv}: zig cc -target x86_64-windows-gnu -O1 -s main.c res.rc`,
    };
    // Go with a module dependency (replaced by a local path), outside any VCS checkout
    mkdirSync(join(tmp, "go", "app"), { recursive: true });
    mkdirSync(join(tmp, "go", "reaxlib"), { recursive: true });
    writeFileSync(join(tmp, "go", "reaxlib", "go.mod"), "module example.com/reaxlib\n\ngo 1.24\n");
    writeFileSync(join(tmp, "go", "reaxlib", "lib.go"), GO_LIB);
    writeFileSync(
      join(tmp, "go", "app", "go.mod"),
      "module example.com/reaxgo\n\ngo 1.24\n\nrequire example.com/reaxlib v0.1.0\n\nreplace example.com/reaxlib => ../reaxlib\n",
    );
    writeFileSync(join(tmp, "go", "app", "main.go"), GO_MAIN);
    const gov = sh("go", ["version"]);
    for (const [goos, goarch, name] of [
      ["linux", "amd64", "go-hello-x86_64-linux"],
      ["windows", "amd64", "go-hello-x86_64-windows.exe"],
    ] as const) {
      sh("go", ["build", "-trimpath", "-ldflags=-s -w", "-o", join(EXTRA, name), "."], {
        cwd: join(tmp, "go", "app"),
        env: { CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch, GOFLAGS: "-mod=mod", GOTOOLCHAIN: "local" },
      });
      out[name] = {
        ...digest(name),
        format: goos === "linux" ? "elf" : "pe",
        made: `${gov}: CGO_ENABLED=0 GOOS=${goos} GOARCH=${goarch} go build -trimpath -ldflags="-s -w"`,
      };
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

function digest(name: string): { sha256: string; size: number } {
  const b = readFileSync(join(EXTRA, name));
  return { sha256: createHash("sha256").update(b).digest("hex"), size: b.length };
}

/** GGUF and safetensors files written by the formats' own Python writers (scripts/model-fixtures.py). */
function buildModels(): Record<string, ExtraFixture> {
  const py = process.env.REAX_FIXVENV_PYTHON ?? "/tmp/reax-fixvenv/bin/python";
  const v = JSON.parse(sh(py, [join(import.meta.dirname, "model-fixtures.py"), EXTRA])) as Record<string, string>;
  const made = (w: string) => `${w} ${v[w]} (numpy ${v.numpy}): scripts/model-fixtures.py`;
  const out: Record<string, ExtraFixture> = {};
  for (const name of readdirSync(EXTRA).filter((f) => /\.(gguf|safetensors)$/.test(f)))
    out[name] = {
      ...digest(name),
      format: name.endsWith(".gguf") ? "gguf" : "safetensors",
      made: made(name.endsWith(".gguf") ? "gguf" : "safetensors"),
    };
  return out;
}

// The Rust fixture: cargo-auditable's dependency data (.dep-v0) for a binary with a local path
// library (a feature on), a local build-dependency and one pinned crates.io crate. The sources are
// in fixtures/extra-src/rust-deps (not fixtures/src, which the zig build copies whole, nor
// fixtures/extra, whose every entry must be a pinned file). Built once on an Apple Silicon Mac with
// Homebrew's toolchain, which has only the host's standard library, so it is a Mach-O; ELF, PE and
// wasm .dep-v0 have no real fixture (DECISION-LOG D-11). It was made with these tools, by
//   PATH=/tmp/reax-cargo/bin:/opt/homebrew/bin:$PATH CARGO_HOME=/tmp/reax-cargo \
//   RUSTFLAGS="--remap-path-prefix=<build dir>=/reax --remap-path-prefix=/tmp/reax-cargo=/cargo" \
//   cargo auditable build --release --locked
// in a copy of the sources under /tmp, which is removed afterwards.
export const RUST_SRC = join(REAX, "fixtures", "extra-src", "rust-deps");
export const RUSTC_VV = "rustc 1.99.1 (58cf8f9c3 2026-10-13) (Homebrew)";
export const RUSTC_COMMIT = "58cf8f9c35b355199727627d07ae34a4e2846d67";
export const CARGO_V = "cargo 1.99.1 (5f94df478 2026-08-27) (Homebrew)";
export const CARGO_AUDITABLE = "cargo-auditable 0.7.7";
export const RUST_AUDIT_INFO = "rust-audit-info 0.5.4";
const CARGO_HOME = "/tmp/reax-cargo";
const RUST_CMD = "cargo auditable build --release --locked";

function buildRust(): Record<string, ExtraFixture> {
  // under /tmp, which macOS resolves under /private/tmp: both spellings are remapped
  const tmp = mkdtempSync("/tmp/reax-rust-");
  const real = realpathSync(tmp);
  const name = "rust-deps-aarch64-apple-darwin";
  try {
    cpSync(RUST_SRC, tmp, { recursive: true });
    const env = {
      PATH: `${CARGO_HOME}/bin:/opt/homebrew/bin:${process.env.PATH ?? ""}`,
      CARGO_HOME,
      RUSTFLAGS: [
        `--remap-path-prefix=${tmp}=/reax`,
        `--remap-path-prefix=${real}=/reax`,
        `--remap-path-prefix=${CARGO_HOME}=/cargo`,
        `--remap-path-prefix=${realpathSync(CARGO_HOME)}=/cargo`,
      ].join(" "),
    };
    const vv = sh("rustc", ["-vV"], { env });
    const commit = /^commit-hash: (\w+)$/m.exec(vv)?.[1];
    const line = vv.split("\n")[0]!;
    if (line !== RUSTC_VV || commit !== RUSTC_COMMIT) throw new Error(`rustc is ${line} (${commit}), not ${RUSTC_VV}`);
    const cargo = sh("cargo", ["-V"], { env });
    if (cargo !== CARGO_V) throw new Error(`cargo is ${cargo}, not ${CARGO_V}`);
    // what `cargo install --list --root` prints, read from cargo's own record of the install
    const tools = readFileSync(join(CARGO_HOME, ".crates.toml"), "utf8");
    for (const t of [CARGO_AUDITABLE, RUST_AUDIT_INFO])
      if (!tools.includes(`"${t} (registry+`)) throw new Error(`${t} is not installed in ${CARGO_HOME}`);
    sh("cargo", RUST_CMD.split(" ").slice(1), { cwd: tmp, env });
    copyFileSync(join(tmp, "target", "release", "reaxrs"), join(EXTRA, name));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return {
    [name]: {
      ...digest(name),
      format: "macho",
      made: `${RUSTC_VV} commit-hash ${RUSTC_COMMIT}; ${CARGO_V}; ${CARGO_AUDITABLE}; ${RUST_AUDIT_INFO}: RUSTFLAGS="--remap-path-prefix=<build dir>=/reax --remap-path-prefix=/tmp/reax-cargo=/cargo" ${RUST_CMD} (fixtures/extra-src/rust-deps)`,
    },
  };
}

/** A Go program that imports nothing, so that the files stay small. */
const GO_SMALL = `package main

//go:noinline
func double(n int) int { return n + n }

func main() { println("reax", double(21)) }
`;

// Go programs that keep their symbol table (-ldflags=-w leaves out only DWARF), where `go tool nm`
// reads the address of every function: the key for what reax reads from the pclntab and the module
// data. Built by the Go on PATH (the manifest names it), which has to be 1.26 or later: only from
// then on does the pclntab not say where the code starts.
function buildGoSymtab(): Record<string, ExtraFixture> {
  const out: Record<string, ExtraFixture> = {};
  const tmp = mkdtempSync(join(tmpdir(), "reax-go-"));
  try {
    writeFileSync(join(tmp, "go.mod"), "module example.com/reaxaddr\n\ngo 1.27\n");
    writeFileSync(join(tmp, "main.go"), GO_SMALL);
    const gov = sh("go", ["version"], { env: { GOTOOLCHAIN: "local" } });
    for (const [goos, goarch, format, name] of [
      ["linux", "amd64", "elf", "go-symtab-x86_64-linux"],
      ["darwin", "arm64", "macho", "go-symtab-aarch64-macos"],
      ["windows", "amd64", "pe", "go-symtab-x86_64-windows.exe"],
    ] as const) {
      sh("go", ["build", "-trimpath", "-ldflags=-w", "-o", join(EXTRA, name), "."], {
        cwd: tmp,
        env: { CGO_ENABLED: "0", GOOS: goos, GOARCH: goarch, GOFLAGS: "", GOPROXY: "off", GOTOOLCHAIN: "local" },
      });
      out[name] = {
        ...digest(name),
        format,
        made: `${gov}: CGO_ENABLED=0 GOOS=${goos} GOARCH=${goarch} go build -trimpath -ldflags=-w`,
      };
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

/** An ELF object file: functions in sections of their own, so that most of them start at offset 0,
 * two in one section, an alias, a local and a weak one, data, an undefined symbol and an unwind
 * table with relocations. Each function holds a constant of its own, which finds its bytes. */
export const OBJECT_FIXTURE = "sections-x86_64-linux-gnu.o";
const OBJECT_SRC = `extern int reax_external(int);
int reax_counter = 7;
const char reax_text[] = "reax object fixture";
static int reax_zeroed[4];
int reax_first(int a) { return a + 0x11111111; }
extern int reax_alias(int a) __attribute__((alias("reax_first")));
static __attribute__((noinline)) int reax_local(int a) { return a ^ 0x22222222; }
__attribute__((weak)) int reax_weak(int a) { return a + 0x33333333; }
__attribute__((section(".text.pair"))) int reax_pair_a(int a) { return a ^ 0x44444444; }
__attribute__((section(".text.pair"))) int reax_pair_b(int a) { return a ^ 0x55555555; }
int reax_caller(int a) {
  reax_zeroed[a & 3] += reax_counter++;
  return reax_external(reax_local(a)) + reax_weak(a) + reax_zeroed[0] + 0x66666666;
}
`;

/** An x64 DLL whose .pdata describes one function in three entries: itself, a part right after it,
 * and a part of that part behind the other functions (the linker sorts .text$a, $b, $m, $y). Two
 * functions call nothing and are not in .pdata: one is exported, the other is the entry point. */
export const CHAINED_FIXTURE = "chained-x86_64-windows.dll";
const asmFunction = (name: string, body: string) =>
  `.globl ${name}\n.def ${name}; .scl 2; .type 32; .endef\n.p2align 4\n${name}:\n${body}\n`;
const CHAINED_SRC = `.section .text$a,"xr"
${asmFunction("reax_whole", ".seh_proc reax_whole\npushq %rbx\n.seh_pushreg %rbx\n.seh_endprologue\nmovl %ecx, %ebx\ntestl %ecx, %ecx\nje .Lnext\njmp .Lapart\n.p2align 4, 0xcc")}
.section .text$b,"xr"
.Lnext:
.seh_startchained
pushq %rsi
.seh_pushreg %rsi
.seh_endprologue
movl $0x11111111, %eax
popq %rsi
popq %rbx
retq
.section .text$y,"xr"
.Lapart:
.seh_startchained
pushq %rdi
.seh_pushreg %rdi
.seh_endprologue
movl $0x22222222, %eax
popq %rdi
popq %rsi
popq %rbx
retq
.seh_endchained
.section .text$b,"xr"
.seh_endchained
.section .text$a,"xr"
.seh_endproc
.section .text$m,"xr"
${asmFunction("reax_between", ".seh_proc reax_between\npushq %rbx\n.seh_pushreg %rbx\n.seh_endprologue\nmovl $0x33333333, %eax\npopq %rbx\nretq\n.seh_endproc")}
${asmFunction("reax_leaf", "movl $0x44444444, %eax\nretq")}
${asmFunction("_DllMainCRTStartup", "movl $1, %eax\nretq")}
.section .drectve,"yn"
.ascii " -export:reax_whole -export:reax_between -export:reax_leaf"
`;

/** A wasm module whose functions have more than one name: a name section's and an export's, two
 * exports, one export, and a name section's only. */
export const EXPORTS_FIXTURE = "exports-wasm32.wasm";
const EXPORTS_SRC = `int reax_calls;
int dlfirst(int a) { return reax_calls += a; }
extern int first(int a) __attribute__((alias("dlfirst")));
int freeU8(int a) { return a ^ 0x11; }
extern int freeUsize(int a) __attribute__((alias("freeU8")));
__attribute__((noinline)) static int hidden(int a) { return a * reax_calls; }
int single(int a) { return hidden(a) + 1; }
`;

function buildFunctions(): Record<string, ExtraFixture> {
  const tmp = mkdtempSync(join(tmpdir(), "reax-functions-"));
  const zig = `zig ${sh(ZIG, ["version"])}`;
  const out: Record<string, ExtraFixture> = {};
  try {
    for (const [name, format, source, text, args] of [
      [
        OBJECT_FIXTURE,
        "elf",
        "object.c",
        OBJECT_SRC,
        "cc -target x86_64-linux-gnu.2.28 -O1 -g0 -ffunction-sections -fno-addrsig -c object.c",
      ],
      [CHAINED_FIXTURE, "pe", "chained.s", CHAINED_SRC, "cc -target x86_64-windows-gnu -nostdlib -shared -s chained.s"],
      [
        EXPORTS_FIXTURE,
        "wasm",
        "exports.c",
        EXPORTS_SRC,
        "cc -target wasm32-freestanding -O1 -g0 -nostdlib -Wl,--no-entry -Wl,--export=first -Wl,--export=freeUsize -Wl,--export=freeU8 -Wl,--export=single exports.c",
      ],
    ] as const) {
      writeFileSync(join(tmp, source), text);
      sh(ZIG, [...args.split(" "), "-o", name], { cwd: tmp }); // for a DLL, with other files beside it
      const bytes = readFileSync(join(tmp, name));
      const pe = format === "pe"; // the linker writes the time into it
      writeFileSync(join(EXTRA, name), pe ? normalisePE(bytes) : bytes);
      const made = `${zig}: zig ${args}${pe ? "; normalisePE: TimeDateStamp = 0" : ""}`;
      out[name] = { ...digest(name), format, made };
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

/** A Mach-O and an ELF object file from one source: common symbols, which have a size and no address
 * yet, imports that may be missing, a weak definition and a local function. */
export const FACTS_MACHO = "facts-aarch64-macos.o";
export const FACTS_ELF = "facts-x86_64-linux-gnu.o";
const FACTS_SRC = `int reax_shared[1024];
int reax_single;
extern int reax_present;
extern int reax_maybe __attribute__((weak_import));
extern int reax_call(int) __attribute__((weak_import));
__attribute__((weak)) int reax_weak(int a) { return a + 0x11111111; }
static __attribute__((noinline)) int reax_local(int a) { return a ^ 0x22222222; }
int reax_defined(int a) {
  reax_shared[a & 7] = reax_single;
  if (&reax_maybe) a += reax_maybe;
  if (reax_call) a += reax_call(a);
  return reax_local(a) + reax_weak(a) + reax_present;
}
`;
const CLANG = "clang-18";

function buildFacts(): Record<string, ExtraFixture> {
  const tmp = mkdtempSync(join(tmpdir(), "reax-facts-"));
  const version = sh(CLANG, ["--version"]).split("\n")[0]!;
  const out: Record<string, ExtraFixture> = {};
  try {
    writeFileSync(join(tmp, "facts.c"), FACTS_SRC);
    for (const [name, format, target] of [
      [FACTS_MACHO, "macho", "arm64-apple-macos12"],
      [FACTS_ELF, "elf", "x86_64-linux-gnu -fno-addrsig"],
    ] as const) {
      const args = `--target=${target} -O1 -g0 -fcommon -fno-ident -c facts.c`;
      sh(CLANG, [...args.split(" "), "-o", join(EXTRA, name)], { cwd: tmp });
      const made = `${version}: ${CLANG} ${args}`;
      out[name] = { ...digest(name), format, made };
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

/** A universal object file with both kinds of x86_64 and of arm64 code. Every slice has the function
 * reax_every, and a function and a variable named after the slice. */
export const SLICES_FIXTURE = "slices-universal-macos.o";
const SLICES_SRC = `__attribute__((noinline)) int reax_every(int a) { return a ^ VALUE; }
int ONLY(int a) { return reax_every(a) + 1; }
int DATA = VALUE;
`;
const SLICE_VALUES = { x86_64: 0x11111111, x86_64h: 0x22222222, arm64: 0x33333333, arm64e: 0x44444444 };

function buildSlices(): Record<string, ExtraFixture> {
  const tmp = mkdtempSync(join(tmpdir(), "reax-slices-"));
  const archs = Object.entries(SLICE_VALUES);
  const cc = (arch: string, value: string) =>
    `--target=${arch}-apple-macos12 -O1 -g0 -DVALUE=${value} -DONLY=reax_only_${arch} -DDATA=reax_data_${arch} -c slices.c -o ${arch}.o`;
  const lipo = `-create ${archs.map(([a]) => `${a}.o -segalign ${a} 10`).join(" ")}`;
  try {
    writeFileSync(join(tmp, "slices.c"), SLICES_SRC);
    for (const [a, v] of archs) sh("clang-18", cc(a, `${v}`).split(" "), { cwd: tmp });
    sh("llvm-lipo-18", [...lipo.split(" "), "-output", join(EXTRA, SLICES_FIXTURE)], { cwd: tmp });
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  const clang = sh("clang-18", ["--version"]).split("\n")[0];
  const made = `${clang}: clang-18 ${cc("<arch>", "<value>")}; llvm-lipo-18 ${lipo}`;
  return { [SLICES_FIXTURE]: { ...digest(SLICES_FIXTURE), format: "macho-fat", made } };
}

/** Stripped Mach-O programs that call libSystem from a table of pointers, so that only what the loader binds
 * names those functions: one with bind opcodes, one with chained fixups. Both also bind two names weakly
 * that they define themselves, one name from a library that need not have it, and one from any file. The
 * first also binds _reax_hidden weakly, a name that no other table of it has. zig's linker leaves that of
 * hidden names, in arm64 and x86_64 code, when it drops the local symbols (-x). lld binds only exported names
 * weakly, so the exports trie is changed after linking: it calls that function _reax_listed. */
export const BIND_FIXTURE = "binds-x86_64-macos";
export const FIXUPS_FIXTURE = "binds-chained-aarch64-macos";
const BINDS_SRC = `extern "C" {
int printf(const char *, ...);
int execve(const char *, char **, char **);
int unlink(const char *);
int ftruncate(int, long long);
int getentropy(void *, unsigned long) __attribute__((weak_import));
int reax_host(int);
int reax_own(int x) { return x + 1; }
__attribute__((weak)) int reax_spare(int x) { return x * 3; }
}
template <class T> struct Box { static T made; };
template <class T> T Box<T>::made = 7;
typedef void (*fn)(void);
extern "C" fn reax_calls[] = {(fn)execve, (fn)unlink, (fn)ftruncate, (fn)getentropy, (fn)reax_host, (fn)reax_own, (fn)reax_spare};
extern "C" int *reax_places[] = {&Box<int>::made};
#ifdef __x86_64__
extern "C" __attribute__((weak)) int reax_hidden(int x) { return x * 5; }
extern "C" fn reax_more[] = {(fn)reax_hidden};
#endif
int main(int c, char **) { return printf("%d %p\\n", *reax_places[0], (void *)reax_calls[c % 7]); }
`;

function buildBinds(): Record<string, ExtraFixture> {
  const tmp = mkdtempSync(join(tmpdir(), "reax-binds-"));
  const libs = join(ZIG, "..", "lib", "libc", "darwin"); // libSystem.tbd
  const out: Record<string, ExtraFixture> = {};
  try {
    writeFileSync(join(tmp, "binds.cc"), BINDS_SRC);
    for (const [name, arch, form] of [
      [BIND_FIXTURE, "x86_64", "-no_fixup_chains"],
      [FIXUPS_FIXTURE, "arm64", "-fixup_chains"],
    ] as const) {
      const cc = `--target=${arch}-apple-macos12 -O1 -fno-rtti -fno-exceptions -c binds.cc`;
      const ld = `-arch ${arch} -platform_version macos 12.0 12.0 -undefined dynamic_lookup ${form} binds.o -lSystem`;
      sh("clang-18", [...cc.split(" "), "-o", "binds.o"], { cwd: tmp });
      sh("ld64.lld-18", [...ld.split(" "), `-L${libs}`, "-o", name], { cwd: tmp });
      const opcodes = name === BIND_FIXTURE;
      // the label in the trie is the one that does not follow the rest of the name
      const linked = readFileSync(join(tmp, name), "latin1");
      if (opcodes) writeFileSync(join(tmp, name), linked.replace(/(?<!_reax_)hidden\0/, "listed\0"), "latin1");
      sh("llvm-strip-18", ["-o", join(EXTRA, name), name], { cwd: tmp });
      const trie = opcodes ? "; _reax_hidden is _reax_listed in the exports trie" : "";
      const made = `${sh("clang-18", ["--version"]).split("\n")[0]}: clang-18 ${cc}; ld64.lld-18 ${ld}${trie}; llvm-strip-18`;
      out[name] = { ...digest(name), format: "macho", made };
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
  return out;
}

export function extraManifest(dir = EXTRA): Record<string, ExtraFixture> {
  return JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8")).files as Record<string, ExtraFixture>;
}

/** Every way the directory differs from its manifest: a changed, unlisted or missing file. */
export function checkExtra(dir = EXTRA): string[] {
  const m = extraManifest(dir);
  const files = readdirSync(dir).filter((f) => f !== "manifest.json");
  const sha = (f: string) =>
    createHash("sha256")
      .update(readFileSync(join(dir, f)))
      .digest("hex");
  return [
    ...files.filter((f) => !m[f]).map((f) => `${f} is not in the manifest`),
    ...files.filter((f) => m[f] && sha(f) !== m[f].sha256).map((f) => `${f} does not match its digest`),
    ...Object.keys(m)
      .filter((f) => !files.includes(f))
      .map((f) => `${f} is missing`),
  ];
}

if (import.meta.main) {
  if (process.argv.includes("--check")) {
    const problems = checkExtra();
    for (const p of problems) console.error(`fixtures/extra: ${p}`);
    if (problems.length) process.exit(1);
    console.log(`fixtures/extra matches its manifest (${Object.keys(extraManifest()).length} files)`);
  } else if (process.argv.includes("rust")) {
    const files = { ...extraManifest(), ...buildRust() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures (Rust only)`);
  } else if (process.argv.includes("go")) {
    const files = { ...extraManifest(), ...buildGoSymtab() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures (Go with a symbol table only)`);
  } else if (process.argv.includes("functions")) {
    const files = { ...extraManifest(), ...buildFunctions() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(
      `wrote ${Object.keys(files).length} extra fixtures (object file, chained unwind data and wasm exports only)`,
    );
  } else if (process.argv.includes("facts")) {
    const files = { ...extraManifest(), ...buildFacts() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures (object files with common symbols only)`);
  } else if (process.argv.includes("slices")) {
    const files = { ...extraManifest(), ...buildSlices() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures (universal object file only)`);
  } else if (process.argv.includes("binds")) {
    const files = { ...extraManifest(), ...buildBinds() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures (Mach-O bind tables only)`);
  } else if (process.argv.includes("models")) {
    const files = { ...extraManifest(), ...buildModels() };
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures (models only)`);
  } else {
    const files = build();
    writeFileSync(
      EXTRA_MANIFEST,
      `${JSON.stringify({ note: "Built by scripts/extra-fixtures.ts; pinned by digest. Do not edit.", files }, null, 1)}\n`,
    );
    console.log(`wrote ${Object.keys(files).length} extra fixtures`);
  }
}
