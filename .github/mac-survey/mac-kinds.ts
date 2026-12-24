// Temporary, with the survey: what reax calls ordinary files of a Mac (identify.file) beside what macOS's own
// `file` says of them. It prints each pair of answers once with a count and an example, and judges nothing.
import { spawnSync } from "node:child_process";
import { closeSync, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { IDENTIFY_HEAD, identifyBytes } from "../../packages/core/src/probes/builtin/identify.ts";

const ROOTS = [
  "/System/Library/CoreServices", "/System/Library/Frameworks", "/System/Library/PrivateFrameworks", "/System/Library/Fonts",
  "/System/Library/LaunchDaemons", "/System/Library/Sounds", "/System/Library/Extensions", "/System/Applications", "/Applications", "/Library",
  "/usr/share", "/usr/lib", "/usr/libexec", "/usr/bin", "/usr/local", "/opt/homebrew", "/private/etc", "/Users/Shared",
];
const PER_KIND = 6; // files of one extension under one root
const PER_ROOT = 60_000; // directory entries looked at under one root
const files: string[] = [];
for (const root of ROOTS) {
  const taken = new Map<string, number>();
  const queue = [root];
  for (let seen = 0, i = 0; i < queue.length && seen < PER_ROOT; i++) {
    let names: string[];
    try {
      names = readdirSync(queue[i]!).sort();
    } catch {
      continue;
    }
    for (const n of names) {
      if (++seen > PER_ROOT) break;
      const p = join(queue[i]!, n);
      let st: ReturnType<typeof lstatSync>;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) queue.push(p);
      if (!st.isFile() || st.size === 0) continue;
      const kind = extname(basename(p)).toLowerCase() || "(none)";
      const k = taken.get(kind) ?? 0;
      if (k >= PER_KIND) continue;
      taken.set(kind, k + 1);
      files.push(p);
    }
  }
}
const pairs = new Map<string, { n: number; example: string }>();
let failed = 0;
for (let i = 0; i < files.length; i += 100) {
  const some = files.slice(i, i + 100);
  const r = spawnSync("/usr/bin/file", ["--brief", "--", ...some], { encoding: "utf8", maxBuffer: 64 << 20, timeout: 60_000 });
  // a program of several architectures takes several lines, the later ones start with the file's name
  const lines = (r.stdout ?? "").split("\n").filter((l) => l && !/ \(for architecture /.test(l));
  if (lines.length !== some.length) {
    failed++;
    continue;
  }
  some.forEach((f, j) => {
    let mine: string;
    try {
      const fd = openSync(f, "r");
      const size = fstatSync(fd).size;
      const b = Buffer.alloc(Math.min(size, IDENTIFY_HEAD));
      readSync(fd, b, 0, b.length, 0);
      closeSync(fd);
      mine = identifyBytes(b, f, size).format;
    } catch (e) {
      mine = `not read: ${(e as { code?: string }).code ?? String(e).slice(0, 60)}`;
    }
    const theirs = lines[j]!.replace(/\d+/g, "N").slice(0, 60);
    const key = `${mine.padEnd(16)} | ${theirs}`;
    const had = pairs.get(key);
    if (had) had.n++;
    else pairs.set(key, { n: 1, example: f });
  });
}
console.log(`${files.length} files, ${pairs.size} pairs of answers, ${failed} groups of 100 that file(1) answered with another number of lines`);
for (const [k, v] of [...pairs].sort((a, b) => (a[0] < b[0] ? -1 : 1))) console.log(`${String(v.n).padStart(5)} ${k} | ${v.example}`);
