// The fields inventory.macho gives of a load command, from files built here: each command is written as
// its struct in Apple's mach-o/loader.h lays it out, and the values looked for are the ones put in.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOperation } from "../src/ops/registry.ts";
import { SLOW } from "./slow.ts";

/** A part of a command: a 32-bit number, a 64-bit one, or text. */
type Part = number | bigint | string;

/** A load command: its number, its fields, and zeros up to a multiple of 8 bytes. */
function command(cmd: number, parts: readonly Part[], be = false): Buffer {
  const number = (p: number | bigint) => {
    const b = Buffer.alloc(typeof p === "bigint" ? 8 : 4);
    if (typeof p === "bigint") b.writeBigUInt64LE(p);
    else b.writeUInt32LE(p);
    return be ? b.reverse() : b;
  };
  const rest = Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : number(p))));
  const size = Math.ceil((8 + rest.length) / 8) * 8;
  return Buffer.concat([number(cmd), number(size), rest], size);
}
/** An object file of these commands: arm64, or PowerPC, whose numbers are big-endian. */
function machO(commands: readonly Buffer[], be = false): Buffer {
  const size = commands.reduce((n, c) => n + c.length, 0);
  const head = Buffer.alloc(be ? 28 : 32);
  const fields = [be ? 0xfeedface : 0xfeedfacf, be ? 18 : 0x100000c, 0, 1, commands.length, size, 0];
  for (const [i, v] of fields.entries()) {
    if (be) head.writeUInt32BE(v, i * 4);
    else head.writeUInt32LE(v, i * 4);
  }
  return Buffer.concat([head, ...commands]);
}

interface Answer {
  coverage: string;
  limitations: string[];
  text: string;
  commands: { cmd: string; cmdsize: number; fields: Record<string, string | number> }[];
}
async function macho(bytes: Buffer): Promise<Answer> {
  const dir = mkdtempSync(join(tmpdir(), "reax-commands-"));
  try {
    writeFileSync(join(dir, "file"), bytes);
    const r = await runOperation("inventory.macho", { path: "file" }, { workspace: dir });
    // biome-ignore lint/suspicious/noExplicitAny: operation data is JSON
    const { loadCommands } = (r.data as any).slices[0];
    return { coverage: r.coverage, limitations: r.limitations, text: r.text ?? "", commands: loadCommands };
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

const DYSYMTAB =
  "ilocalsym nlocalsym iextdefsym nextdefsym iundefsym nundefsym tocoff ntoc modtaboff nmodtab extrefsymoff nextrefsyms indirectsymoff nindirectsyms extreloff nextrel locreloff nlocrel".split(
    " ",
  );
const RESERVED = [1, 2, 3, 4, 5, 6];
/** Command, name, what its struct holds after cmd and cmdsize, and the fields reax gives. */
const COMMANDS: readonly (readonly [number, string, readonly Part[], Record<string, string | number>])[] = [
  [
    0xb,
    "LC_DYSYMTAB",
    DYSYMTAB.map((_, i) => 0xfffffff0 - i),
    Object.fromEntries(DYSYMTAB.map((k, i) => [k, 0xfffffff0 - i])),
  ],
  [0x12, "LC_SUB_FRAMEWORK", [12, "System\0"], { umbrella: "System" }],
  [0x13, "LC_SUB_UMBRELLA", [12, "Core\u00e9\0"], { subUmbrella: "Core\u00e9" }],
  [0x14, "LC_SUB_CLIENT", [16, "....WebKit\0"], { client: "WebKit" }],
  [0x15, "LC_SUB_LIBRARY", [12, "libSystem.B_debug\0"], { subLibrary: "libSystem.B_debug" }],
  [
    0x11,
    "LC_ROUTINES",
    [0x90001000, 7, ...RESERVED],
    { initAddress: "0x90001000", initModule: 7, ...Object.fromEntries(RESERVED.map((r) => [`reserved${r}`, r])) },
  ],
  [
    0x1a,
    "LC_ROUTINES_64",
    [0xfffffff007004000n, 2n ** 53n, ...RESERVED.map(BigInt)],
    {
      ...{ initAddress: "0xfffffff007004000", initModule: "0x20000000000000" },
      ...Object.fromEntries(RESERVED.map((r) => [`reserved${r}`, r])),
    },
  ],
  [0x16, "LC_TWOLEVEL_HINTS", [4096, 12], { offset: 4096, nhints: 12 }],
  [0x17, "LC_PREBIND_CKSUM", [0xdeadbeef], { cksum: "0xdeadbeef" }],
  [0x31, "LC_NOTE", ["addrable bits\0\0\0", 2n ** 40n, 24n], { dataOwner: "addrable bits", offset: 2 ** 40, size: 24 }],
  [
    0x80000035,
    "LC_FILESET_ENTRY",
    [0xfffffe0007004000n, 32768n, 32, 0, "com.apple.kernel\0"],
    { vmaddr: "0xfffffe0007004000", fileoff: 32768, entryId: "com.apple.kernel", reserved: 0 },
  ],
  [0x2d, "LC_LINKER_OPTION", [2, "-framework\0Cocoa\0"], { count: 2, option0: "-framework", option1: "Cocoa" }],
  [0x36, "LC_ATOM_INFO", [100, 200], { dataoff: 100, datasize: 200 }],
  [0x37, "LC_FUNCTION_VARIANTS", [300, 400], { dataoff: 300, datasize: 400 }],
  [0x38, "LC_FUNCTION_VARIANT_FIXUPS", [500, 600], { dataoff: 500, datasize: 600 }],
  [0x39, "LC_TARGET_TRIPLE", [12, "arm64-apple-macos15.0\0"], { triple: "arm64-apple-macos15.0" }],
];
/** A library command: where its name starts, its time stamp, its two versions, and what follows them. */
const LIBRARY = (cmd: number, name: number, marker: number, ...rest: Part[]) =>
  command(cmd, [name, marker, 0x00010203, 0x00010000, ...rest, "/usr/lib/libx.dylib\0"]);

test("[+rea.tool/inspect_macho] the fields of the older and rarer load commands are those of their structs, in both byte orders", async () => {
  for (const be of [false, true]) {
    const all = COMMANDS.map(([cmd, , parts]) => command(cmd, parts, be));
    const r = await macho(machO(all, be));
    assert.deepEqual([r.coverage, r.limitations], ["complete", []]);
    for (const [i, [cmd, name, , fields]] of COMMANDS.entries()) {
      assert.deepEqual(r.commands[i]!.fields, fields, name);
      // a command without a name in reax's table is shown by its number
      assert.ok([name, `0x${cmd.toString(16)}`].includes(r.commands[i]!.cmd), `${name}: ${r.commands[i]!.cmd}`);
      assert.equal(r.commands[i]!.cmdsize, all[i]!.length);
    }
    // in the text one line each, and of the 18 numbers those that are not 0
    assert.match(r.text, /^ {2}\S+ client=WebKit$/m);
    const few = await macho(machO([command(0xb, [0, 5, ...Array(16).fill(0)], be)], be));
    assert.match(few.text, /^ {2}LC_DYSYMTAB nlocalsym=5 \(the other 17 are 0\)$/m);
    assert.equal(Object.keys(few.commands[0]!.fields).length, 18);
  }
});

test("[+rea.tool/inspect_macho] a library command of macOS 15 has flags and no time stamp", async () => {
  const MARKER = 0x1a741800;
  for (const [flags, words] of [
    [0, "none"],
    [1, "weak-link"],
    [9, "weak-link,delayed-init"],
    [6, "reexport,upward"],
    [0x12, "reexport,0x10"],
    [0xffffffff, "weak-link,reexport,upward,delayed-init,0xfffffff0"],
  ] as const)
    for (const cmd of [0xc, 0x80000018]) {
      const r = await macho(machO([LIBRARY(cmd, 28, MARKER, flags)]));
      assert.deepEqual(
        [r.coverage, r.commands[0]!.fields],
        [
          "complete",
          { name: "/usr/lib/libx.dylib", currentVersion: "1.2.3", compatibilityVersion: "1.0.0", flags: words },
        ],
      );
    }
  // any other time stamp, command or place of the name is the older form
  for (const b of [LIBRARY(0xc, 24, 2), LIBRARY(0xc, 24, MARKER), LIBRARY(0xd, 28, MARKER, 1)]) {
    const { timestamp, flags, name } = (await macho(machO([b]))).commands[0]!.fields;
    assert.deepEqual([timestamp, flags, name], [b.readUInt32LE(12), undefined, "/usr/lib/libx.dylib"]);
  }
});

test("[-rea.tool/inspect_macho] a load command that is not read, or not whole, makes the result partial and is named", async () => {
  const says = async (commands: Buffer[], ...want: string[]) => {
    const r = await macho(machO(commands));
    assert.deepEqual([r.coverage, r.limitations], ["partial", want.map((w) => `aarch64: ${w}`)]);
    return r;
  };
  const unknown = await says(
    [command(0x99, [1, 2]), command(0x9a, []), command(0x99, [])],
    "the fields of 0x99, 0x9a are not read",
  );
  assert.deepEqual(unknown.commands[0], { index: 0, cmd: "0x99", cmdsize: 16, fields: {} });
  assert.match(unknown.text, /^ {2}0x99: 16 bytes$/m);
  const many = Array.from({ length: 5000 }, (_, i) => command(0x1000 + i, []));
  const first = Array.from({ length: 20 }, (_, i) => `0x${(0x1000 + i).toString(16)}`).join(", ");
  await says(many, `the fields of ${first} and 4980 other commands are not read`);

  const whole =
    "are not whole: they start outside the part of their command that can hold text, do not end in it, or are longer than 4096 bytes";
  const texts = await says(
    [
      command(0x14, [12, "abcd"]), // no NUL
      command(0x14, [8, "abc\0"]), // it would start in the number that says where it starts
      command(0x14, [16, "abc\0"]), // the end of the command
      command(0x14, [0xffffffff, "abc\0"]),
      command(0x14, [12, `${"x".repeat(4095)}\u00e9\0`]), // the 4,096th byte is the first of a character's two
      command(0x14, [12, `${"x".repeat(4096)}\0`]),
      command(0x80000035, [1n, 2n, 24, 0, "name\0"]),
    ],
    `6 texts of load commands ${whole}`,
  );
  assert.deepEqual(
    texts.commands.map((c) => c.fields.client ?? c.fields.entryId),
    ["abcd", "", "", "", "x".repeat(4095), "x".repeat(4096), ""],
  );

  const options = (...list: string[]) => [list.length, `${list.join("\0")}\0`];
  const cut = await says(
    [
      command(0x2d, [0xffffffff, "-lz\0-lxml-2\0"]), // two are there, and no zeros after them
      command(0x2d, options(...Array(70).fill("-lx"))), // six more than are listed
      command(0x2d, [1, "-lzz"]), // no NUL
      command(0x2d, options("-lm")),
    ],
    `${0xffffffff - 2 + 6 + 1} linker options are not listed: more than 64 in one command, or not in it`,
  );
  assert.deepEqual(cut.commands[0]!.fields, { count: 0xffffffff, option0: "-lz", option1: "-lxml-2" });
  assert.deepEqual([Object.keys(cut.commands[1]!.fields).length, cut.commands[2]!.fields], [65, { count: 1 }]);

  // each command shorter than its fixed fields
  const short = COMMANDS.map(([cmd, , parts]) => command(cmd, parts).subarray(0, 8));
  for (const c of short) c.writeUInt32LE(8, 4);
  const none = await says(
    short,
    `${short.length} load commands are too short to hold their fields, which could not be read`,
  );
  assert.ok(none.commands.every((c) => Object.keys(c.fields).length === 0));
});

test("[-rea.tool/inspect_macho] 16 MB of load commands of the new kinds take less than 5 seconds of processor time, 25 on an Intel Mac", async () => {
  const size = 16 * 1024 * 1024;
  const text = command(0x14, [12, "x".repeat(size)]); // one text without an end
  const options = command(0x2d, [0xffffffff, "\0".repeat(size)]);
  const many = Buffer.alloc(size, command(0x2d, [0xffffffff, "a\0".repeat(1018)])); // 2 KiB each
  const commands = (b: Buffer, n: number) => {
    const head = machO([]);
    head.writeUInt32LE(n, 16);
    head.writeUInt32LE(b.length, 20);
    return Buffer.concat([head, b]);
  };
  const { machoDetail } = await import("../src/readers/macho.ts");
  for (const [what, file] of [
    ["a text", commands(text, 1)],
    ["options", commands(options, 1)],
    ["commands", commands(many, size / 2048)],
  ] as const) {
    const before = process.cpuUsage();
    const d = machoDetail(file, "arm64", 0)!;
    const { user, system } = process.cpuUsage(before);
    assert.ok(user + system < 5_000_000 * SLOW, `${what}: ${(user + system) / 1000} ms of processor time`);
    assert.ok(d.notes.length > 0, what);
  }
});
