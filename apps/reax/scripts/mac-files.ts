// The files scripts/mac-survey.ts asks about: Mach-O files a Mac already has, an even sample of each
// group of folders, and files built on the spot by Apple's compiler. Nothing is written outside the
// temporary folder it is given.
import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { run, type Tools } from "../test/mac-tools.ts";

export interface Place {
  /** A folder; a part of the path can be a pattern with "*". */
  dir: string;
  /** Folders below it that are read too: 0 for none. */
  depth?: number;
  /** Follow symbolic links to files (Homebrew's folders hold only links). */
  links?: boolean;
  only?: RegExp;
}
export interface Group {
  name: string;
  places: Place[];
}
export interface Picked {
  group: string;
  /** Different Mach-O files found; equal ones (size and first 64 KiB) count once. */
  found: number;
  files: string[];
  /** Why files or folders were passed over, with how many. */
  passed: Record<string, number>;
}

export const MAX_FILE = 200 * 1024 * 1024;
/** Most folder entries looked at for one group. */
const ENTRY_CAP = 100_000;
const HEAD = 64 * 1024;

export function macGroups(tools: Pick<Tools, "developer">, nodeModules: string): Group[] {
  const dev = tools.developer;
  return [
    { name: "bin", places: [{ dir: "/bin" }, { dir: "/sbin" }] },
    { name: "usr-bin", places: [{ dir: "/usr/bin" }] },
    { name: "usr-sbin", places: [{ dir: "/usr/sbin" }] },
    { name: "usr-libexec", places: [{ dir: "/usr/libexec", depth: 1 }] },
    { name: "usr-lib", places: [{ dir: "/usr/lib", depth: 1, only: /^dyld$|\.dylib$/ }] },
    { name: "apps", places: [{ dir: "/System/Applications/*.app/Contents/MacOS" }] },
    {
      name: "core-services",
      places: [{ dir: "/System/Library/CoreServices" }, { dir: "/System/Library/CoreServices/*.app/Contents/MacOS" }],
    },
    {
      name: "developer",
      places: dev ? ["usr/bin", "usr/lib", "Toolchains/*/usr/bin"].map((d) => ({ dir: join(dev, d) })) : [],
    },
    {
      name: "homebrew",
      places: [
        { dir: "/opt/homebrew/bin", links: true },
        { dir: "/opt/homebrew/lib", links: true },
      ],
    },
    {
      name: "node",
      places: [
        { dir: dirname(process.execPath), only: /^node$/ },
        { dir: nodeModules, depth: 12, only: /\.node$/ },
      ],
    },
  ];
}

function head(path: string, at: number, length: number): Buffer {
  const fd = openSync(path, "r");
  try {
    const b = Buffer.alloc(length);
    return b.subarray(0, readSync(fd, b, 0, length, at));
  } finally {
    closeSync(fd);
  }
}

const THIN = new Set([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe]);

/** By its magic number. A universal file counts when its first slice is Mach-O: it can hold static
 * libraries instead, and a Java class file starts with the same four bytes. */
export function isMachO(path: string): boolean {
  const b = head(path, 0, 28);
  if (b.length < 28) return false;
  const magic = b.readUInt32BE(0);
  if (THIN.has(magic)) return true;
  if ((magic !== 0xcafebabe && magic !== 0xcafebabf) || b.readUInt32BE(4) === 0 || b.readUInt32BE(4) > 30) return false;
  const first = head(path, magic === 0xcafebabe ? b.readUInt32BE(16) : Number(b.readBigUInt64BE(16)), 4);
  return first.length === 4 && THIN.has(first.readUInt32BE(0));
}

/** The folders a pattern names, in order. */
function folders(pattern: string): string[] {
  let found = ["/"];
  for (const part of pattern.split("/").filter(Boolean)) {
    if (!part.includes("*")) {
      found = found.map((d) => join(d, part));
      continue;
    }
    const re = new RegExp(`^${part.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replaceAll("*", ".*")}$`);
    found = found.flatMap((d) => {
      try {
        return readdirSync(d)
          .filter((x) => re.test(x))
          .sort()
          .map((x) => join(d, x));
      } catch {
        return [];
      }
    });
  }
  return found;
}

/** n of these, spread evenly over the list. */
export const evenly = <T>(all: readonly T[], n: number): T[] =>
  all.length <= n ? [...all] : Array.from({ length: n }, (_, i) => all[Math.floor((i * all.length) / n)]!);

/** An even sample of the different Mach-O files in a group's folders. */
export function pick(group: Group, most: number, maxFile = MAX_FILE): Picked {
  const passed: Record<string, number> = {};
  const pass = (why: string) => {
    passed[why] = (passed[why] ?? 0) + 1;
  };
  const files: string[] = [];
  let left = ENTRY_CAP;
  const walk = (dir: string, place: Place, depth: number) => {
    let entries: ReturnType<typeof list>;
    try {
      entries = list(dir);
    } catch {
      return pass("folder that cannot be read");
    }
    for (const e of entries) {
      if (left-- <= 0) return pass(`folder with entries past the first ${ENTRY_CAP}`);
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (depth > 0) walk(p, place, depth - 1);
      } else if (e.isFile() || (e.isSymbolicLink() && place.links)) {
        if (place.only && !place.only.test(e.name)) continue;
        files.push(p);
      }
    }
  };
  const list = (dir: string) =>
    readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  for (const place of group.places) for (const dir of folders(place.dir)) walk(dir, place, place.depth ?? 0);
  const seen = new Set<string>();
  const different: string[] = [];
  for (const p of files.sort()) {
    try {
      const real = realpathSync(p);
      const { size } = statSync(real);
      if (!statSync(real).isFile() || !isMachO(real)) continue;
      if (size > maxFile) {
        pass(`file over ${maxFile / 1024 / 1024} MB`);
        continue;
      }
      const key = `${size} ${createHash("sha256")
        .update(head(real, 0, HEAD))
        .digest("hex")}`;
      if (seen.has(key)) {
        pass("copy of a file listed already");
        continue;
      }
      seen.add(key);
      different.push(real);
    } catch {
      pass("file that cannot be read");
    }
  }
  return { group: group.name, found: different.length, files: evenly(different, most), passed };
}

// ------------------------------------------------------------------------------ built on the spot

const SOURCES: Record<string, string> = {
  "main.c": `#include <stdio.h>
#include <stdlib.h>
int counter = 7;
static int hidden[4] = {1, 2, 3, 4};
int zeroed[4096];
__thread int per_thread = 3;
const char *const words[] = {"one", "two", "three"};
__attribute__((constructor)) static void start(void) { counter++; }
__attribute__((noinline)) static int inner(int x) { return x * hidden[x & 3] + per_thread; }
__attribute__((visibility("hidden"), noinline)) int quiet(int x) { return inner(x) + zeroed[x & 7]; }
__attribute__((weak, noinline)) int maybe(int x) { return x + 1; }
int unused(int x) { return x - 1; }
int main(int argc, char **argv) {
  printf("%s %d %s\\n", argv[0], quiet(argc) + maybe(argc), words[argc % 3]);
  return getenv("REAX") ? counter : 0;
}
`,
  "common.c": "int shared_block[8];\nint first_use(void) { return shared_block[1]; }\n",
  "shapes.cc": `#include <stdexcept>
#include <string>
#include <vector>
struct Shape { virtual ~Shape() = default; virtual double area() const = 0; };
template <class T> struct Box : Shape {
  T side;
  explicit Box(T s) : side(s) { if (s < 0) throw std::runtime_error("negative " + std::to_string(s)); }
  double area() const override { return static_cast<double>(side) * side; }
};
inline int calls() { static int n; return ++n; }
int main(int argc, char **) {
  std::vector<Shape *> all;
  all.push_back(new Box<int>(argc));
  all.push_back(new Box<double>(argc * 1.5));
  double sum = 0;
  for (Shape *s : all) { sum += s->area(); calls(); delete s; }
  return sum > 1000 ? calls() : 0;
}
`,
  "note.m": `#import <Foundation/Foundation.h>
@interface ReaxNote : NSObject
@property(copy) NSString *text;
- (NSUInteger)lengthWith:(NSString *)more and:(int)n;
+ (instancetype)noteWith:(NSString *)text;
@end
@implementation ReaxNote
- (NSUInteger)lengthWith:(NSString *)more and:(int)n { return self.text.length + more.length + n; }
+ (instancetype)noteWith:(NSString *)text { ReaxNote *x = [self new]; x.text = text; return x; }
@end
int main(void) { @autoreleasepool { return [[ReaxNote noteWith:@"a"] lengthWith:@"b" and:1] == 3 ? 0 : 1; } }
`,
  "base.c": "int base_value(void) { return 41; }\nint base_data = 5;\n",
  "extra.c": "int extra_value(void) { return 1; }\n",
  "lib.c": `extern int base_value(void);
extern int extra_value(void) __attribute__((weak_import));
int lib_value(void) { return base_value() + (extra_value ? extra_value() : 0); }
`,
  "plugin.c": "extern int host_call(int);\nint plugin_run(int x) { return host_call(x) + 1; }\n",
  "entitlements.plist": `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict><key>com.apple.security.get-task-allow</key><true/><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>
`,
};

const CC = ["clang", "-O1", "-mmacosx-version-min=12.0"];
const SIGN = ["/usr/bin/codesign", "-s", "-", "-f"];

/** Each step's output file and command, in the order they are run. */
export const BUILD: readonly (readonly [string, readonly string[]])[] = [
  ...["arm64", "arm64e", "x86_64"].flatMap((a): [string, string[]][] => [
    [`main-${a}.o`, [...CC, "-arch", a, "-c", "main.c", "-o", `main-${a}.o`]],
    [`main-${a}`, [...CC, "-arch", a, "main.c", "-o", `main-${a}`]],
  ]),
  ["common.o", [...CC, "-arch", "arm64", "-fcommon", "-g", "-c", "common.c", "-o", "common.o"]],
  ["shapes.o", [...CC, "-x", "c++", "-std=c++17", "-arch", "arm64", "-c", "shapes.cc", "-o", "shapes.o"]],
  ["both", ["lipo", "-create", "main-arm64", "main-x86_64", "-output", "both"]],
  // both kinds of arm64 code in one file
  ["three", ["lipo", "-create", "main-x86_64", "main-arm64", "main-arm64e", "-output", "three"]],
  ["both.o", ["lipo", "-create", "main-arm64.o", "main-x86_64.o", "-output", "both.o"]],
  ["shapes", [...CC, "-x", "c++", "-std=c++17", "-arch", "arm64", "shapes.cc", "-lc++", "-o", "shapes"]],
  ["note", [...CC, "-fobjc-arc", "-arch", "arm64", "note.m", "-framework", "Foundation", "-o", "note"]],
  [
    "libbase.dylib",
    [...CC, "-arch", "arm64", "-dynamiclib", "base.c", "-install_name", "@rpath/libbase.dylib"].concat([
      ...["-current_version", "3.2.1", "-compatibility_version", "2.0", "-o", "libbase.dylib"],
    ]),
  ],
  [
    "libextra.dylib",
    [...CC, "-arch", "arm64", "-dynamiclib", "extra.c", "-install_name", "@rpath/libextra.dylib"].concat([
      ...["-o", "libextra.dylib"],
    ]),
  ],
  [
    "liball.dylib",
    [...CC, "-arch", "arm64", "-dynamiclib", "lib.c", "-install_name", "@rpath/liball.dylib"].concat([
      ...["-Wl,-reexport_library,libbase.dylib", "-Wl,-weak_library,libextra.dylib", "-Wl,-rpath,@loader_path"],
      ...["-Wl,-rpath,/usr/local/lib", "-o", "liball.dylib"],
    ]),
  ],
  [
    "plugin.bundle",
    [...CC, "-arch", "arm64", "-bundle", "-undefined", "dynamic_lookup", "plugin.c", "-o", "plugin.bundle"],
  ],
  ["debug.o", [...CC, "-g", "-arch", "arm64", "-c", "main.c", "-o", "debug.o"]],
  ["debug", [...CC, "-g", "-arch", "arm64", "debug.o", "-o", "debug"]],
  ["debug.dSYM/Contents/Resources/DWARF/debug", ["dsymutil", "debug", "-o", "debug.dSYM"]],
  ["stripped", ["strip", "main-arm64", "-o", "stripped"]],
  ["stripped.dylib", ["strip", "-x", "liball.dylib", "-o", "stripped.dylib"]],
  ["dead", [...CC, "-arch", "arm64", "-Wl,-dead_strip", "main.c", "-o", "dead"]],
  ["signed", ["/bin/cp", "main-arm64", "signed"]],
  ["signed", [...SIGN, "-o", "runtime", "--entitlements", "entitlements.plist", "-i", "org.reax.signed", "signed"]],
  ["both-signed", ["/bin/cp", "both", "both-signed"]],
  ["both-signed", [...SIGN, "--entitlements", "entitlements.plist", "-i", "org.reax.both", "both-signed"]],
  ["unsigned", ["/bin/cp", "main-arm64", "unsigned"]],
  ["unsigned", ["/usr/bin/codesign", "--remove-signature", "unsigned"]],
];

/** Builds BUILD's files in `<temp>/built`. A step that fails is reported and the others go on. */
export async function build(tools: Tools, temp: string): Promise<{ files: string[]; failed: string[] }> {
  if (!tools.developer) return { files: [], failed: ["no developer tools: nothing was built"] };
  const dir = join(temp, "built");
  mkdirSync(dir, { recursive: true });
  for (const [name, text] of Object.entries(SOURCES)) writeFileSync(join(dir, name), text);
  const files = new Set<string>();
  const failed: string[] = [];
  for (const [out, argv] of BUILD) {
    const [program = "", ...args] = argv;
    const r = await run(
      tools,
      [program.startsWith("/") ? program : "/usr/bin/xcrun", ...(program.startsWith("/") ? args : argv)],
      dir,
    );
    const made = join(dir, out);
    if (r.code === 0 && !r.broken && statSync(made, { throwIfNoEntry: false })?.isFile()) files.add(made);
    else {
      files.delete(made);
      const why = r.broken ?? `exit ${r.code}: ${r.stderr.trim().split("\n").slice(0, 3).join(" / ")}`;
      failed.push(`${basename(out)}: ${argv.join(" ").slice(0, 200)}: ${why}`);
    }
  }
  return { files: [...files], failed };
}
