// The installable command: the launcher (bin/reax.mjs) and the tarball it ships in. The launcher is
// tested on copies in temporary directories whose cli files are small stand-ins that report what they
// were given; the tarball test runs scripts/install-rehearsal.ts.
import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanEnv, run } from "../scripts/install-rehearsal.ts";
// on load it points HOME, USERPROFILE and REAX_HOME of this process at a temporary directory
import { REAX } from "./set-helpers.ts";

const PKG = JSON.parse(readFileSync(join(REAX, "package.json"), "utf8")) as {
  version: string;
  engines: { node: string };
};
const POSIX = process.platform !== "win32";

/** The stand-in cli. It ends by itself after 60 s, so a failing test leaves nothing behind. */
const STAND_IN = (name: string) => `
setTimeout(() => process.exit(99), 60_000).unref();
const [mode, ...rest] = process.argv.slice(2);
if (mode === "report") {
  console.log(JSON.stringify({ entry: "${name}", rest }));
  process.exitCode = 7;
} else {
  if (mode === "handle")
    for (const s of ["SIGINT", "SIGTERM", "SIGHUP"]) process.on(s, () => { console.log(s); process.exit(5); });
  let n = 0;
  process.stdin.on("data", (d) => { n += d.length; });
  process.stdin.on("end", () => { console.log("end after " + n); process.exit(0); });
  console.log("ready");
}
`;

async function inTemp(f: (dir: string) => void | Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), "reax install "));
  try {
    await f(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/** A package directory holding the real launcher and the stand-ins asked for. */
function layout(root: string, entries: ("dist" | "src")[]): string {
  for (const d of ["bin", ...entries]) mkdirSync(join(root, d), { recursive: true });
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  cpSync(join(REAX, "bin", "reax.mjs"), join(root, "bin", "reax.mjs"));
  if (entries.includes("dist")) writeFileSync(join(root, "dist", "cli.js"), STAND_IN("dist"));
  if (entries.includes("src")) writeFileSync(join(root, "src", "cli.ts"), `const t: number = 1;\n${STAND_IN("src")}`);
  return join(root, "bin", "reax.mjs");
}

function launch(launcher: string, args: string[], nodeArgs: string[] = [], input = "") {
  const r = spawnSync(process.execPath, [...nodeArgs, launcher, ...args], { encoding: "utf8", input, timeout: 60_000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

/** The launcher as a child with pipes, once its cli has printed "ready". */
async function started(launcher: string, mode: string) {
  const child: ChildProcess = spawn(process.execPath, [launcher, mode], { stdio: ["pipe", "pipe", "inherit"] });
  let out = "";
  const ended = new Promise<string>((res) => child.stdout!.on("end", () => res(out)));
  const exited = new Promise<number | null>((res) => child.on("exit", (code) => res(code)));
  await new Promise<void>((res) =>
    child.stdout!.on("data", (d) => {
      out += d;
      if (out.includes("ready")) res();
    }),
  );
  return { child, ended, exited };
}

test("[+RX-INSTALL/launcher] an installed copy runs dist/cli.js and a checkout runs src/cli.ts, also through a link in node_modules; arguments and the exit code pass through", async () => {
  await inTemp((dir) => {
    const args = ["report", "a b", "", 'q"uote', "--x=1"];
    const installed = layout(join(dir, "node_modules", "reax"), ["dist", "src"]);
    const checkout = layout(join(dir, "checkout"), ["dist", "src"]);
    mkdirSync(join(dir, "other", "node_modules"), { recursive: true });
    symlinkSync(join(dir, "checkout"), join(dir, "other", "node_modules", "reax"), "junction");
    const linked = join(dir, "other", "node_modules", "reax", "bin", "reax.mjs");
    for (const [launcher, entry] of [
      [installed, "dist"],
      [checkout, "src"],
      [linked, "src"],
    ] as const) {
      const r = launch(launcher, args);
      assert.equal(r.code, 7, r.err);
      assert.deepEqual(JSON.parse(r.out), { entry, rest: args.slice(1) });
    }
  });
});

test("[+RX-INSTALL/launcher] the end of stdin reaches the cli, even after the launcher was killed; signals are forwarded and give 128+n (Linux and macOS)", async () => {
  await inTemp(async (dir) => {
    const launcher = layout(join(dir, "node_modules", "reax"), ["dist"]);
    const r = launch(launcher, ["read"], [], "12345");
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, "ready\nend after 5\n");

    // the cli holds the same stdout pipe, so the pipe ends only when the cli has ended too; Windows
    // may end the cli together with the launcher, before it can report the end of its stdin
    const killed = await started(launcher, "read");
    killed.child.kill("SIGKILL");
    await killed.exited;
    killed.child.stdin!.end();
    assert.match(await killed.ended, POSIX ? /^ready\nend after 0\n$/ : /^ready\r?\n(end after 0\r?\n)?$/);

    if (!POSIX) return;
    for (const [s, n] of [
      ["SIGINT", 2],
      ["SIGTERM", 15],
      ["SIGHUP", 1],
    ] as const) {
      const handled = await started(launcher, "handle");
      handled.child.kill(s);
      assert.equal(await handled.exited, 5);
      assert.equal(await handled.ended, `ready\n${s}\n`);
      const died = await started(launcher, "read");
      died.child.kill(s);
      assert.equal(await died.exited, 128 + n);
      assert.equal(await died.ended, "ready\n");
    }
  });
});

test("[+RX-INSTALL/launcher] --version prints the version alone; --help, -h and no arguments print the usage on stdout and exit 0; a wrong command prints it on stderr and exits 2", () => {
  const launcher = join(REAX, "bin", "reax.mjs");
  for (const a of ["--version", "-V"])
    assert.deepEqual(launch(launcher, [a]), { code: 0, out: `${PKG.version}\n`, err: "" });
  for (const a of [["--help"], ["-h"], []]) {
    const r = launch(launcher, a);
    assert.equal(r.code, 0);
    assert.match(r.out, /^usage: reax /);
    assert.equal(r.err, "");
  }
  const bad = launch(launcher, ["no-such-command"]);
  assert.equal(bad.code, 2);
  assert.equal(bad.out, "");
  assert.match(bad.err, /^usage: reax /);
});

test("[-RX-INSTALL/launcher] on a Node older than package.json's engines, or with its cli file missing, the launcher prints one line saying what to do and exits 1", async () => {
  await inTemp((dir) => {
    const installed = layout(join(dir, "node_modules", "reax"), ["dist"]);
    const min = /^>=(\d+)\.(\d+)$/.exec(PKG.engines.node)!;
    const [major, minor] = [Number(min[1]), Number(min[2])];
    const as = (v: string) => [
      "--import",
      `data:text/javascript,Object.defineProperty(process,"versions",{value:{...process.versions,node:"${v}"}})`,
    ];
    for (const v of [`${major - 2}.${minor + 9}.0`, `${major}.${minor - 1}.9`]) {
      const r = launch(installed, ["report"], as(v));
      assert.equal(r.code, 1);
      assert.equal(r.out, "");
      assert.match(r.err, /^[^\n]+\n$/);
      for (const part of [`Node ${major}.${minor} or newer`, `Node ${v} `, process.execPath, "https://nodejs.org/"])
        assert.ok(r.err.includes(part), `${part} in ${r.err}`);
    }
    for (const v of [`${major}.${minor}.0`, `${major + 1}.0.0`])
      assert.equal(launch(installed, ["report"], as(v)).code, 7);

    // an installed copy without dist/ must not fall back to its source, nor a checkout to its dist/
    for (const [launcher, file, advice] of [
      [layout(join(dir, "a", "node_modules", "reax"), ["src"]), "cli.js", /reinstall reax/],
      [layout(join(dir, "b"), ["dist"]), "cli.ts", /complete checkout/],
    ] as const) {
      const r = launch(launcher, ["report"]);
      assert.equal(r.code, 1);
      assert.equal(r.out, "");
      assert.match(r.err, /^[^\n]+\n$/);
      assert.ok(r.err.includes(file), r.err);
      assert.match(r.err, advice);
    }
  });
});

/** The rehearsal as a user runs it, with its temporary directory inside `tmp`. */
function rehearsal(tmp: string, ...args: string[]) {
  const r = spawnSync(
    process.execPath,
    [
      "--conditions=source",
      "--disable-warning=ExperimentalWarning",
      join(REAX, "scripts", "install-rehearsal.ts"),
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, TMPDIR: tmp, TEMP: tmp, TMP: tmp }, timeout: 280_000 },
  );
  assert.deepEqual(readdirSync(tmp), [], "the rehearsal removes its temporary directory");
  return { code: r.status, out: r.stdout, err: r.stderr };
}

test("[+RX-INSTALL/tarball] core and reax, built and packed, install into an empty project, and the installed reax answers as the source does", {
  timeout: 300_000,
}, async () => {
  await inTemp((dir) => {
    const r = rehearsal(dir);
    assert.equal(r.code, 0, r.err);
    assert.match(r.out, /^installed reax \S+ \(\d+ files\) works: /);
  });
});

test("[-RX-INSTALL/tarball] a reax tarball without dist/, or with files that should not ship, fails the rehearsal", {
  timeout: 300_000,
}, async () => {
  await inTemp((dir) => {
    const [pkg, tmp, home] = ["pkg", "tmp", "home"].map((d) => join(dir, d)) as [string, string, string];
    for (const d of [tmp, home, ...["bin", "src/sandbox", "skills/leanrea", "test"].map((s) => join(pkg, s))])
      mkdirSync(d, { recursive: true });
    for (const f of [
      "README.md",
      "bin/reax.mjs",
      "src/cli.ts",
      "src/sandbox/landlock.py",
      "skills/leanrea/SKILL.md",
      "skills/leanrea/LICENSE",
      "test/a.test.ts",
    ])
      writeFileSync(join(pkg, f), "x");
    const pack = (files: string[]) => {
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "reax", version: "0.0.0", files }));
      run(["npm", "pack", "--ignore-scripts", "--pack-destination", dir], pkg, cleanEnv(home));
      return join(dir, "reax-0.0.0.tgz");
    };
    let r = rehearsal(tmp, "--reax", pack(["bin", "dist", "src", "skills"]));
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /the reax tarball lacks dist\/cli\.js$/m);
    mkdirSync(join(pkg, "dist"));
    writeFileSync(join(pkg, "dist", "cli.js"), "x");
    r = rehearsal(tmp, "--reax", pack(["bin", "dist", "src", "skills", "test"]));
    assert.equal(r.code, 1, r.out);
    assert.match(r.err, /holds files it should not: test\/a\.test\.ts$/m);
  });
});
