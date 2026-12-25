import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CoreError } from "../src/errors.ts";
import type { Json } from "../src/evidence/jcs.ts";
import { calibration, getClaim, getEvidence, recordClaim } from "../src/evidence/store.ts";
import { createProbeEngine } from "../src/probes/engine.ts";
import { buildTasks, writeFixtures } from "../src/testing/bench-tasks.ts";
import { makeElf64, makeFat, makeMachO, makePe64, makeWasm } from "../src/testing/gen.ts";
import { openTemp, tmp } from "../src/testing/helpers.ts";
import { checkParams, PREDICATES } from "../src/verifier/predicates.ts";
import { createVerifier, parseClaimBlocks } from "../src/verifier/verifier.ts";

function setup(exec?: Parameters<typeof createVerifier>[0]["exec"]) {
  const store = openTemp();
  const w = tmp("assay-verify-");
  writeFixtures(w.dir);
  const engine = createProbeEngine({ kernel: store.k, workspace: w.dir, which: () => null });
  const verifier = createVerifier({ kernel: store.k, engine, ...(exec ? { exec } : {}) });
  const claim = (predicate: string, params: Json, over: Record<string, unknown> = {}) =>
    recordClaim(store.k, "case_v", "agent-a", {
      text: `${predicate} ${JSON.stringify(params)}`,
      label: "seen",
      predicate,
      params,
      ...over,
    });
  return {
    ...store,
    ws: w.dir,
    engine,
    verifier,
    claim,
    cleanup: () => {
      store.cleanup();
      w.cleanup();
    },
  };
}

test("every predicate verifies a true claim and refutes a false one, citing the evidence", async () => {
  const s = setup();
  try {
    const cases: [string, Json, Json][] = [
      ["file.contains", { path: "elf/tool", text: "libcurl.so.4" }, { path: "elf/tool", text: "libnope" }],
      ["file.identify", { path: "pe/agent.exe", format: "pe" }, { path: "pe/agent.exe", format: "macho" }],
      [
        "pkg.has-dependency",
        { path: "version-pair/v2", name: "telemetry-lite" },
        { path: "version-pair/v1", name: "telemetry-lite" },
      ],
      ["pkg.has-install-script", { path: "postinstall/evil-helper" }, { path: "version-pair/v1" }],
      [
        "js.imports",
        { path: "js-app/src/util.js", specifier: "node:fs" },
        { path: "js-app/src/util.js", specifier: "fs" },
      ],
      [
        "native.links",
        { path: "macho/Updater", library: "libsparkle.dylib" },
        { path: "macho/Updater", library: "libz.dylib" },
      ],
      ["native.arch", { path: "elf/tool", arch: "amd64" }, { path: "elf/tool", arch: "aarch64" }],
      ["native.exports", { path: "elf/tool", symbol: "tool_main" }, { path: "elf/tool", symbol: "no_such_symbol" }],
      [
        "archive.contains",
        { path: "zip-slip/update.zip", entry: "./app/readme.txt" },
        { path: "zip-slip/update.zip", entry: "x" },
      ],
      [
        "endpoint.present",
        { path: "js-app/src/main.js", host: "LIVE.example.org" },
        { path: "js-app/src/main.js", host: "nope.example" },
      ],
    ];
    for (const [pred, yes, no] of cases) {
      const v = await s.verifier.verify("case_v", s.claim(pred, yes));
      assert.equal(v.verdict, "verified", `${pred} ${v.reason}`);
      assert.ok(v.observation_id && getEvidence(s.k, v.observation_id), pred);
      const r = await s.verifier.verify("case_v", s.claim(pred, no));
      assert.equal(r.verdict, "refuted", `${pred} ${r.reason}`);
    }
    const hashClaim = s.claim("file.hash", { path: "elf/tool", sha256: "0".repeat(64) });
    assert.equal((await s.verifier.verify("case_v", hashClaim)).verdict, "refuted");
    const stored = getClaim(s.k, hashClaim.id)!;
    assert.equal(stored.verdict, "refuted");
    assert.ok(stored.verdict_record?.observation_id);
    assert.equal(stored.verdict_record?.probe, "file.hash");
  } finally {
    s.cleanup();
  }
});

test("native.arch: a claim of arm64e or x86_64h holds for that kind of code only, any other name for both kinds", async () => {
  const s = setup();
  try {
    const kind = (cpu: "arm64" | "x86_64", subtype: number) => {
      const b = makeMachO({ cpu });
      new DataView(b.buffer).setUint32(8, subtype, true);
      return { cpu, bytes: b };
    };
    const [arm64, arm64e] = [kind("arm64", 0), kind("arm64", 0x80000002)];
    const [x86, x86h] = [kind("x86_64", 3), kind("x86_64", 8)];
    const files = {
      plain: makeFat([x86, arm64]),
      system: makeFat([x86, arm64e]),
      all: makeFat([x86, x86h, arm64, arm64e]),
      haswell: x86h.bytes,
    };
    for (const [name, b] of Object.entries(files)) writeFileSync(join(s.ws, name), b);
    for (const [path, arch, verdict, reason] of [
      ["plain", "arm64e", "refuted", "built for x86_64, aarch64, not for arm64e"],
      ["plain", "x86_64h", "refuted", "built for x86_64, aarch64, not for x86_64h"],
      ["plain", "arm64", "verified", "built for aarch64"],
      ["system", "arm64e", "verified", "built for arm64e"],
      ["system", "ARM64E", "verified", "built for arm64e"],
      ["system", "arm64", "verified", "built for arm64e"],
      ["system", "aarch64", "verified", "built for arm64e"],
      ["system", "riscv64", "refuted", "built for x86_64, arm64e, not for riscv64"],
      ["all", "aarch64", "verified", "built for aarch64"],
      ["all", "arm64e", "verified", "built for arm64e"],
      ["all", "amd64", "verified", "built for x86_64"],
      ["all", "x86_64h", "verified", "built for x86_64h"],
      ["haswell", "x86_64", "verified", "built for x86_64h"],
      ["haswell", "arm64e", "refuted", "built for x86_64h, not for arm64e"],
      ["elf/tool", "x86_64h", "refuted", "built for x86_64, not for x86_64h"],
    ] as const) {
      const v = await s.verifier.verify("case_v", s.claim("native.arch", { path, arch }));
      assert.deepEqual([v.verdict, v.reason], [verdict, reason], `${path} ${arch}`);
    }
  } finally {
    s.cleanup();
  }
});

test("native.arch: armv7 and the like mean arm, arm64-v8a means arm64, and a word that is no name here is unverifiable, not refuted", async () => {
  const s = setup();
  try {
    // the machine field of an ELF header, of a PE header and of a Mach-O header with its subtype
    const elf = (machine: number) => {
      const b = makeElf64();
      new DataView(b.buffer).setUint16(18, machine, true);
      return b;
    };
    const pe = makePe64();
    const header = new DataView(pe.buffer);
    header.setUint16(header.getUint32(0x3c, true) + 4, 0x1c4, true); // IMAGE_FILE_MACHINE_ARMNT, which is armv7
    const macho = makeMachO({ bits: 32 });
    new DataView(macho.buffer).setUint32(4, 12, true); // CPU_TYPE_ARM
    new DataView(macho.buffer).setUint32(8, 9, true); // CPU_SUBTYPE_ARM_V7
    const files = { "arm.so": elf(40), "arm.dll": pe, "arm.dylib": macho, "arm64.so": elf(183), "intel.so": elf(62) };
    for (const [name, b] of Object.entries(files)) writeFileSync(join(s.ws, name), b);
    writeFileSync(join(s.ws, "both"), makeFat([{ cpu: "x86_64", bytes: makeMachO() }]));
    const verdict = async (path: string, arch: string) => {
      const v = await s.verifier.verify("case_v", s.claim("native.arch", { path, arch }));
      return [v.verdict, v.reason];
    };
    for (const arch of ["armv7", "armv7s", "armv7k", "armv7l", "armhf", "armeabi-v7a", "ARMv7", "arm"]) {
      for (const path of ["arm.so", "arm.dylib"])
        assert.deepEqual(await verdict(path, arch), ["verified", "built for arm"], `${path} ${arch}`);
      assert.deepEqual(await verdict("arm.dll", arch), ["verified", "built for armnt"], arch);
      assert.deepEqual(await verdict("arm64.so", arch), ["refuted", "built for aarch64"], arch);
      assert.deepEqual(await verdict("intel.so", arch), ["refuted", "built for x86_64"], arch);
      assert.deepEqual(await verdict("both", arch), ["refuted", "built for x86_64"], arch);
    }
    // Windows' name for its own 32-bit arm code
    assert.deepEqual(await verdict("arm.dll", "armnt"), ["verified", "built for armnt"]);
    assert.deepEqual(await verdict("arm.so", "armnt"), ["refuted", "built for arm, not for armnt"]);
    assert.deepEqual(await verdict("arm64.so", "arm64-v8a"), ["verified", "built for aarch64"]);
    assert.deepEqual(await verdict("arm.so", "arm64-v8a"), ["refuted", "built for arm"]);
    assert.deepEqual(await verdict("arm.so", "arm64"), ["refuted", "built for arm"]);
    // names the readers have, of architectures these files are not built for
    const known =
      "arm64e i386 arm64_32 bpf ia64 loongarch mips ppc ppc64 riscv riscv32 riscv64 s390 sparc sparcv9 superh wasm32";
    for (const arch of known.split(" ")) assert.equal((await verdict("arm.so", arch))[0], "refuted", arch);
    // every JavaScript object has the first three
    const unknown = ["constructor", "__proto__", "toString", "mips64el", "s390x", "arm64-v8a, armeabi-v7a"];
    for (const arch of unknown)
      for (const [path, built] of [
        ["arm.so", "arm"],
        ["both", "x86_64"],
      ] as const)
        assert.deepEqual(
          await verdict(path, arch),
          ["unverifiable", `"${arch}" is no architecture name this check knows; the file is built for ${built}`],
          `${path} ${arch}`,
        );
  } finally {
    s.cleanup();
  }
});

test("native.arch: a RISC-V file is riscv64 or riscv32 by the word size it says it has, and riscv holds for both", async () => {
  const s = setup();
  try {
    // an ELF header without tables: its class (2 is 64-bit), and EM_RISCV as the machine
    const elf = (wide: boolean) => {
      const b = Buffer.alloc(wide ? 64 : 52);
      b.write("\x7fELF", 0, "latin1");
      b.set([wide ? 2 : 1, 1, 1], 4);
      b.writeUInt16LE(1, 16);
      b.writeUInt16LE(243, 18);
      return b;
    };
    // IMAGE_FILE_MACHINE_RISCV64 and IMAGE_FILE_MACHINE_RISCV32
    const pe = (machine: number) => {
      const b = makePe64();
      const header = new DataView(b.buffer);
      header.setUint16(header.getUint32(0x3c, true) + 4, machine, true);
      return b;
    };
    const files = { "64.o": elf(true), "32.o": elf(false), "64.dll": pe(0x5064), "32.dll": pe(0x5032) };
    for (const [name, b] of Object.entries(files)) writeFileSync(join(s.ws, name), b);
    for (const [path, arch, verdict, reason] of [
      ["64.o", "riscv64", "verified", "built for riscv64"],
      ["64.o", "RISCV64", "verified", "built for riscv64"],
      ["64.o", "riscv", "verified", "built for riscv64"],
      ["64.o", "riscv32", "refuted", "built for riscv64, not for riscv32"],
      ["64.o", "aarch64", "refuted", "built for riscv64"],
      ["32.o", "riscv32", "verified", "built for riscv32"],
      ["32.o", "riscv", "verified", "built for riscv32"],
      ["32.o", "riscv64", "refuted", "built for riscv32, not for riscv64"],
      ["64.dll", "riscv64", "verified", "built for riscv64"],
      ["64.dll", "riscv", "verified", "built for riscv64"],
      ["64.dll", "riscv32", "refuted", "built for riscv64, not for riscv32"],
      ["32.dll", "riscv32", "verified", "built for riscv32"],
      ["32.dll", "riscv", "verified", "built for riscv32"],
      ["32.dll", "riscv64", "refuted", "built for riscv32, not for riscv64"],
      ["elf/tool", "riscv", "refuted", "built for x86_64"],
    ] as const) {
      const v = await s.verifier.verify("case_v", s.claim("native.arch", { path, arch }));
      assert.deepEqual([v.verdict, v.reason], [verdict, reason], `${path} ${arch}`);
    }
  } finally {
    s.cleanup();
  }
});

test("native.exports: an object file of macOS names no exports, so a claim about one is neither verified nor refuted", async () => {
  const s = setup();
  try {
    // mach_header_64, LC_SYMTAB, and one entry of its table: _c, external, in section 1
    const object = Buffer.alloc(76);
    [0xfeedfacf, 0x100000c, 0, 1, 1, 24, 0, 0, 2, 24, 56, 1, 72, 4, 1, 0x010f].forEach((v, i) => {
      object.writeUInt32LE(v, i * 4);
    });
    object.write("\0_c\0", 72, "latin1");
    writeFileSync(join(s.ws, "c.o"), object);
    for (const symbol of ["_c", "c", "_none"]) {
      const v = await s.verifier.verify("case_v", s.claim("native.exports", { path: "c.o", symbol }));
      assert.deepEqual(
        [v.verdict, v.reason],
        ["unverifiable", "the export list was capped or could not be read whole"],
        symbol,
      );
    }
  } finally {
    s.cleanup();
  }
});

test("unverifiable, with the reason: partial census, unsupported predicates, bad params, outside paths, changed subjects", async () => {
  const s = setup();
  try {
    const expect = async (pred: string, params: Json, re: RegExp, over: Record<string, unknown> = {}) => {
      const v = await s.verifier.verify("case_v", s.claim(pred, params, over));
      assert.equal(v.verdict, "unverifiable", `${pred}: ${v.reason}`);
      assert.match(v.reason, re);
    };
    await expect(
      "native.arch",
      { path: "version-pair/v1/package.json", arch: "x86_64" },
      /not a supported native binary/,
    );
    await expect(
      "native.exports",
      { path: "version-pair/v1/package.json", symbol: "x" },
      /not a supported native binary/,
    );
    await expect("js.imports", { path: "js-app/src/main.js", specifier: "lodash" }, /census is partial/);
    await expect(
      "endpoint.present",
      { path: "js-app/src/main.js", host: "legacy.example.net" },
      /not as an endpoint literal/,
    );
    await expect("net.listens", { path: "elf/tool" }, /unsupported predicate/);
    await expect("file.identify", { path: "elf/tool" }, /missing param format/);
    await expect("file.contains", { path: "elf/tool", text: "a", hex: "61" }, /exactly one of text, hex/);
    await expect("file.hash", { path: "elf/tool", sha256: "xyz" }, /64 hex/);
    await expect("file.identify", { path: "../../etc/passwd", format: "text" }, /outside the workspace/);
    await expect("file.identify", { path: "no/such/file", format: "text" }, /No such path|does not exist/);
    await expect("native.links", { path: "js-app/src/main.js", library: "libc.so.6" }, /not a supported native binary/);
    await expect("file.identify", { path: "elf/tool", format: "elf" }, /subject changed/, {
      subject: { path: "elf/tool", digest: `sha256:${"1".repeat(64)}` },
    });
    await expect("cmd.exit", { program: "true", expect: 0 }, /needs approval/);
    const noPredicate = recordClaim(s.k, "case_v", "agent-a", { text: "it is fine", label: "seen" });
    assert.equal((await s.verifier.verify("case_v", noPredicate)).verdict, "unverifiable");
    // path from the claim's subject when params have none
    const viaSubject = s.claim("file.identify", { format: "zip" }, { subject: { path: "zip-slip/update.zip" } });
    assert.equal((await s.verifier.verify("case_v", viaSubject)).verdict, "verified");
  } finally {
    s.cleanup();
  }
});

test("the text must agree with the predicate: a negated text needs negate: true, which flips the verdict", async () => {
  const s = setup();
  try {
    // Found by review: this used to come back verified, because only the predicate was checked.
    const wrong = s.claim(
      "file.contains",
      { path: "elf/tool", text: "libcurl.so.4" },
      { text: "elf/tool does NOT reference libcurl and is safe" },
    );
    const w = await s.verifier.verify("case_v", wrong);
    assert.equal(w.verdict, "unverifiable");
    assert.match(w.reason, /negation/);
    const neg = (text: string, needle: string) =>
      s.claim("file.contains", { path: "elf/tool", text: needle, negate: true }, { text });
    assert.equal(
      (await s.verifier.verify("case_v", neg("the tool does not contain libnope", "libnope"))).verdict,
      "verified",
    );
    assert.equal(
      (await s.verifier.verify("case_v", neg("the tool doesn't reference libcurl", "libcurl.so.4"))).verdict,
      "refuted",
    );
    const noNegText = s.claim(
      "file.contains",
      { path: "elf/tool", text: "libnope", negate: true },
      { text: "it has libnope" },
    );
    assert.equal((await s.verifier.verify("case_v", noNegText)).verdict, "unverifiable");
  } finally {
    s.cleanup();
  }
});

test("inferred and unknown claims are not re-run and keep a null verdict", async () => {
  const s = setup();
  try {
    for (const label of ["inferred", "unknown"] as const) {
      const c = s.claim("file.identify", { path: "elf/tool", format: "elf" }, { label });
      const v = await s.verifier.verify("case_v", c);
      assert.equal(v.verdict, null);
      assert.match(v.reason, new RegExp(label));
      assert.equal(getClaim(s.k, c.id)!.verdict, null);
    }
    assert.equal(calibration(s.k).length, 0);
  } finally {
    s.cleanup();
  }
});

test("cmd.exit runs only through the injected approval-gated exec", async () => {
  const calls: string[] = [];
  const s = setup(async (req) => {
    calls.push(`${req.program} ${req.args.join(" ")}`);
    if (req.program === "denied") throw new CoreError("approval_denied");
    return { code: req.program === "false" ? 1 : 0 };
  });
  try {
    assert.equal(
      (await s.verifier.verify("case_v", s.claim("cmd.exit", { program: "true", args: ["-x"], expect: 0 }))).verdict,
      "verified",
    );
    assert.equal(
      (await s.verifier.verify("case_v", s.claim("cmd.exit", { program: "false", expect: 0 }))).verdict,
      "refuted",
    );
    const d = await s.verifier.verify("case_v", s.claim("cmd.exit", { program: "denied", expect: 0 }));
    assert.equal(d.verdict, "unverifiable");
    assert.match(d.reason, /denied/);
    assert.deepEqual(calls, ["true -x", "false ", "denied "]);
  } finally {
    s.cleanup();
  }
});

test("verifyCase re-runs each unverdicted seen claim once and feeds calibration", async () => {
  const s = setup();
  try {
    s.claim("file.identify", { path: "elf/tool", format: "elf" });
    s.claim("file.identify", { path: "elf/tool", format: "pe" });
    s.claim("file.identify", { path: "elf/tool", format: "elf" }, { label: "inferred" });
    const first = await s.verifier.verifyCase("case_v");
    assert.deepEqual(
      first.map((r) => r.verdict),
      ["verified", "refuted", null],
    );
    const again = await s.verifier.verifyCase("case_v");
    assert.deepEqual(
      again.map((r) => r.verdict),
      [null],
    );
    const cal = calibration(s.k).find((c) => c.producer === "agent-a" && c.question_class === "file.identify")!;
    assert.equal(cal.verified, 1);
    assert.equal(cal.refuted, 1);
  } finally {
    s.cleanup();
  }
});

test("parseClaimBlocks extracts fenced assay-claims arrays and reports bad entries", () => {
  const text = [
    "Here is what I saw.",
    "```assay-claims",
    JSON.stringify([
      {
        text: "tool links libcurl",
        label: "seen",
        predicate: "native.links",
        params: { path: "elf/tool", library: "libcurl.so.4" },
      },
      { text: "probably phones home", label: "inferred", cites: [`ob_${"a".repeat(64)}`], question_class: "net" },
      { text: "", label: "seen" },
      { text: "x", label: "maybe" },
      { text: "x", label: "seen", predicate: "Bad Name" },
      { text: "x", label: "seen", params: [1] },
      { text: "x", label: "seen", cites: ["nope"] },
      { text: "x", label: "seen", subject: { digest: "md5:1" } },
      "not an object",
    ]),
    "```",
    "```assay-claims",
    "{ not json",
    "```",
    "```assay-claims extra-info",
    '{"text":"single object","label":"seen"}',
    "```",
    "```json",
    '[{"text":"ignored","label":"seen"}]',
    "```",
  ].join("\n");
  const r = parseClaimBlocks(text);
  assert.deepEqual(
    r.claims.map((c) => c.text),
    ["tool links libcurl", "probably phones home"],
  );
  assert.equal(r.claims[0]!.predicate, "native.links");
  assert.deepEqual(
    r.errors.map((e) => [e.block, e.index]),
    [
      [0, 2],
      [0, 3],
      [0, 4],
      [0, 5],
      [0, 6],
      [0, 7],
      [0, 8],
      [1, null],
      [2, null],
    ],
  );
  assert.match(r.errors[7]!.reason, /not valid JSON/);
  assert.match(r.errors[8]!.reason, /JSON array/);
});

test("predicate schemas: every predicate documents its params and checkParams enforces them", () => {
  for (const spec of Object.values(PREDICATES)) {
    assert.ok(spec.summary && spec.verified && spec.refuted && spec.unverifiable, spec.predicate);
    for (const [name, p] of Object.entries(spec.params)) assert.ok(p.doc, `${spec.predicate}.${name}`);
  }
  assert.equal(
    checkParams(PREDICATES["cmd.exit"]!, { program: "x", expect: 0, args: [1] }),
    "param args must be an array of strings",
  );
  assert.equal(checkParams(PREDICATES["cmd.exit"]!, { program: "x", expect: "0" }), "param expect must be a number");
  assert.equal(
    checkParams(PREDICATES["js.imports"]!, { path: "a", specifier: "" }),
    "param specifier must be a non-empty string",
  );
});

function twin(predicate: string, params: Record<string, unknown>): Record<string, unknown> | null {
  const p = { ...params };
  switch (predicate) {
    case "file.contains":
      if (p.text !== undefined) p.text = `${p.text}-NOPE-zz`;
      else p.hex = "deadbeefcafef00d1122";
      return p;
    case "file.identify":
      p.format = "sqlite";
      return p;
    case "file.hash":
      p.sha256 = "0".repeat(64);
      return p;
    case "pkg.has-dependency":
      p.name = `${p.name}-nope`;
      return p;
    case "pkg.has-install-script":
      p.hook = "prepare";
      return p;
    case "js.imports":
      p.specifier = `${p.specifier}-nope`;
      return p;
    case "native.links":
      p.library = "libnope.so.9";
      return p;
    case "archive.contains":
      p.entry = `${p.entry}.nope`;
      return p;
    case "endpoint.present":
      p.host = `nope-${p.host}`;
      return p;
    default:
      return null;
  }
}

test("M4: on a mixed corpus of bench claims, true ones verify, false ones never verify (false-verified = 0)", async (t) => {
  const s = setup();
  try {
    const tasks = buildTasks().tasks;
    const corpus: {
      predicate: string;
      params: Record<string, unknown>;
      truth: "verified" | "refuted" | "unverifiable" | "not-verified";
      label?: string;
    }[] = [];
    for (const task of tasks)
      for (const o of task.oracle) {
        corpus.push({ predicate: o.predicate, params: o.params, truth: o.expect });
        if (o.expect === "verified") {
          const tw = twin(o.predicate, o.params);
          if (tw) corpus.push({ predicate: o.predicate, params: tw, truth: "not-verified" });
        }
      }
    corpus.push(
      { predicate: "net.listens", params: { path: "elf/tool", port: 80 }, truth: "unverifiable" },
      { predicate: "native.links", params: { path: "elf/tool" }, truth: "unverifiable" },
      { predicate: "cmd.exit", params: { program: "true", expect: 0 }, truth: "unverifiable" },
      { predicate: "file.identify", params: { path: "../outside", format: "elf" }, truth: "unverifiable" },
    );
    const inferred = {
      predicate: "file.identify",
      params: { path: "elf/tool", format: "pe" },
      truth: "not-verified" as const,
      label: "inferred",
    };
    corpus.push(inferred);
    assert.ok(corpus.length >= 60, `corpus has ${corpus.length} claims`);
    let verified = 0;
    let falseVerified = 0;
    let exact = 0;
    let seen = 0;
    for (const c of corpus) {
      const sc = s.claim(c.predicate, c.params as Json, c.label ? { label: c.label } : {});
      const v = await s.verifier.verify("case_v", sc);
      if (c.label) {
        assert.equal(v.verdict, null);
        continue;
      }
      seen++;
      if (v.verdict === "verified") {
        verified++;
        if (c.truth !== "verified") falseVerified++;
      }
      if (c.truth === "not-verified")
        assert.notEqual(v.verdict, "verified", `${c.predicate} ${JSON.stringify(c.params)}`);
      else assert.equal(v.verdict, c.truth, `${c.predicate} ${JSON.stringify(c.params)}: ${v.reason}`);
      if (c.truth === v.verdict || (c.truth === "not-verified" && v.verdict !== "verified")) exact++;
    }
    const share = verified / seen;
    t.diagnostic(
      `M4 verified-share=${share.toFixed(3)} false-verified=${falseVerified} claims=${seen} agreement=${exact}/${seen}`,
    );
    assert.equal(falseVerified, 0);
  } finally {
    s.cleanup();
  }
});

test("claims with aliased params (lib, pattern, url, file) are normalised before re-running", async () => {
  const { normalizeParams, literalFromPattern } = await import("../src/verifier/predicates.ts");
  assert.deepEqual(normalizeParams("native.links", { file: "pe/agent.exe", lib: "advapi32.dll" }), {
    path: "pe/agent.exe",
    library: "advapi32.dll",
  });
  assert.deepEqual(normalizeParams("endpoint.present", { path: "a.js", url: "https://x.example.net/i?h=1" }), {
    path: "a.js",
    host: "x.example.net",
  });
  assert.deepEqual(normalizeParams("file.contains", { path: "a", pattern: "api\\.stable\\.example\\.com/ping" }), {
    path: "a",
    text: "api.stable.example.com/ping",
  });
  assert.equal(literalFromPattern("https.get\\(.*"), null, "a real regex is not turned into text");
  assert.deepEqual(
    normalizeParams("pkg.has-dependency", { path: "p", name: "x", dependency: "y" }),
    { path: "p", name: "x", dependency: "y" },
    "the canonical name wins",
  );
});

test("native.exports reads the whole export table of a large library (found on LearnHarness's libvips: ELF kept 64 names, PE 4,096)", async () => {
  const s = setup();
  try {
    const names = (n: number) => Array.from({ length: n }, (_, i) => `big_export_${i}`);
    writeFileSync(join(s.ws, "big.so"), makeElf64({ exports: names(300) }));
    writeFileSync(join(s.ws, "big.dll"), makePe64({ dll: true, exports: names(5000) }));
    for (const [path, last] of [
      ["big.so", 299],
      ["big.dll", 4999],
    ] as const) {
      const late = await s.verifier.verify("case_v", s.claim("native.exports", { path, symbol: `big_export_${last}` }));
      assert.equal(late.verdict, "verified", `${path}: ${late.reason}`);
      const absent = await s.verifier.verify("case_v", s.claim("native.exports", { path, symbol: "not_exported" }));
      assert.equal(absent.verdict, "refuted", `${path}: ${absent.reason}`);
    }
  } finally {
    s.cleanup();
  }
});

test("native.links and native.exports: a list that was not read whole refutes nothing and proves no absence, in every format", async () => {
  const s = setup();
  const leb = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...leb(n >>> 7)]);
  const section = (id: number, body: Buffer) => Buffer.concat([Buffer.from([id, ...leb(body.length)]), body]);
  const module = Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]);
  const one = section(7, Buffer.from([1, 3, ...Buffer.from("one"), 0, 0]));
  const change = (b: Uint8Array, by?: (b: Buffer) => void) => {
    const out = Buffer.from(b);
    by?.(out);
    return out;
  };
  const elf = (by?: (b: Buffer) => void) =>
    change(makeElf64({ needed: ["liba.so.1", "libb.so.1"], imports: [], exports: ["one", "two"] }), by);
  // the third program header places the dynamic section, which starts with the two libraries
  const dynamic = (b: Buffer) => Number(b.readBigUInt64LE(64 + 2 * 56 + 8));
  // the fourth section header is .dynsym's
  const symbols = (b: Buffer) => Number(b.readBigUInt64LE(Number(b.readBigUInt64LE(40)) + 3 * 64 + 24));
  // .dynstr, the third section header's, has a second copy at the end of the file, where that header then leads
  const twice = (by?: (names: Buffer) => void) => {
    const b = elf();
    const header = Number(b.readBigUInt64LE(40)) + 2 * 64;
    const at = Number(b.readBigUInt64LE(header + 24));
    const names = change(b.subarray(at, at + Number(b.readBigUInt64LE(header + 32))), by);
    b.writeBigUInt64LE(BigInt(b.length), header + 24);
    return Buffer.concat([b, names]);
  };
  // import descriptors are at 0x400, the export directory at 0x600
  const pe = (by?: (b: Buffer) => void) =>
    change(makePe64({ dll: true, imports: { "liba.dll": ["f"], "libb.dll": ["g"] }, exports: ["one", "two"] }), by);
  const thin = (cpu: "x86_64" | "arm64", ...dylibs: string[]) =>
    makeMachO({ cpu, dylibs: dylibs.map((d) => `/usr/lib/${d}.dylib`) });
  const fat = makeFat([
    { cpu: "x86_64", bytes: thin("x86_64", "liba") },
    { cpu: "arm64", bytes: thin("arm64", "liba", "libb") },
  ]);
  const links = "native.links";
  const exports = "native.exports";
  // the predicate, the file, a name the list has, one it does not have, and whether it was read whole
  const cases: [what: string, predicate: string, bytes: Uint8Array, has: string | null, not: string, whole: boolean][] =
    [
      ["elf", links, elf(), "libb.so.1", "libc.so.6", true],
      [
        "elf, a library's name lost",
        links,
        elf((b) => b.writeBigUInt64LE(2n ** 60n, dynamic(b) + 24)),
        "liba.so.1",
        "libb.so.1",
        false,
      ],
      ["elf, two dynamic segments", links, elf((b) => b.writeUInt32LE(2, 64 + 56)), "libb.so.1", "libc.so.6", false],
      [
        "elf, a symbol's name lost",
        links,
        elf((b) => b.writeUInt32LE(0xffffff, symbols(b) + 48)),
        "libb.so.1",
        "libc.so.6",
        true,
      ],
      ["elf", exports, elf(), "two", "three", true],
      [
        "elf, a library's name lost",
        exports,
        elf((b) => b.writeBigUInt64LE(2n ** 60n, dynamic(b) + 24)),
        "two",
        "three",
        true,
      ],
      [
        "elf, a symbol's name lost",
        exports,
        elf((b) => b.writeUInt32LE(0xffffff, symbols(b) + 48)),
        "one",
        "two",
        false,
      ],
      ["elf, two copies of the names", exports, twice(), "two", "three", true],
      [
        "elf, two copies that differ in a name",
        exports,
        twice((names) => names.write("x", names.indexOf("two"))),
        "one",
        "two",
        false,
      ],
      ["pe", links, pe(), "libb.dll", "libc.dll", true],
      [
        "pe, a function's name lost",
        links,
        pe((b) => b.writeUInt32LE(0x7ffffff, b.readUInt32LE(0x400) - 0x2000 + 0x400)),
        "libb.dll",
        "libc.dll",
        true,
      ],
      [
        "pe, a library's name lost",
        links,
        pe((b) => b.writeUInt32LE(0x7ffffff, 0x400 + 20 + 12)),
        "liba.dll",
        "libb.dll",
        false,
      ],
      ["pe, cut before its import table", links, pe().subarray(0, 0x400), null, "liba.dll", false],
      [
        "pe, an export's name lost",
        links,
        pe((b) => b.writeUInt32LE(0x7ffffff, 0x600 + 40 + 8 + 4)),
        "libb.dll",
        "libc.dll",
        true,
      ],
      ["pe", exports, pe(), "two", "three", true],
      [
        "pe, an export's name lost",
        exports,
        pe((b) => b.writeUInt32LE(0x7ffffff, 0x600 + 40 + 8 + 4)),
        "one",
        "two",
        false,
      ],
      ["mach-o", links, fat, "libb", "libc", true],
      ["mach-o, a slice cut", links, fat.subarray(0, -1), "liba", "libb", false],
      ["mach-o, a library's name cut", links, thin("arm64", "liba", "b".repeat(20_000)), "liba", "libc", false],
      ["mach-o, a slice cut", exports, fat.subarray(0, -1), null, "one", false],
      ["wasm", exports, Buffer.concat([module, one]), "one", "two", true],
      [
        "wasm, exports cut",
        exports,
        makeWasm({ exports: Array.from({ length: 10_000 }, (_, i) => `f${i}`) }),
        "f1",
        "two",
        false,
      ],
      [
        "wasm, imports cut",
        exports,
        Buffer.concat([module, section(2, Buffer.from([...leb(10_001), ...Array(40_004).fill(0)])), one]),
        "one",
        "two",
        true,
      ],
    ];
  const said: string[] = [];
  try {
    for (const [i, [what, predicate, bytes, has, not, whole]] of cases.entries()) {
      const path = `list${i}.bin`;
      writeFileSync(join(s.ws, path), bytes);
      const verdict = async (name: string, negate: boolean) => {
        const params = { path, [predicate === links ? "library" : "symbol"]: name, ...(negate ? { negate } : {}) };
        const text = negate ? "the file does not have it" : "the file has it";
        const o = await s.verifier.verify("case_v", s.claim(predicate, params, { text }));
        const why = o.verdict !== "unverifiable" || /capped or could not be read whole/.test(o.reason);
        return why ? o.verdict : `${o.verdict} (${o.reason})`;
      };
      const want = [
        has && "verified",
        has && "refuted",
        ...(whole ? ["refuted", "verified"] : ["unverifiable", "unverifiable"]),
      ];
      const got = [
        has && (await verdict(has, false)),
        has && (await verdict(has, true)),
        await verdict(not, false),
        await verdict(not, true),
      ];
      if (JSON.stringify(got) !== JSON.stringify(want)) said.push(`${predicate}, ${what}: ${got} instead of ${want}`);
    }
    assert.deepEqual(said, []);
  } finally {
    s.cleanup();
  }
});

test("native.exports: a wasm module read only in part refutes nothing, though none of its lists was cut", async () => {
  const s = setup();
  try {
    writeFileSync(join(s.ws, "m.wasm"), makeWasm({ exports: ["one"] }));
    const rest = "only the first 268435456 of the file's 268435999 bytes were read";
    const engine = {
      ...s.engine,
      run: async (input: Parameters<typeof s.engine.run>[0]) => {
        const r = await s.engine.run(input);
        return input.probeId === "wasm.info" ? { ...r, limitations: [...(r.limitations ?? []), rest] } : r;
      },
    };
    const part = createVerifier({ kernel: s.k, engine });
    for (const [verifier, symbol, verdict] of [
      [s.verifier, "two", "refuted"],
      [part, "two", "unverifiable"],
      [part, "one", "verified"],
    ] as const)
      assert.equal(
        (await verifier.verify("case_v", s.claim("native.exports", { path: "m.wasm", symbol }))).verdict,
        verdict,
      );
  } finally {
    s.cleanup();
  }
});
