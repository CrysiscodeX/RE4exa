// Install rehearsal: build core and reax, pack both, check what reax's tarball holds, install the two
// tarballs into an empty project (offline and without rea, their only other dependency and an optional one) and run the installed
// `reax` against the same commands run from source. Everything it makes is in one temporary
// directory, removed at the end, except the packages' git-ignored dist/.
//   node --conditions=source scripts/install-rehearsal.ts [--reax <tarball>]
// --reax rehearses that tarball instead of building and packing reax.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { prependPath, spawnFor } from "../src/bench/backends/proc.ts";

const REAX = join(import.meta.dirname, "..");
const CORE = join(REAX, "..", "..", "packages", "core");
const WIN = process.platform === "win32";
const FIXTURE = "hello-x86_64-linux-musl-s";
const STEP_MS = 180_000;

const REQUIRED = [
  "package.json",
  "README.md",
  "bin/reax.mjs",
  "dist/cli.js",
  "src/cli.ts",
  "src/sandbox/landlock.py",
  "skills/leanrea/SKILL.md",
  "skills/leanrea/LICENSE",
];
/** Everything the tarball may hold; the benchmark harness is in src/ but is not shipped. */
const ALLOWED = /^(package\.json$|README\.md$|bin\/|skills\/|dist\/(?!bench\/)|src\/(?!bench\/))/;

/** The environment of every command: this Node first on PATH, a temporary home, and nothing that an
 * outer `npm run` or `--conditions=source` left behind. */
export function cleanEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^(npm_|NODE_)/i.test(k)) env[k] = v;
  return prependPath(
    {
      ...env,
      HOME: home,
      USERPROFILE: home,
      REAX_HOME: join(home, "reax-home"),
      npm_config_cache: join(home, "npm-cache"),
      npm_config_update_notifier: "false",
      // npm keeps a compile cache in the system's temporary directory otherwise
      NODE_DISABLE_COMPILE_CACHE: "1",
    },
    dirname(process.execPath),
  );
}

export function run(argv: string[], cwd: string, env: NodeJS.ProcessEnv, input = ""): string {
  const s = spawnFor(argv, env, cwd);
  const { detached: _detached, ...options } = s.options;
  const r = spawnSync(s.file, [...s.args], {
    ...options,
    encoding: "utf8",
    input,
    timeout: STEP_MS,
    maxBuffer: 1 << 26,
  });
  if (r.status !== 0)
    throw new Error(
      `${argv.join(" ")} failed (${r.error?.message ?? `exit ${r.status ?? r.signal}`}):\n${r.stdout}\n${r.stderr}`,
    );
  return r.stdout;
}

/** npm's own list of a tarball's files. */
function tarballFiles(tgz: string, cwd: string, env: NodeJS.ProcessEnv): string[] {
  const listed = JSON.parse(run(["npm", "pack", tgz, "--dry-run", "--json"], cwd, env)) as object;
  const [pkg] = Object.values(listed) as { files: { path: string }[] }[];
  return pkg!.files.map((f) => f.path);
}

function checkFiles(files: string[]): void {
  const missing = REQUIRED.filter((f) => !files.includes(f));
  if (missing.length) throw new Error(`the reax tarball lacks ${missing.join(", ")}`);
  const extra = files.filter((f) => !ALLOWED.test(f));
  if (extra.length) throw new Error(`the reax tarball holds files it should not: ${extra.slice(0, 10).join(", ")}`);
}

function buildAndPack(dir: string, to: string, env: NodeJS.ProcessEnv): string {
  run([process.execPath, "--disable-warning=ExperimentalWarning", join(dir, "scripts", "build.ts")], dir, env);
  // the build above is what prepack runs; without scripts npm prints only the JSON
  const out = run(["npm", "pack", "--ignore-scripts", "--json", "--pack-destination", to], dir, env);
  const [pkg] = Object.values(JSON.parse(out) as object) as { filename: string }[];
  return join(to, pkg!.filename);
}

/** One `reax mcp` session over pipes: the three requests, then end of input. */
function mcpSession(argv: string[], cwd: string, env: NodeJS.ProcessEnv, tool: string, args: object) {
  const messages = [
    {
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "reax-rehearsal", version: "1" },
      },
    },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: tool, arguments: args } },
  ];
  const input = messages.map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`).join("");
  const replies = run([...argv, "mcp", "--workspace", cwd], cwd, env, input)
    .trimEnd()
    .split("\n")
    .map((l) => JSON.parse(l) as { id: number; result?: Record<string, unknown> });
  const result = (id: number) => {
    const r = replies.find((m) => m.id === id)?.result;
    if (!r) throw new Error(`reax mcp gave no result for request ${id}: ${JSON.stringify(replies).slice(0, 2000)}`);
    return r;
  };
  const called = result(3) as { isError?: boolean; content: { text: string }[] };
  const text = called.content[0]!.text;
  if (called.isError) throw new Error(`reax mcp: ${tool} failed: ${text}`);
  return {
    version: (result(1) as { serverInfo: { version: string } }).serverInfo.version,
    tools: (result(2) as { tools: { name: string }[] }).tools.map((t) => t.name),
    // the result object; the lines around it (envelope tags, coverage) hold no braces
    body: JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1)) as Record<string, unknown>,
  };
}

function rehearse(tmp: string, given: string | undefined): string {
  const home = join(tmp, "home");
  const packed = join(tmp, "packed");
  const project = join(tmp, "project");
  for (const d of [home, packed, project]) mkdirSync(d);
  const env = cleanEnv(home);

  const reaxTgz = given ?? buildAndPack(REAX, packed, env);
  const files = tarballFiles(reaxTgz, tmp, env);
  checkFiles(files);
  const coreTgz = buildAndPack(CORE, packed, env);

  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "rehearsal", version: "0.0.0", private: true }));
  run(
    ["npm", "install", "--offline", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", coreTgz, reaxTgz],
    project,
    env,
  );
  copyFileSync(join(REAX, "fixtures", "bin", FIXTURE), join(project, FIXTURE));

  const installed = [join(project, "node_modules", ".bin", WIN ? "reax.cmd" : "reax")];
  const source = [process.execPath, join(REAX, "bin", "reax.mjs")];

  const { version } = JSON.parse(readFileSync(join(REAX, "package.json"), "utf8")) as { version: string };
  assert.equal(run([...installed, "--version"], project, env), `${version}\n`, "reax --version");
  assert.equal(run([...installed, "--llms"], project, env), run([...source, "--llms"], project, env), "reax --llms");
  const results: Record<string, string> = {};
  for (const op of ["identify.file", "inventory.native"]) {
    const argv = ["op", op, `path=${FIXTURE}`, "--format", "json"];
    results[op] = run([...installed, ...argv], project, env);
    assert.equal(results[op], run([...source, ...argv], project, env), `reax op ${op}, installed and from source`);
  }

  assert.equal(
    run([...installed, "op", "guide.read"], project, env),
    run([...source, "op", "guide.read"], project, env),
    "reax op guide.read, installed and from source",
  );
  // rea is too large to install here: the installed reax uses the repository's
  const rea = join(REAX, "..", "..", "node_modules", "rea-agents");
  const withRea = existsSync(rea);
  if (withRea) {
    const found = run([...installed, "op", "rea.tools", "query=sqlite database"], project, { ...env, REAX_REA: rea });
    assert.match(found, /inspect_sqlite_database/, "reax op rea.tools");
  }

  // Linux's sandbox helper is not JavaScript, so the build does not put it in dist/
  const probe = 'import { helperPath } from "reax/sandbox/linux"; process.stdout.write(String(helperPath()));';
  const helper = run([process.execPath, "--input-type=module", "-e", probe], project, env);
  assert.ok(
    helper.startsWith(join(realpathSync(project), "node_modules", "reax") + sep),
    `the installed reax finds landlock.py at ${helper}`,
  );

  const mcp = mcpSession(installed, project, env, "inventory_native", { path: FIXTURE });
  assert.equal(mcp.version, version, "the version reax mcp reports");
  const names = run([...source, "op", "--list"], project, env)
    .trimEnd()
    .split("\n");
  assert.deepEqual(mcp.tools.sort(), names.map((l) => l.split("\t")[0]!.replaceAll(".", "_")).sort(), "tools/list");
  const { operation, coverage, limitations, data } = JSON.parse(results["inventory.native"]!) as typeof mcp.body;
  assert.deepEqual(mcp.body, { operation, coverage, limitations, data }, "tools/call and reax op");

  return `installed reax ${version} (${files.length} files) works: --version, --llms, op identify.file, op inventory.native, op guide.read, ${withRea ? "op rea.tools" : "(rea is not here: op rea.tools not run)"}, mcp with ${mcp.tools.length} tools`;
}

if (import.meta.main) {
  const i = process.argv.indexOf("--reax");
  const given = i > 0 ? resolve(process.argv[i + 1]!) : undefined;
  const t0 = Date.now();
  // the space in the name is deliberate: paths with spaces must work
  const tmp = mkdtempSync(join(tmpdir(), "reax rehearsal "));
  // core's build copies this file beside its package.json
  const notices = join(CORE, "THIRD_PARTY_NOTICES");
  const hadNotices = existsSync(notices);
  try {
    console.log(`${rehearse(tmp, given)} (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  } catch (e) {
    console.error(`install rehearsal failed: ${(e as Error).message}`);
    process.exitCode = 1;
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (!hadNotices) rmSync(notices, { force: true });
  }
}
