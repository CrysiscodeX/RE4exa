// The answer key for facts about Mach-O files (bench/oracle/machofacts.json), from tools that share
// no code with reax:
// - llvm-objdump 18 --macho --private-headers: the header's flags, the thread command's flavor and
//   program counter, and LC_MAIN's offset, of the files scripts/macho-synth.ts builds;
// - llvm-nm 18 -m, and -a for the number of debugger entries: the symbols of those files and of the
//   Mach-O object file in fixtures/extra; -a also for the Mach-O files in fixtures/bin;
// - GNU readelf -Ws: the symbols of the ELF object file made from the same source;
// - Apple's mach-o/loader.h in the pinned zig: the numbers and names of the header's flags, the file
//   types, the load commands and the platforms.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EXTRA, FACTS_ELF, FACTS_MACHO, ZIG } from "./extra-fixtures.ts";
import { buildMacho, SYNTH_MACHO } from "./macho-synth.ts";

const BIN = join(EXTRA, "..", "bin");

function ask(tools: string[], args: string[]): string {
  for (const bin of tools) {
    const r = spawnSync(bin, args, { encoding: "latin1", maxBuffer: 1 << 26, env: { ...process.env, LC_ALL: "C" } });
    if (r.error) continue;
    if (r.status !== 0) throw new Error(`${bin} ${args.join(" ")}: ${r.stderr.trim()}`);
    return r.stdout;
  }
  throw new Error(`none of ${tools.join(", ")} is installed`);
}

/** The names llvm-objdump has for the header's flags, and what it says of the start of the program. */
function headerKey(path: string) {
  const out = ask(["llvm-objdump-18", "llvm-objdump"], ["--macho", "--private-headers", path]);
  // MH_MAGIC, the CPU and its subtype, caps, file type, two counts; then the flags, by name or in hex
  const flags = /^\s*MH_MAGIC.*$/m.exec(out)![0].trim().split(/\s+/).slice(7);
  const threads = [...out.matchAll(/^\s+flavor (\S+)$/gm)].map((m) => m[1]!);
  const pc = /\b(?:rip|eip|pc)\s+(0x[0-9a-f]+)/.exec(out)?.[1];
  const main = /^\s+entryoff (\d+)$/m.exec(out)?.[1];
  return {
    flags: flags.filter((x) => !x.startsWith("0x")).map((x) => x.replace(/^MH_/, "")),
    ...(threads.length ? { flavors: threads } : {}),
    ...(pc ? { pc: `0x${BigInt(pc).toString(16)}` } : {}),
    ...(main ? { entryoff: Number(main) } : {}),
  };
}

/** One symbol: where it is ("undefined", "common", "absolute", "indirect" or "segment,section"), its value,
 * what llvm-nm says of its binding, and the name that an indirect symbol stands for. */
export interface FactSymbol {
  name: string;
  where: string;
  value: string | null;
  bind: string;
  for?: string;
}
const nmLines = (path: string, ...args: string[]) => ask(["llvm-nm-18", "llvm-nm"], [...args, "-p", path]).split("\n");
/** With -a a debugger entry is listed too: its section's number and description, not a type letter. */
const isStab = (line: string) => /^[0-9a-f]+ - /.test(line);

function nmKey(path: string): { symbols: FactSymbol[]; stabs: number } {
  const stabs = nmLines(path, "-a").filter(isStab).length;
  const symbols: FactSymbol[] = [];
  for (const line of nmLines(path, "-m").filter((x) => x !== "")) {
    const m =
      /^([0-9a-f]+| +) \(([^)]*)\)(?: \(alignment 2\^\d+\))? ((?:weak )?(?:private )?(?:non-)?external(?: automatically hidden)?) (.*)$/.exec(
        line,
      );
    if (!m) throw new Error(`unexpected llvm-nm line: ${JSON.stringify(line)}`);
    const value = m[1]!.trim() ? `0x${BigInt(`0x${m[1]}`).toString(16)}` : null;
    const indirect = m[2] === "indirect" ? /^(.*) \(for (.*)\)$/.exec(m[4]!)! : null;
    symbols.push({
      name: indirect ? indirect[1]! : m[4]!,
      where: m[2]!,
      value,
      bind: m[3]!,
      ...(indirect ? { for: indirect[2]! } : {}),
    });
  }
  return { symbols, stabs };
}

/** How many debugger entries each slice of each Mach-O file in fixtures/bin has, in the file's order. */
function binStabs(): Record<string, number[]> {
  const out: Record<string, number[]> = {};
  for (const f of readdirSync(BIN).sort()) {
    const path = join(BIN, f);
    if (!["cffaedfe", "cafebabe"].includes(readFileSync(path).toString("hex", 0, 4))) continue;
    const slices: number[] = [];
    for (const line of nmLines(path, "-a", "--arch=all")) {
      // a universal file's slices each have a line before them
      if (/ \(for architecture \S+\):$/.test(line)) slices.push(0);
      else if (isStab(line)) slices.push((slices.pop() ?? 0) + 1);
    }
    out[f] = slices.length ? slices : [0];
  }
  return out;
}

/** The named symbols of an ELF file as readelf prints them: value and size, type, binding, section. */
function readelfKey(path: string) {
  const out = ask(["readelf"], ["-W", "-s", path]);
  const rows = [...out.matchAll(/^\s*\d+: ([0-9a-f]+)\s+(\d+|0x[0-9a-f]+) (\w+)\s+(\w+)\s+\w+\s+(\w+) (\S+)$/gm)];
  return rows.map((m) => ({
    name: m[6]!,
    value: `0x${BigInt(`0x${m[1]}`).toString(16)}`,
    size: Number(m[2]),
    type: m[3]!,
    bind: m[4]!,
    section: m[5]!,
  }));
}

/** Names by number, from loader.h; the flags and the file types both start with MH_, so each is
 * read from the part of the file that lists it. */
function headerNames(): Record<"flags" | "filetypes" | "commands" | "platforms", Record<string, string>> {
  const path = join(dirname(ZIG), "lib", "libc", "include", "any-macos-any", "mach-o", "loader.h");
  const text = readFileSync(path, "latin1");
  const part = (from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));
  const types = part("Constants for the filetype field of the mach_header", "Constants for the flags field");
  const flags = part("Constants for the flags field of the mach_header", "struct load_command {");
  const read = (s: string, prefix: string) => {
    const names: Record<string, string> = {};
    const line = new RegExp(
      `^#\\s*define\\s+${prefix}(\\w+)\\s+\\(?(0x[0-9a-fA-F]+|\\d+)(\\s*\\|\\s*LC_REQ_DYLD)?`,
      "gm",
    );
    for (const [, name, value, required] of s.matchAll(line)) {
      if (prefix === "LC_" && name === "REQ_DYLD") continue;
      names[String(Number(value) + (required ? 0x80000000 : 0))] = name!;
    }
    if (Object.keys(names).length < 10) throw new Error(`${path}: only ${Object.keys(names).length} ${prefix} names`);
    return names;
  };
  return {
    flags: read(flags, "MH_"),
    filetypes: read(types, "MH_"),
    commands: read(text, "LC_"),
    platforms: read(text, "PLATFORM_"),
  };
}

export function machofactsJson(): string {
  const dir = mkdtempSync(join(tmpdir(), "reax-machofacts-"));
  try {
    const files = Object.fromEntries(
      Object.entries(SYNTH_MACHO).map(([name, spec]) => {
        const bytes = buildMacho(spec);
        const path = join(dir, name);
        writeFileSync(path, bytes);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        // llvm-nm fails on a file without symbols
        return [name, { sha256, ...headerKey(path), ...(spec.symbols ? nmKey(path) : {}) }];
      }),
    );
    const key = {
      note: "Generated by scripts/oracle.ts from independent tools; do not edit.",
      tool: "llvm-objdump 18 --macho --private-headers; llvm-nm 18 -m and -a; GNU readelf -Ws; mach-o/loader.h of zig 0.15.2",
      names: headerNames(),
      files,
      macho: { [FACTS_MACHO]: nmKey(join(EXTRA, FACTS_MACHO)) },
      stabs: binStabs(),
      elf: { [FACTS_ELF]: readelfKey(join(EXTRA, FACTS_ELF)) },
    };
    return `${JSON.stringify(key, null, 1)}\n`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
