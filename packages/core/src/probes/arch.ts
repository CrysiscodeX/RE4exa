// One spelling per CPU architecture. The readers report what each format calls it (ELF "x86-64",
// PE "amd64", Mach-O "arm64"); agents and tools write any of these. Both the verifier and reax
// compare through this map, so "x86_64", "amd64" and "x86-64" are the same claim.
// Apple has a second kind of arm64 code (arm64e, with pointer authentication) and of x86_64 code
// (x86_64h, for Haswell). One file can hold both kinds of either, so a slice is named by its kind.
// The version of 32-bit arm code is no kind: the readers call all of it arm, so armv7 means arm. Only
// the PE reader has a name of its own for Windows' code, armnt, which is treated as a kind of arm.
// RISC-V's two word sizes are kinds too, riscv64 and riscv32, and riscv means either.

const ARCH: Record<string, string> = {
  "x86-64": "x86_64",
  x86_64: "x86_64",
  x86_64h: "x86_64",
  amd64: "x86_64",
  x64: "x86_64",
  arm64: "aarch64",
  aarch64: "aarch64",
  arm64e: "aarch64",
  "arm64-v8a": "aarch64",
  arm: "arm",
  armnt: "arm",
  armv7: "arm",
  armv7s: "arm",
  armv7k: "arm",
  armv7l: "arm",
  armhf: "arm",
  "armeabi-v7a": "arm",
  i386: "x86",
  i686: "x86",
  x86: "x86",
  ia32: "x86",
  riscv: "riscv",
  riscv32: "riscv",
  riscv64: "riscv",
  "0x5032": "riscv", // IMAGE_FILE_MACHINE_RISCV32, which the PE reader gives by its number
};

const KINDS = new Set(["arm64e", "x86_64h", "armnt", "riscv32", "riscv64"]);

/** The other names that the readers give. Each has one spelling here. */
const OTHERS = new Set("arm64_32 bpf ia64 loongarch mips ppc ppc64 s390 sparc sparcv9 superh wasm32".split(" "));

/** The canonical name of an architecture (lower-cased; names not in the table pass through). Both
 * kinds of arm64 code are aarch64, both kinds of x86_64 code x86_64, armnt is arm, and both kinds of
 * RISC-V code are riscv. */
export function normalizeArch(name: string): string {
  const n = name.trim().toLowerCase();
  return Object.hasOwn(ARCH, n) ? ARCH[n]! : n;
}

/** Whether a word is a name this map or a reader has. Of any other word nobody can say here that a file is
 * not built for it: it may be one more spelling of what the file is built for. */
export function knownArch(name: string): boolean {
  const n = name.trim().toLowerCase();
  return Object.hasOwn(ARCH, n) || OTHERS.has(n);
}

/** The name of a slice: the canonical one, but arm64e, x86_64h, armnt, riscv32 and riscv64 keep theirs. */
export function sliceArch(name: string): string {
  const n = name.trim().toLowerCase();
  if (n === "0x5032") return "riscv32";
  return KINDS.has(n) ? n : normalizeArch(n);
}
