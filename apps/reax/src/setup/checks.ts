// The checks of `reax doctor`: does reax work on this machine? Each one looks at the real thing (a
// sandboxed write, a `reax mcp` session) instead of guessing, and is bounded. They write only
// in the system's temporary directory, and remove what they wrote.
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { isCoreError } from "@re4exa/core/errors";
import { sanitizeUntrusted } from "@re4exa/core/policy/taint";
import { runProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import { LLVM_MIN_MAJOR, llvmCandidates, llvmRemediation, llvmVersion } from "../engines/llvm.ts";
import { firstFile } from "../engines/run.ts";
import { runSandboxed } from "../sandbox/index.ts";
import type { Env } from "./home.ts";
import type { JsonObject } from "./jsonedit.ts";

export interface Check {
  id: "node" | "sandbox" | "llvm" | "reax_home" | "mcp";
  /** "optional": missing, and no reax command needs it today. */
  status: "pass" | "fail" | "optional";
  found: string;
  /** One line on how to put it right; null when the check passed. */
  fix: string | null;
}

/** package.json's engines field. */
export const MIN_NODE = [24, 15] as const;
const RUN_MS = 8_000;
const MCP_MAX_BYTES = 1024 * 1024;
const EXCERPT_CHARS = 200;

const pass = (id: Check["id"], found: string): Check => ({ id, status: "pass", found, fix: null });
const fail = (id: Check["id"], found: string, fix: string): Check => ({ id, status: "fail", found, fix });
const optional = (id: Check["id"], found: string, fix: string): Check => ({ id, status: "optional", found, fix });

/** Text reax did not write, as one line that is safe to print. */
export const oneLine = (s: string) =>
  sanitizeUntrusted(s)
    .text.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")
    .trim();
const excerpt = (s: string) => oneLine(s).replace(/\s+/g, " ").slice(0, EXCERPT_CHARS);
/** ": " and the line of a child's stderr that says why it ended; nothing when stderr is empty. That
 * is the last line, except when Node ended on an uncaught error: then its version comes last, after
 * the error and its stack. */
const why = (stderr: string) => {
  const lines = stderr
    .split("\n")
    .map((l) => l.slice(0, 1000))
    .filter((l) => l.trim());
  let line = lines.at(-1) ?? "";
  if (/^Node\.js v\d/.test(line))
    line = lines.find((l) => /^(Uncaught )?[\w.]*(Error|Exception)\b[^:]*:/.test(l)) ?? lines.at(-2) ?? line;
  const s = excerpt(line);
  return s && `: ${s}`;
};
const message = (e: unknown) => excerpt(e instanceof Error ? e.message : String(e));

/** A command line to paste: arguments are quoted only when they need it. */
export function commandLine(argv: readonly string[], platform: NodeJS.Platform = process.platform): string {
  const quote = (a: string) => {
    if (platform === "win32") return /^[\w:\\./@+=-]+$/.test(a) ? a : `"${a}"`;
    return /^[\w:./@+=-]+$/.test(a) ? a : `'${a.replaceAll("'", "'\\''")}'`;
  };
  return argv.map(quote).join(" ");
}

export function checkNode(version: string): Check {
  const [major = 0, minor = 0] = version.split(".").map(Number);
  if (major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1])) return pass("node", `v${version}`);
  const need = MIN_NODE.join(".");
  return fail("node", `v${version} is too old`, `install Node ${need} or newer: https://nodejs.org/en/download`);
}

/** Tries to write each file named on its command line and prints what happened to each. */
const WRITER = `const w = (f) => { try { require("node:fs").writeFileSync(f, "x"); return "written"; } catch (e) { return e.code; } };
console.log(JSON.stringify(process.argv.slice(1).map(w)));`;

/** Fails only when the write outside was seen to succeed. Anything short of a seen refusal is
 * "optional", since no tool needs the sandbox today. `run` is a test seam. */
export async function checkSandbox(run = runSandboxed, signal?: AbortSignal): Promise<Check> {
  const off = (found: string) =>
    optional(
      "sandbox",
      found,
      "nothing to do now: engine tools stay off and the readers work; no reax tool needs the sandbox today",
    );
  let root: string | undefined;
  try {
    root = mkdtempSync(join(tmpdir(), "reax-doctor-"));
    const scratch = join(root, "scratch");
    mkdirSync(scratch);
    const inside = join(scratch, "inside");
    const outside = join(root, "outside");
    const r = await run(
      [process.execPath, "-e", WRITER, inside, outside],
      { scratch, network: false, required: true },
      { timeoutMs: RUN_MS, ...(signal ? { signal } : {}) },
    );
    if (existsSync(outside))
      return fail(
        "sandbox",
        "a write outside the allowed directory was not refused",
        "report this as a reax bug, with the output of `reax doctor --json`",
      );
    if (r.timedOut) return off(`could not be checked: no result in ${RUN_MS / 1000} s${why(r.stderr)}`);
    if (r.code !== 0) return off(`could not be checked: the test ended with ${r.code ?? r.signal}${why(r.stderr)}`);
    if (!existsSync(inside) || !/^\["written","(EPERM|EACCES)"\]\s*$/.test(r.stdout))
      return off(`could not be checked: the test reported ${excerpt(r.stdout) || "nothing"}`);
    return pass("sandbox", `${r.enforcement} refused a write outside the allowed directory`);
  } catch (e) {
    if (!isCoreError(e, "sandbox_unavailable")) return off(`could not be checked: ${message(e)}`);
    return off(
      `not available: ${process.platform === "win32" ? "reax has none on Windows" : excerpt(String(e.detail?.why))}`,
    );
  } finally {
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

export async function checkLlvm(env: Env, signal?: AbortSignal): Promise<Check> {
  const missing = (found: string) => optional("llvm", `${found}; no reax command uses it yet`, llvmRemediation());
  const bin = firstFile(llvmCandidates({ ...env }));
  if (!bin) return missing("not found");
  let scratch: string | undefined;
  try {
    scratch = mkdtempSync(join(tmpdir(), "reax-doctor-"));
    const policy = { scratch, network: false, required: false } as const;
    const r = await runSandboxed([bin.real, "--version"], policy, {
      timeoutMs: RUN_MS,
      ...(signal ? { signal } : {}),
    });
    const version = r.code === 0 ? llvmVersion(r.stdout) : null;
    if (!version) return missing(`${bin.real} did not report a version`);
    if (Number.parseInt(version, 10) < LLVM_MIN_MAJOR) return missing(`${bin.real} is version ${version}`);
    return pass("llvm", `${version} (${bin.real})`);
  } catch (e) {
    return missing(`${bin.real} did not run: ${message(e)}`);
  } finally {
    if (scratch) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Whether `home` is, or could be made as, a directory this user can write. Nothing is created. On
 * Windows access() does not look at the directory's ACL, so there only a wrong kind of file fails. */
export function checkReaxHome(home: string): Check {
  const bad = (found: string) => fail("reax_home", found, "make it a directory you can write, or set REAX_HOME to one");
  for (let p = home; ; p = dirname(p)) {
    try {
      // lstat, so a link to nothing counts as something in the way
      lstatSync(p);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code === "ENOENT" || code === "ENOTDIR") && dirname(p) !== p) continue;
      return bad(`${p} cannot be read (${code})`);
    }
    try {
      if (!statSync(p).isDirectory()) return bad(`${p} is not a directory`);
      accessSync(p, constants.W_OK | constants.X_OK);
    } catch (e) {
      return bad(`${p} is not a writable directory (${(e as NodeJS.ErrnoException).code})`);
    }
    return pass("reax_home", p === home ? home : `${home} (not there yet; reax makes it when needed)`);
  }
}

const MCP_INPUT = [
  {
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "reax-doctor", version: "1" } },
  },
  { method: "notifications/initialized" },
  { id: 2, method: "tools/list" },
]
  .map((m) => `${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`)
  .join("");

/** The number of tools in the two replies, or null when they are not reax's. */
function toolCount(stdout: string): number | null {
  try {
    const replies = stdout
      .trimEnd()
      .split("\n")
      .map((l) => JSON.parse(l));
    const name = replies.find((r) => r.id === 1).result.serverInfo.name;
    const { tools } = replies.find((r) => r.id === 2).result;
    return name === "reax" && Array.isArray(tools) && tools.length > 0 ? tools.length : null;
  } catch {
    return null;
  }
}

/** One session with the command `entry` holds: both requests, then the end of its input, at which
 * the server exits. At `timeoutMs`, or when `signal` aborts, its process tree is ended. */
export async function checkMcp(entry: JsonObject, env: Env, timeoutMs: number, signal?: AbortSignal): Promise<Check> {
  const argv = [String(entry.command), ...(entry.args as string[])];
  const bad = (found: string) =>
    fail(
      "mcp",
      found,
      `run this to see all it prints (Ctrl-C ends it), and reinstall reax if files are missing: ${commandLine(argv)}`,
    );
  try {
    const r = await runProcess({
      program: argv[0]!,
      args: argv.slice(1),
      env: { ...env },
      input: MCP_INPUT,
      timeoutMs,
      maxOutputBytes: MCP_MAX_BYTES,
      killOnOutputLimit: true,
      detached: process.platform !== "win32",
      terminationBarrier: true,
      ...(signal ? { signal } : {}),
    });
    if (r.timedOut) return bad(`did not answer and exit in ${Math.round(timeoutMs / 1000)} s${why(r.stderr)}`);
    if (r.outputTruncated) return bad(`printed more than ${MCP_MAX_BYTES} bytes`);
    if (r.code !== 0) return bad(`exited with ${r.code ?? r.signal}${why(r.stderr)}`);
    const n = toolCount(r.stdout);
    return n === null ? bad(`did not answer as reax's MCP server${why(r.stderr)}`) : pass("mcp", `${n} tools`);
  } catch (e) {
    return bad(`did not start: ${message(e)}`);
  }
}
