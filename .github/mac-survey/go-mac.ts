// Temporary, like the rest of this folder. What reax says of Go programs beside Go's own tools: programs that
// the system's linker linked (cgo, -linkmode=external, a C library), stripped twins of them, one that
// carries another Go program, and the Go programs installed on this machine. It reports, and exits 1
// when an answer differs. Usage, from apps/reax: node --conditions=source <this file> [most installed programs]
import { spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const SRC = new URL("../../apps/reax/src/", import.meta.url);
const { goFunctions } = await import(new URL("readers/go.ts", SRC).href);
const { layout } = await import(new URL("readers/layout.ts", SRC).href);
const { runOperation } = await import(new URL("ops/registry.ts", SRC).href);
const MOST = Number(process.argv[2] ?? 60);
const work = mkdtempSync(join(tmpdir(), "reax-go-mac-"));
const list = (d: string): string[] => {
  try {
    return readdirSync(d).map((x) => join(d, x));
  } catch {
    return [];
  }
};
/** The Go toolchains here, oldest first: those of GitHub's tool folder, or else the one on the path. */
const cached = process.env.RUNNER_TOOL_CACHE ? list(join(process.env.RUNNER_TOOL_CACHE, "go")).flatMap(list) : [];
const number = (d: string) => basename(dirname(d)).split(".").map(Number);
const toolchains = cached
  .filter((d) => existsSync(join(d, "bin/go")))
  .sort((a, b) => {
    const [x, y] = [number(a), number(b)];
    return x[0]! - y[0]! || x[1]! - y[1]! || (x[2] ?? 0) - (y[2] ?? 0);
  });
/** The folder of the `go` command to run; the newest reads what the others wrote. */
const tools = toolchains.at(-1);
const env: NodeJS.ProcessEnv = {
  ...process.env,
  GOPATH: join(work, "path"),
  GOCACHE: join(work, "cache"),
  GOFLAGS: "-mod=mod",
  GOPROXY: "off",
  GOTOOLCHAIN: "local",
  GOTELEMETRY: "off",
};
const go = (args: string[], cwd = work, more: NodeJS.ProcessEnv = {}, from = tools) => {
  const PATH = from ? `${join(from, "bin")}:${process.env.PATH}` : process.env.PATH;
  const command = from ? join(from, "bin/go") : "go";
  const all = { ...env, ...more, PATH, ...(from ? { GOROOT: from } : {}) };
  return spawnSync(command, args, { cwd, env: all, encoding: "utf8", maxBuffer: 1 << 28, timeout: 240_000 });
};

let bad = 0;
const say = (ok: boolean, line: string) => {
  if (!ok) bad++;
  console.log(`${ok ? "  " : "! "}${line}`);
};

/** What `go version -m` says: the version, the path of the main package; null when it knows none. */
function goSays(f: string): { version: string; path: string | null } | null {
  const r = go(["version", "-m", f]);
  const version = /: (.*)$/m.exec(r.stdout.split("\n")[0] ?? "")?.[1];
  if (r.status !== 0 || !version) return null;
  return { version, path: /^\tpath\t(.*)$/m.exec(r.stdout)?.[1] ?? null };
}

/** Every address `go tool nm` gives a function's name, in the forms the function table writes names in. */
function goAddresses(f: string): Map<string, Set<string>> | null {
  const nm = go(["tool", "nm", f]);
  if (nm.status !== 0) return null;
  const by = new Map<string, Set<string>>();
  for (const line of nm.stdout.split("\n")) {
    const m = /^\s*([0-9a-f]+) ([tT]) (.*)$/.exec(line);
    if (!m) continue;
    const a = `0x${m[1]!.replace(/^0+(?=.)/, "")}`;
    const n = m[3]!;
    const i = n.indexOf("[");
    const j = n.lastIndexOf("]");
    for (const x of i >= 0 && j > i ? [n, `${n.slice(0, i + 1)}...${n.slice(j)}`] : [n])
      for (const k of new Set([x, x.replace(/\.abi0$/, ""), x.replace(/^_/, ""), x.replace(/^_/, "").replace(/\.abi0$/, "")]))
        (by.get(k) ?? by.set(k, new Set()).get(k)!).add(a);
  }
  return by.size ? by : null;
}

const formatOf = (f: string): "macho" | "macho-fat" | "elf" | null => {
  const b = Buffer.alloc(4);
  const fd = openSync(f, "r");
  try {
    readSync(fd, b, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  const m = b.readUInt32BE(0);
  if (m === 0xcffaedfe || m === 0xcefaedfe) return "macho";
  if (m === 0xcafebabe || m === 0xcafebabf) return "macho-fat";
  return m === 0x7f454c46 ? "elf" : null;
};
interface Fn {
  name: string;
  entry: string | null;
}
const functions = (f: string, format: string): { funcs: Fn[]; version: string | null; unread: string[] } | null => {
  const b = new Uint8Array(readFileSync(f));
  return goFunctions(b, layout(b, format)[0]!);
};

/** The function starts Apple's linker wrote, as Apple's own tool lists them; null without them or without the tool. */
function starts(f: string): Set<string> | null {
  const r = spawnSync("dyld_info", ["-function_starts", f], { encoding: "utf8", maxBuffer: 1 << 28, timeout: 120_000 });
  if (r.error || r.status !== 0) return null;
  const all = [...r.stdout.matchAll(/^\s+0x([0-9A-Fa-f]+)\b/gm)].map((m) => `0x${m[1]!.toLowerCase().replace(/^0+(?=.)/, "")}`);
  return all.length ? new Set(all) : null;
}

/** The first 16 bytes at an address of a 64-bit Mach-O program that is not universal, from its own load commands. */
function codeOf(f: string): ((address: string, further?: number) => string | null) | null {
  const b = readFileSync(f);
  if (b.readUInt32LE(0) !== 0xfeedfacf) return null;
  const parts: { va: bigint; size: bigint; offset: bigint }[] = [];
  for (let i = b.readUInt32LE(16), at = 32; i > 0; i--, at += b.readUInt32LE(at + 4))
    if (b.readUInt32LE(at) === 0x19)
      parts.push({ va: b.readBigUInt64LE(at + 24), offset: b.readBigUInt64LE(at + 40), size: b.readBigUInt64LE(at + 48) });
  return (address, further = 0) => {
    const a = BigInt(address) + BigInt(further);
    const p = parts.find((x) => a >= x.va && a < x.va + x.size);
    if (!p) return null;
    const o = Number(a - p.va + p.offset);
    return b.toString("hex", o, o + 16);
  };
}
/** The instruction with which most Go functions start: the comparison of the stack pointer with the goroutine's limit. */
const STACK_CHECK = /^(900b40f9|493b6610)/;

/** What the code itself says of the addresses: how many start with that instruction, and how many 16 bytes further. */
function codeSays(f: string, funcs: Fn[]): string {
  const code = codeOf(f);
  if (!code) return "";
  const n = (further: number) => funcs.filter((x) => x.entry !== null && STACK_CHECK.test(code(x.entry, further) ?? "")).length;
  const s = starts(f);
  const held = s && funcs.filter((x) => x.entry !== null && s.has(x.entry)).length;
  return `, stack check at ${n(0)} (16 bytes further ${n(16)})${s ? `, ${held} are among Apple's ${s.size} function starts` : ""}`;
}

/** Compares one program; `twin` is the same program without its symbol table. */
async function compare(f: string, label: string, twin?: string): Promise<void> {
  const format = formatOf(f);
  if (!format) return say(false, `${label}: no program was made`);
  const want = goSays(f);
  const r = await runOperation("inventory.go", { path: basename(f), limit: 1 }, { workspace: dirname(f), home: join(work, "rx") });
  const { go: is, buildInfo } = r.data as { go: boolean; buildInfo: { goVersion: string | null; path: string | null } | null };
  const got = buildInfo && { version: buildInfo.goVersion, path: buildInfo.path ?? null };
  // a program can name another text than a Go version ("unknown"), which reax gives as null
  const version = want && /^(go|devel)/.test(want.version) ? want.version : null;
  const same = want ? got?.version === version && got.path === want.path : !is;
  const fns = functions(f, format);
  const by = want && format !== "macho-fat" ? goAddresses(f) : null;
  let line = `${label}: ${want ? `${want.version} ${want.path}` : "no Go program"}; reax ${same ? "the same" : JSON.stringify({ is, got })}, ${r.coverage}, ${fns?.funcs.length ?? 0} functions`;
  let ok = same;
  if (want && !fns) ok = false;
  if (fns && by) {
    const counts = { same: 0, different: 0, missing: 0, noAddress: 0 };
    const examples: string[] = [];
    for (const x of fns.funcs) {
      const w = by.get(x.name) ?? by.get(x.name.replaceAll("·", "."));
      if (x.entry === null) counts.noAddress++;
      else if (!w) {
        counts.missing++;
        if (counts.missing < 4) examples.push(`${x.name} is not in nm`);
      } else if (w.has(x.entry)) counts.same++;
      else {
        counts.different++;
        if (counts.different < 4) examples.push(`${x.name} ${x.entry}, nm ${[...w].join(" ")}`);
      }
    }
    line += `, addresses ${JSON.stringify(counts)}`;
    if (examples.length) line += ` ${examples.join(" | ")}`;
    if (counts.different || counts.noAddress) ok = false;
  }
  if (fns && format === "macho") line += codeSays(f, fns.funcs);
  if (r.limitations.length) line += `; limitations: ${r.limitations.join(" | ").slice(0, 300)}`;
  if (twin) {
    const t = functions(twin, format);
    const equal = JSON.stringify(t?.funcs) === JSON.stringify(fns?.funcs);
    // the addresses of a program linked again without its symbols may move, the names may not
    const names = JSON.stringify(t?.funcs.map((x) => x.name)) === JSON.stringify(fns?.funcs.map((x) => x.name));
    line += `; stripped twin ${equal ? "equal" : names ? "has the same names, other addresses" : `differs (${t?.funcs.length ?? "no table"})`}`;
    if (t?.unread.length) line += ` ${t.unread.join(" | ").slice(0, 300)}`;
    const [a, b] = [codeOf(f), codeOf(twin)];
    if (a && b && t && fns && names) {
      const alike = (further: number) =>
        fns.funcs.filter((x, i) => x.entry && t.funcs[i]!.entry && a(x.entry) === b(t.funcs[i]!.entry!, further)).length;
      const [here, there] = [alike(0), alike(16)];
      line += `, the same first 16 bytes of code for ${here} (16 bytes further ${there})${codeSays(twin, t.funcs)}`;
      if (here < t.funcs.length * 0.8) ok = false;
    }
    if (!names || !t || t.funcs.some((x) => x.entry === null)) ok = false;
  }
  say(ok, line);
}

// ------------------------------------------------------------------ programs built here
const mod = (dir: string, name: string, files: Record<string, string>) => {
  mkdirSync(join(work, dir), { recursive: true });
  writeFileSync(join(work, dir, "go.mod"), `module example.com/${name}\n\ngo 1.21\n`);
  for (const [f, text] of Object.entries(files)) writeFileSync(join(work, dir, f), text);
};
const BODY = `
type shape interface{ area() float64 }
type square struct{ s float64 }

func (q square) area() float64 { return q.s * q.s }

//go:noinline
func apply(f func(int) int, n int) int { return f(n) }

func work() {
	x := []string{"b", "a", strings.ToUpper("c")}
	sort.Strings(x)
	k := 3
	fmt.Println(x, apply(func(n int) int { return n * k }, len(os.Args)), square{2}.area())
}
`;
const IMPORTS = `import (\n\t"fmt"\n\t"os"\n\t"sort"\n\t"strings"\n)\n`;
const C = `/*\nstatic int twice(int x) { return 2 * x; }\n*/\nimport "C"\n\n`;
mod("pure", "pure", { "main.go": `package main\n\n${IMPORTS}${BODY}\nfunc main() { work() }\n` });
mod("cgo", "cgo", { "main.go": `package main\n\n${C}${IMPORTS}${BODY}\nfunc main() { work(); fmt.Println(C.twice(21)) }\n` });
mod("lib", "lib", {
  "main.go": `package main\n\n${C}${IMPORTS}${BODY}\n//export ReaxTwice\nfunc ReaxTwice(n C.int) C.int { work(); return C.twice(n) }\n\nfunc main() {}\n`,
});
mod("outer", "outer", {
  "main.go": `package main\n\nimport (\n\t"embed"\n\t"os"\n)\n\n//go:embed payload.bin\nvar files embed.FS\n\nfunc main() {\n\tb, _ := files.ReadFile("payload.bin")\n\tif len(os.Args) > 1 {\n\t\tos.WriteFile(os.Args[1], b, 0o755)\n\t}\n\tprintln(len(b))\n}\n`,
});
console.log(`${process.platform} ${process.arch}; Go toolchains: ${toolchains.join(" ") || "the one on the path"}`);
const mac = process.platform === "darwin";
const arches = mac ? ["arm64", "amd64"] : [process.arch === "arm64" ? "arm64" : "amd64"];
const out = join(work, "out");
mkdirSync(out);
let builder = tools;
const build = (dir: string, name: string, arch: string, args: string[], cgo: boolean): string | null => {
  const file = join(out, name);
  const cc = mac ? { CC: `clang -arch ${arch === "amd64" ? "x86_64" : "arm64"}` } : {};
  const r = go(["build", "-trimpath", ...args, "-o", file, "."], join(work, dir), { GOARCH: arch, CGO_ENABLED: cgo ? "1" : "0", ...cc }, builder);
  if (r.status === 0) return file;
  say(false, `${name}: not built: ${(r.stderr || String(r.error)).trim().split("\n").slice(-2).join(" / ").slice(0, 300)}`);
  return null;
};
if (go(["version"]).status !== 0) {
  console.log(`no Go toolchain runs here: nothing was compared (tool folder ${process.env.RUNNER_TOOL_CACHE ?? "not set"})`);
  process.exit(2);
}
const versions = toolchains.length > 1 ? [toolchains.at(-1), toolchains[0]] : [tools];
for (const v of versions) {
  builder = v;
  const said = go(["version"], work, {}, v);
  console.log(`built with ${(said.stdout ?? String(said.error)).trim()}`);
  for (const arch of arches) {
    for (const [dir, name, args] of [
      ["cgo", "cgo", []],
      ["cgo", "cgo-pie", ["-buildmode=pie"]],
      ["cgo", "cgo-external", ["-ldflags=-linkmode=external"]],
      ["lib", "lib.dylib", ["-buildmode=c-shared"]],
    ] as const) {
      const f = build(dir, `${arch}-${name}`, arch, [...args], true);
      const flags = args.find((x) => x.startsWith("-ldflags="));
      const rest = args.filter((x) => x !== flags);
      const s = build(dir, `${arch}-${name}-s`, arch, [...rest, `${flags ?? "-ldflags="} -s -w`.replace("= ", "=")], true);
      if (f) await compare(f, `${arch}-${name}`, s ?? undefined);
    }
    const inner = build("pure", `${arch}-pure`, arch, ["-ldflags=-s -w"], false);
    if (inner) {
      await compare(inner, `${arch}-pure (no symbols)`);
      writeFileSync(join(work, "outer", "payload.bin"), readFileSync(inner));
      const f = build("outer", `${arch}-outer`, arch, [], false);
      if (f) await compare(f, `${arch}-outer (carries example.com/pure)`);
    }
  }
  if (mac) {
    const both = join(out, "universal");
    const r = spawnSync("lipo", ["-create", "-output", both, join(out, "arm64-cgo"), join(out, "amd64-cgo")], { encoding: "utf8" });
    if (r.status === 0) await compare(both, "universal");
    else say(false, `lipo: ${r.stderr.trim()}`);
  }
}

// ------------------------------------------------------------------ programs installed on the machine
const cellars = ["/opt/homebrew/Cellar", "/usr/local/Cellar"].flatMap(list).flatMap(list);
const root = go(["env", "GOROOT"]).stdout.trim();
const folders = [
  ...["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/usr/sbin"],
  ...(process.env.GO_MAC_FOLDERS?.split(":") ?? []),
  ...cellars.flatMap((d) => [join(d, "bin"), join(d, "libexec"), join(d, "libexec/bin"), join(d, "sbin")]),
  ...[...new Set([root, ...toolchains])].flatMap((d) => [join(d, "bin"), ...list(join(d, "pkg/tool"))]),
];
const seen = new Set<string>();
let [looked, compared, others] = [0, 0, 0];
for (const f of folders.flatMap(list)) {
  let real: string;
  try {
    real = realpathSync(f);
    if (seen.has(real) || !statSync(real).isFile() || statSync(real).size > 200e6 || !existsSync(real)) continue;
    seen.add(real);
    if (!formatOf(real)) continue;
  } catch {
    continue;
  }
  looked++;
  if (goSays(real)) {
    if (compared >= MOST) {
      others++;
      continue;
    }
    compared++;
    await compare(real, real, existsSync(`${real}.stripped`) ? `${real}.stripped` : undefined);
    continue;
  }
  const r = await runOperation("inventory.go", { path: basename(real), limit: 1 }, { workspace: dirname(real), home: join(work, "rx") });
  const { go: is } = r.data as { go: boolean | null };
  if (is) say(false, `${real}: Go's own tool knows no Go program here; reax ${JSON.stringify(r.data).slice(0, 200)}`);
}
console.log(`installed programs: ${looked} looked at, ${compared} Go programs compared, ${others} more not compared`);
console.log(`different: ${bad}`);
process.exit(bad ? 1 : 0);
