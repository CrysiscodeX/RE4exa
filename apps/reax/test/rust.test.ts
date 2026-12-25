// inventory.rust against the RustSec project's rust-audit-info (bench/oracle/rust.json, from
// scripts/oracle.ts on the committed fixture), and on damaged copies: every damage gives a partial
// result with a limitation and the rest of the answer, never an exception. The copies are written
// to a temporary directory; the committed files are never changed.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { deflateSync } from "node:zlib";
import { EXTRA, extraManifest } from "../scripts/extra-fixtures.ts";
import { runOperation } from "../src/ops/registry.ts";
import { NO_DEPS, rustInventory } from "../src/ops/rust.ts";
import { RUST_CAPS, RUST_EDGE_CAP, RUST_LISTED_DEPS_CAP, RUST_PACKAGE_CAP } from "../src/readers/rust.ts";
import { asDsym, macho } from "./debug-only.ts";
import { type ElfSection, EXEC, elf } from "./elf-file.ts";
import { SLOW } from "./slow.ts";

const REAX = join(import.meta.dirname, "..");
const BIN = join(REAX, "fixtures", "bin");
// biome-ignore lint/suspicious/noExplicitAny: the key is JSON from another tool
type Any = any;
const KEY = JSON.parse(readFileSync(join(REAX, "bench", "oracle", "rust.json"), "utf8")).files as Record<string, Any>;
const FIXTURE = "rust-deps-aarch64-apple-darwin";

/** cargo-auditable leaves out a field at its default; both sides are compared with the defaults filled in. */
const norm = (p: Any) => ({
  name: p.name,
  version: p.version,
  source: p.source,
  kind: p.kind ?? "runtime",
  features: p.features ?? [],
  root: p.root ?? false,
  dependencies: p.dependencies ?? [],
});

async function all(path: string, workspace: string) {
  return runOperation("inventory.rust", { path, limit: 10_000 }, { workspace });
}

function temp<T>(f: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "reax-rust-"));
  return f(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

/** A copy of the fixture whose __DATA,.dep-v0 section header points at `blob`, appended to the
 * file; `size` overrides the recorded size (to make the section run past the end). */
function withDeps(blob: Uint8Array, size = blob.length): Buffer {
  const b = Buffer.from(readFileSync(join(EXTRA, FIXTURE)));
  const name = Buffer.concat([Buffer.from(".dep-v0"), Buffer.alloc(9), Buffer.from("__DATA\0")]);
  const at = b.indexOf(name);
  assert.ok(at > 0, "the fixture has a __DATA,.dep-v0 section header");
  const off = b.length + (16 - (b.length % 16));
  const out = Buffer.concat([b, Buffer.alloc(off - b.length), blob]);
  out.writeBigUInt64LE(BigInt(size), at + 40);
  out.writeUInt32LE(off, at + 48);
  return out;
}

const doc = (packages: unknown[]) => JSON.stringify({ packages, format: 1 });
const PKGS = [
  { name: "a", version: "1.0.0", source: "crates.io" },
  { name: "b", version: "2.0.0", source: "local", features: ["x", "y"] },
  { name: "c", version: "0.1.0", source: "local", kind: "build" },
  { name: "root", version: "0.2.0", source: "local", dependencies: [0, 1, 2], root: true },
];

async function damaged(blob: Uint8Array, size?: number) {
  return temp(async (dir) => {
    writeFileSync(join(dir, "f"), withDeps(blob, size));
    const r = await all("f", dir);
    return { r, d: r.data as Any };
  });
}

/** What every damaged copy still says: it is Rust, with its rustc commit and format. */
function rest(d: Any) {
  assert.equal(d.rust, true);
  assert.equal(d.rustc, "58cf8f9c35b355199727627d07ae34a4e2846d67");
  assert.equal(d.format, "macho");
  assert.equal(d.slices.length, 1);
  assert.ok(d.slices[0].deps, "the .dep-v0 section is reported");
}

test("[+rea.tool/inspect_rust_binary] [+leanrea/LEAN-C29] packages and edges equal rust-audit-info's, and the rustc commit is the toolchain's", async () => {
  const made = extraManifest();
  assert.ok(Object.keys(KEY).length > 0);
  for (const [file, k] of Object.entries(KEY)) {
    const r = await all(file, EXTRA);
    const d = r.data as Any;
    assert.equal(r.coverage, "complete", file);
    assert.deepStrictEqual(r.limitations, []);
    assert.equal(d.rust, true);
    assert.equal(d.status, "dependency data (cargo-auditable)");
    assert.equal(d.slices[0].deps.format, k.format, file);
    assert.deepStrictEqual(d.items.map(norm), k.packages.map(norm), file);
    // the edges, resolved to names
    const names = k.packages.map((p: Any) => `${p.name} ${p.version}`);
    for (const [i, p] of k.packages.entries())
      assert.deepStrictEqual(
        d.items[i].dependsOn,
        (p.dependencies ?? []).map((x: number) => names[x]),
        file,
      );
    assert.equal(
      d.slices[0].deps.edges,
      k.packages.map((p: Any) => p.dependencies?.length ?? 0).reduce((a: number, b: number) => a + b),
    );
    const commit = /commit-hash ([0-9a-f]{40})/.exec(made[file]!.made)?.[1];
    assert.ok(commit, "the manifest records the rustc commit");
    assert.equal(d.rustc, commit, file);
  }
  // the fixture has every kind of package the task needs
  const k = KEY[FIXTURE];
  assert.ok(k.packages.some((p: Any) => p.root));
  assert.ok(k.packages.some((p: Any) => p.source === "crates.io"));
  assert.ok(k.packages.some((p: Any) => p.source === "local" && !p.root));
  assert.ok(k.packages.some((p: Any) => p.kind === "build"));
});

test("[+leanrea/LEAN-T13] a Rust binary without .dep-v0 is still Rust, with no dependency data", async () => {
  await temp(async (dir) => {
    const b = Buffer.from(readFileSync(join(EXTRA, FIXTURE)));
    let n = 0;
    for (let at = b.indexOf(".dep-v0"); at >= 0; at = b.indexOf(".dep-v0", at + 1), n++) b[at + 5] = 0x78; // .dep-x0
    assert.ok(n > 0);
    writeFileSync(join(dir, "nodeps"), b);
    const r = await all("nodeps", dir);
    const d = r.data as Any;
    assert.equal(d.rust, true);
    assert.equal(d.status, NO_DEPS);
    assert.equal(d.rustc, "58cf8f9c35b355199727627d07ae34a4e2846d67");
    assert.equal(d.slices[0].deps, null);
    assert.deepStrictEqual(d.items, []);
    assert.equal(r.coverage, "complete");
    assert.match(r.text, /built without cargo-auditable/);
  });
});

test("[+leanrea/LEAN-T13] with its paths remapped away, libcore's panic message still marks a Rust binary", async () => {
  await temp(async (dir) => {
    const b = Buffer.from(readFileSync(join(EXTRA, FIXTURE)));
    const blank = (s: string) => {
      for (let at = b.indexOf(s); at >= 0; at = b.indexOf(s, at + 1)) b[at + 1] = 0x5f;
    };
    for (const s of [".dep-v0", "/rustc/", "/rust/deps/", "RUST_BACKTRACE"]) blank(s);
    writeFileSync(join(dir, "remapped"), b);
    const d = (await all("remapped", dir)).data as Any;
    assert.equal(d.rust, true);
    assert.equal(d.rustc, null);
    assert.deepStrictEqual(d.markers, ["libcore's Option::unwrap panic message"]);
    assert.equal(d.status, NO_DEPS);
  });
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a non-Rust binary is absent, with the scope read", async () => {
  for (const f of ["hello-x86_64-linux-gnu.2.28-s", "hello-aarch64-macos-s", "hello-x86_64-windows-gnu-s.exe"]) {
    const r = await all(f, BIN);
    const d = r.data as Any;
    assert.equal(d.rust, false, f);
    assert.match(d.status, /^absent/, f);
    assert.equal(d.rustc, null, f);
    assert.deepStrictEqual(d.markers, [], f);
    assert.ok(d.slices[0].scope.sections.length > 0, `${f} names the sections it read`);
    assert.equal(d.slices[0].scope.complete, true, f);
    assert.equal(r.coverage, "complete", f);
    // not "not Rust": a Rust program built without panic messages can hold no mark at all
    assert.match(r.text.split("\n")[0]!, /: no mark of Rust; absent: .*can leave none\)$/, f);
  }
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a file that is no native binary is refused, in the words of the other operations on native binaries, and not said to hold no mark: a static library or an archive can hold Rust code that was not searched", async () => {
  const mark = `/rustc/58cf8f9c35b355199727627d07ae34a4e2846d67/library/core/src/panicking.rs`;
  await temp(async (dir) => {
    for (const [head, format] of [
      ["!<arch>\n\0", "unknown"],
      ["PK\x03\x04", "zip"],
      ["a text\n", "text"],
      ["", "empty"],
    ] as const) {
      const b = Buffer.from(head && `${head}${mark}`, "latin1");
      writeFileSync(join(dir, "x"), b);
      const refused = async (op: string) => {
        let e: Any;
        await runOperation(op, { path: "x" }, { workspace: dir }).catch((x) => {
          e = x;
        });
        return [e?.code, e?.detail];
      };
      const why = `a native binary (ELF, PE, Mach-O or WebAssembly); this file is ${format}`;
      assert.deepEqual(await refused("inventory.rust"), ["bad_request", { field: "path", why }]);
      assert.deepEqual(await refused("inventory.rust"), await refused("inventory.procedures"));
      assert.throws(() => rustInventory(b, format), { code: "bad_request" });
    }
  });
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] the scope of a slice that lists no sections and says why is that they were not read; one that lists them, none of them read-only data, has no such data", async () => {
  const code: ElfSection = { name: ".text", flags: 6, addr: 0x1000n, data: Buffer.alloc(16, 0x90) };
  const file = elf(EXEC, [code]);
  const bare = Buffer.from(file);
  bare.writeBigUInt64LE(0n, 40); // where the section headers are
  bare.writeUInt16LE(0, 60); // and how many
  const program = readFileSync(join(EXTRA, FIXTURE));
  // a universal file of the program, and of a slice that starts past the end
  const head = Buffer.alloc(0x4000);
  const slices = [0x100000c, 0, 0x4000, program.length, 14, 0x1000007, 3, 0x4000 + program.length, 64, 0];
  [0xcafebabe, 2, ...slices].forEach((v, i) => {
    head.writeUInt32BE(v, i * 4);
  });
  await temp(async (dir) => {
    const ask = async (b: Buffer) => {
      writeFileSync(join(dir, "x"), b);
      const r = await all("x", dir);
      const { rust, slices } = r.data as Any;
      const { scope } = slices.at(-1);
      return [rust, r.coverage, r.limitations, scope.complete, r.text.split("\n").at(-1)!.split("; ").at(-1)];
    };
    assert.deepEqual(await ask(file), [
      false,
      "complete",
      [],
      true,
      "  scope: x86_64 no section that Rust writes its read-only data to (0 bytes)",
    ]);
    assert.deepEqual(await ask(bare), [
      ...[null, "partial", ["no section headers"], false],
      "  scope: x86_64 sections not read (0 bytes)",
    ]);
    assert.deepEqual(await ask(Buffer.concat([head, program])), [
      ...[true, "partial", ["x86_64: the slice runs past the end of the file"], false],
      "x86_64 sections not read (0 bytes)",
    ]);
  });
});

const NOT_SEARCHED = (names: string) =>
  `the read-only data (${names}) has no bytes in this file, so it was not searched for Rust's marks`;

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] a file that lists read-only data without its bytes, as one with only the debug information of a Rust program does, is not said to be no Rust: it was not searched, which the result says", async () => {
  // the committed Rust program as a dSYM, without the section that names it Rust
  const program = Buffer.from(readFileSync(join(EXTRA, FIXTURE)));
  program.write(".other0", program.indexOf(".dep-v0\0"), "latin1");
  assert.equal(rustInventory(program, "macho").rust, true, "the program itself");
  const MACHO = "__TEXT,__const, __TEXT,__cstring";
  const nobits = (name: string, size = 64): ElfSection => ({ name, type: 8, addr: 0x2000n, size });
  const many = Array.from({ length: 5000 }, (_, i) => nobits(`.rodata.${i}`));
  const first = Array.from({ length: 8 }, (_, i) => `.rodata.${i}`).join(", ");
  await temp(async (dir) => {
    const ask = async (b: Buffer) => {
      writeFileSync(join(dir, "x"), b);
      const r = await all("x", dir);
      const { rust, status, slices } = r.data as Any;
      const scope = slices.map((s: Any) => s.scope);
      return { rust, status, scope, coverage: r.coverage, limitations: r.limitations, text: r.text };
    };
    const nothing = { sections: [], bytes: 0, complete: false };
    for (const [b, names] of [
      [asDsym(program), MACHO],
      [elf(EXEC, [nobits(".rodata")]), ".rodata"],
      [elf(EXEC, [nobits(".rodata"), nobits(".comment"), nobits(".rodata")]), ".rodata, .comment"],
      [elf(EXEC, many), `${first}, and 4992 more`],
    ] as const) {
      const { text, ...r } = await ask(b);
      assert.deepEqual(r, {
        rust: null,
        status: "unknown: the scope could not be read whole",
        scope: [nothing],
        coverage: "partial",
        limitations: [NOT_SEARCHED(names)],
      });
      assert.match(text, /: Rust unknown;/);
      assert.match(text, /read-only data without bytes in this file \(0 bytes\)/);
    }
    // in a universal file each slice says it of its own
    const thin = asDsym(program);
    const head = Buffer.alloc(0x4000);
    [0xcafebabe, 2, 0x100000c, 0, 0x4000, program.length, 0].forEach((v, i) => {
      head.writeUInt32BE(v, i * 4);
    });
    [0x1000007, 3, 0x4000 + program.length, thin.length, 0].forEach((v, i) => {
      head.writeUInt32BE(v, 28 + i * 4);
    });
    const other = Buffer.from(thin);
    other.writeUInt32LE(0x1000007, 4);
    const plain = asDsym(program);
    const fat = await ask(Buffer.concat([head, plain, other]));
    assert.deepEqual([fat.rust, fat.coverage], [null, "partial"]);
    assert.deepEqual(fat.limitations, [`aarch64: ${NOT_SEARCHED(MACHO)}`, `x86_64: ${NOT_SEARCHED(MACHO)}`]);
    // a file that is cut says so, in its own words
    const cut = await ask(program.subarray(0, 0x30000));
    assert.deepEqual([cut.rust, cut.coverage], [null, "partial"]);
    assert.match(cut.limitations.join("\n"), /read-only data runs past the end of the file/);
    assert.doesNotMatch(cut.limitations.join("\n"), /has no bytes in this file/);
  });
});

test("[+rea.tool/inspect_rust_binary] [+leanrea/LEAN-C29] a file with a mark is Rust, also when another section searched has no bytes; without a mark such a section leaves it unknown; a mark by a section's name counts without bytes, and a file that lists no such section has none", () => {
  const nobits = (name: string): ElfSection => ({ name, type: 8, addr: 0x2000n, size: 64 });
  const comment = (text: string): ElfSection => ({ name: ".comment", flags: 0x30, data: Buffer.from(`${text}\0`) });
  const of = (b: Buffer, format: string) => {
    const { rust, rustcVersion, limitations, slices } = rustInventory(b, format);
    return [rust, rustcVersion, limitations, slices[0]!.scope.complete];
  };
  // objcopy --only-keep-debug keeps the bytes of .comment, which names GCC in a Rust program too, for its C runtime
  const gcc = [null, null, [NOT_SEARCHED(".rodata")], false];
  assert.deepEqual(of(elf(EXEC, [nobits(".rodata"), comment("GCC: 14.2.0")]), "elf"), gcc);
  assert.deepEqual(of(elf(EXEC, [comment("GCC: 14.2.0"), nobits(".rodata")]), "elf"), gcc);
  const rodata: ElfSection = { name: ".rodata", addr: 0x2000n, data: Buffer.alloc(64) };
  assert.deepEqual(of(elf(EXEC, [rodata, comment("GCC: 14.2.0")]), "elf"), [false, null, [], true]);
  const version = "rustc version 1.80.0 (051478957 2024-07-21)";
  assert.deepEqual(of(elf(EXEC, [nobits(".rodata"), comment(version)]), "elf"), [true, version, [], true]);
  const named = of(elf(EXEC, [nobits(".rodata"), nobits(".rustc")]), "elf");
  assert.deepEqual(named, [true, null, [NOT_SEARCHED(".rodata, .rustc")], false], "nothing was read");
  assert.equal(of(asDsym(Buffer.from(readFileSync(join(EXTRA, FIXTURE)))), "macho")[0], true, ".dep-v0 of a dSYM");
  // a Go program for macOS has its read-only data under another name; an empty section is none
  const go = macho([["__TEXT", 0x1000, 0x1000, 0, 0, [["__rodata", 0x1000, 0x100, 0]]]]);
  assert.deepEqual(of(go, "macho"), [false, null, [], true]);
  assert.deepEqual(of(elf(EXEC, [{ ...nobits(".rodata"), size: 0 }]), "elf"), [false, null, [], true]);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] the debug file of a program whose .comment names only GCC is partial, and says which section was read, and which was not; a scan that was cut as well says that too", async () => {
  const comment: ElfSection = { name: ".comment", flags: 0x30, data: Buffer.from("GCC: (Debian 12.2.0-14) 12.2.0\0") };
  const debug = elf(EXEC, [{ name: ".rodata", type: 8, addr: 0x2000n, size: 64 }, comment]);
  await temp(async (dir) => {
    writeFileSync(join(dir, "x"), debug);
    const r = await all("x", dir);
    const { rust, status, slices } = r.data as Any;
    assert.deepEqual([rust, status], [null, "unknown: the scope could not be read whole"]);
    assert.deepEqual(slices[0].scope, { sections: [".comment"], bytes: 31, complete: false });
    assert.deepEqual([r.coverage, r.limitations], ["partial", [NOT_SEARCHED(".rodata")]]);
    assert.match(r.text, /: Rust unknown;/);
    assert.match(r.text, /scope: x86_64 \.comment \(31 bytes, not all of the read-only data\)/);
  });
  const cut = rustInventory(debug, "elf", { ...RUST_CAPS, markers: 16 });
  assert.deepEqual([cut.rust, cut.limitations.length, cut.limitations[0]], [null, 2, NOT_SEARCHED(".rodata")]);
  assert.match(cut.limitations[1]!, /16-byte cap/);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] a .dep-v0 section without bytes in the file is said to have none, or to start past the end of the file, and nothing is said of a document that was not read", () => {
  const program = Buffer.from(readFileSync(join(EXTRA, FIXTURE)));
  const { slices, limitations } = rustInventory(asDsym(program), "macho");
  assert.deepEqual(limitations, ["the .dep-v0 section has no bytes in the file"]);
  assert.deepEqual([slices[0]!.deps!.format, slices[0]!.deps!.packages], [null, 0]);
  const past = rustInventory(elf(EXEC, [{ name: ".dep-v0", addr: 0x2000n, offset: 0x100000, size: 64 }]), "elf");
  assert.equal(past.limitations.length, 1, past.limitations.join("\n"));
  assert.match(past.limitations[0]!, /^the \.dep-v0 section starts at 1048576, past the end of the file/);
  // an empty section is no section without bytes: what it holds is no zlib stream
  const empty = rustInventory(elf(EXEC, [{ name: ".dep-v0", addr: 0x2000n, data: Buffer.alloc(0) }]), "elf");
  assert.match(empty.limitations.join("\n"), /zlib stream/);
});

test("[-leanrea/LEAN-T13] a marker scan cut by its cap is unknown, not absent", () => {
  const b = readFileSync(join(BIN, "hello-x86_64-linux-gnu.2.28-s"));
  const r = rustInventory(b, "elf", { ...RUST_CAPS, markers: 16 });
  assert.equal(r.rust, null);
  assert.match(r.status, /^unknown/);
  assert.match(r.limitations.join(" "), /16-byte cap/);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a .dep-v0 that is not zlib is partial", async () => {
  const { r, d } = await damaged(Buffer.from("not a zlib stream at all"));
  rest(d);
  assert.equal(r.coverage, "partial");
  assert.match(r.limitations.join(" "), /not a valid zlib stream/);
  assert.deepStrictEqual(d.items, []);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a zlib bomb stops at the inflate cap", async () => {
  // 64 MiB of JSON whitespace, far past the 8 MiB cap, in about 64 KB of zlib
  const bomb = deflateSync(Buffer.concat([Buffer.from('{"packages":['), Buffer.alloc(64 << 20, 0x20)]), {
    level: 9,
  });
  const t0 = performance.now();
  const { r, d } = await damaged(bomb);
  assert.ok(performance.now() - t0 < 10_000 * SLOW, "the bomb is refused quickly");
  rest(d);
  assert.equal(r.coverage, "partial");
  assert.match(r.limitations.join(" "), /inflates past the 8388608-byte cap/);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] truncated JSON keeps the packages before the cut", async () => {
  const text = doc(PKGS);
  const cut = text.indexOf('{"name":"c"') + 10;
  const { r, d } = await damaged(deflateSync(text.slice(0, cut)));
  rest(d);
  assert.equal(r.coverage, "partial");
  assert.match(r.limitations.join(" "), /not valid JSON.*2 packages read before the damage/);
  assert.deepStrictEqual(
    d.items.map((x: Any) => [x.name, x.features]),
    [
      ["a", []],
      ["b", ["x", "y"]],
    ],
  );
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a section that runs past the end of the file is partial", async () => {
  const z = deflateSync(doc(PKGS));
  const { r, d } = await damaged(z.subarray(0, z.length - 6), z.length + 100);
  rest(d);
  assert.equal(r.coverage, "partial");
  const l = r.limitations.join(" ");
  assert.match(l, /runs past the end of the file/);
  assert.match(l, /cut short/);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a package list past the cap keeps the first 65536", async () => {
  const many = Array.from({ length: RUST_PACKAGE_CAP + 5 }, (_, i) => ({
    name: `p${i}`,
    version: "1",
    source: "local",
  }));
  const { r, d } = await damaged(deflateSync(doc(many)));
  rest(d);
  assert.equal(r.coverage, "partial");
  assert.equal(d.slices[0].deps.packages, RUST_PACKAGE_CAP);
  assert.equal(d.page.total, RUST_PACKAGE_CAP);
  assert.match(r.limitations.join(" "), /lists 65541 packages; only the first 65536 are read/);
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] edges past the cap are cut", async () => {
  const deps = new Array(RUST_EDGE_CAP + 3).fill(0);
  const { r, d } = await damaged(deflateSync(doc([{ name: "a", version: "1", source: "local", dependencies: deps }])));
  rest(d);
  assert.equal(r.coverage, "partial");
  assert.equal(d.slices[0].deps.edges, RUST_EDGE_CAP);
  assert.match(r.limitations.join(" "), /1048576-edge cap/);
  assert.equal(d.items[0].dependencies.length, RUST_LISTED_DEPS_CAP, "one package's list fits a page");
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] [-leanrea/LEAN-T13] a dependency index out of range is left out", async () => {
  const bad = [...PKGS.slice(0, 3), { ...PKGS[3], dependencies: [0, 99, -1, 2] }];
  const { r, d } = await damaged(deflateSync(doc(bad)));
  rest(d);
  assert.equal(r.coverage, "partial");
  assert.match(r.limitations.join(" "), /2 dependency indices are out of range/);
  assert.deepStrictEqual(d.items[3].dependencies, [0, 2]);
  assert.deepStrictEqual(d.items[3].dependsOn, ["a 1.0.0", "c 0.1.0"]);
});

test("[+leanrea/LEAN-C29] a wasm custom section .dep-v0 is read by the same path", () => {
  const z = deflateSync(doc(PKGS));
  const name = Buffer.from(".dep-v0");
  const body = Buffer.concat([Buffer.from([name.length]), name, z]);
  const lebs = (n: number) => {
    const o: number[] = [];
    do {
      let x = n & 0x7f;
      n >>>= 7;
      if (n) x |= 0x80;
      o.push(x);
    } while (n);
    return Buffer.from(o);
  };
  const wasm = Buffer.concat([Buffer.from("\0asm\x01\0\0\0", "latin1"), Buffer.from([0]), lebs(body.length), body]);
  const r = rustInventory(wasm, "wasm");
  assert.equal(r.rust, true);
  assert.deepStrictEqual(r.limitations, []);
  assert.deepStrictEqual(r.packages.map(norm), PKGS.map(norm));
});

const lebOf = (n: number): number[] => (n < 0x80 ? [n] : [(n & 0x7f) | 0x80, ...lebOf(Math.floor(n / 128))]);
const named = (x: string) => [x.length, ...Buffer.from(x, "latin1")];
const part = (id: number, ...body: number[]) => [id, ...lebOf(body.length), ...body];
/** A file with the magic of WebAssembly, these four bytes as its version, and these sections. */
const versioned = (version: number[], ...sections: number[][]) =>
  Buffer.from([0, 0x61, 0x73, 0x6d, ...version, ...sections.flat()]);
const wasmModule = (...sections: number[][]) => versioned([1, 0, 0, 0], ...sections);
const TYPE = part(1, 1, 0x60, 0, 0);
/** What rustc writes about itself into every module. */
const PRODUCERS = part(0, ...named("producers"), 1, ...named("processed-by"), 1, ...named("rustc"), ...named("1.90.0"));
const COMPONENT = "this is a WebAssembly component, not a core module: its sections were not read";
const SHORT = "the file ends inside its 8-byte header";

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] a WebAssembly component, a file of another version and one that ends in its header are not said to be no Rust: their sections were not read, which the result says; a header alone is an empty module", async () => {
  const inside = [...wasmModule(TYPE, PRODUCERS)];
  await temp(async (dir) => {
    const ask = async (b: Buffer) => {
      writeFileSync(join(dir, "x"), b);
      const r = await all("x", dir);
      const d = r.data as Any;
      return { r, d, scope: r.text!.split("\n").at(-1) };
    };
    for (const [b, why] of [
      // as cargo build --target wasm32-wasip2 lays it out: section 1 of a component is a whole core module
      [versioned([0x0d, 0, 1, 0], part(1, ...inside)), COMPONENT],
      [versioned([0x0e, 0, 1, 0], part(1, ...inside)), COMPONENT],
      [versioned([2, 0, 0, 0], TYPE), "WebAssembly version 2, not 1: its sections were not read"],
      [versioned([0x0d, 0, 0, 0], TYPE), "WebAssembly version 13, not 1: its sections were not read"],
      [versioned([1, 0, 2, 0], TYPE), "WebAssembly version 131073, not 1: its sections were not read"],
      [versioned([0xff, 0xff, 0xff, 0xff]), "WebAssembly version 4294967295, not 1: its sections were not read"],
      ...[[], [1], [1, 0], [1, 0, 0], [0x0d, 0, 1]].map((v) => [versioned(v), SHORT] as const),
    ] as const) {
      const { r, d, scope } = await ask(b);
      assert.deepEqual([d.rust, r.coverage, r.limitations], [null, "partial", [why]], b.toString("hex"));
      assert.equal(d.status, "unknown: the scope could not be read whole");
      assert.deepEqual(d.slices[0].scope, { sections: [], bytes: 0, complete: false });
      assert.equal(scope, "  scope: wasm32 sections not read (0 bytes)");
    }
    const empty = await ask(wasmModule());
    assert.deepEqual([empty.d.rust, empty.r.coverage, empty.r.limitations], [false, "complete", []]);
    assert.equal(empty.scope, "  scope: wasm32 no section that Rust writes its read-only data to (0 bytes)");
    // the module of the component, on its own
    assert.equal((await ask(Buffer.from(inside))).d.rust, true);
  });
});

test("[-rea.tool/inspect_rust_binary] [-leanrea/LEAN-C29] a module that lists functions without their code, or data segments without their data, was cut or damaged: it is not said to be no Rust, and with a mark it is Rust, but partial", () => {
  const functions = (n: number, listed = n) => part(3, ...lebOf(listed), ...new Array(n).fill(0));
  const code = (n: number) => part(10, n, ...new Array(n).fill([2, 0, 0x0b]).flat());
  const data = (n: number) => part(11, n, ...new Array(n).fill([1, 0]).flat());
  const announced = (n: number) => part(12, ...lebOf(n));
  const cut = (lists: string, section: string) => [
    `${lists}, but there is no ${section} section: the file is cut or damaged`,
  ];
  const three = "the function section lists 3 functions";
  const two = "the data count section announces 2 data segments";
  const unreadable = (what: string) => [`section 1 (${what}) has no readable number of entries`];
  for (const [what, sections, notes] of [
    ["no code", [functions(3)], cut(three, "code")],
    ["no data", [functions(1), announced(2), code(1)], cut(two, "data")],
    ["neither", [functions(3), announced(2)], [...cut(three, "code"), ...cut(two, "data")]],
    ["less code", [functions(3), code(2)], [`${three}, the code section 2`]],
    ["more code", [functions(3), code(4)], [`${three}, the code section 4`]],
    ["less data", [announced(2), data(1)], [`${two}, the data section 1`]],
    ["no functions, but code", [functions(0), code(1)], ["the function section lists 0 functions, the code section 1"]],
    ["2^32-1 functions", [functions(1, 0xffffffff)], cut("the function section lists 4294967295 functions", "code")],
    ["two function sections", [functions(1), functions(2)], cut(three, "code")],
    // what cannot be counted is said once, and is not compared
    ["a count of 6 bytes", [part(3, 0x81, 0x80, 0x80, 0x80, 0x80, 0)], unreadable("FUNCTION")],
    ["a count past its section", [part(3, 0x81), code(1)], unreadable("FUNCTION")],
    ["an empty section", [part(3), code(1)], unreadable("FUNCTION")],
    ["a code section without a count", [part(10), functions(3)], unreadable("CODE")],
    // and a section that ends past the file explains by itself what is missing
    ["code past the end", [functions(3), code(3).slice(0, -1)], ["section 2 runs past the end of the file"]],
    ["a size past the end", [functions(3), [10, 0x80]], ["a section size runs past the end of the file"]],
    ["exports past the end", [functions(3), [7, 9, 0]], ["section 2 runs past the end of the file"]],
    ["both whole", [functions(3), announced(2), code(3), data(2)], []],
    ["no functions", [functions(0)], []],
    ["no data segments", [announced(0)], []],
    ["data that nothing announces", [data(2)], []],
    ["only an import", [part(2, 1, ...named("env"), ...named("f"), 0, 0)], []],
  ] as [string, number[][], string[]][]) {
    const plain = rustInventory(wasmModule(TYPE, ...sections), "wasm");
    assert.deepEqual([plain.rust, plain.limitations], [notes.length ? null : false, notes], what);
    const shifted = notes.map((x) => x.replace(/^section (\d)/, (_, n) => `section ${Number(n) + 1}`));
    const rust = rustInventory(wasmModule(TYPE, PRODUCERS, ...sections), "wasm");
    assert.deepEqual([rust.rust, rust.limitations], [true, shifted], `${what}, with a mark`);
  }
});
