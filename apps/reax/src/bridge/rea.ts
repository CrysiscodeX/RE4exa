// The bridge to rea (npm package rea-agents, MIT, © 2026 morluto). rea runs as its own process and is
// spoken to over MCP on its stdin and stdout, so reax holds none of its code and every rea tool is
// reachable through two operations: rea.tools (find one, read its arguments) and rea.call (run it).
// One rea process per workspace is kept for the life of this process, because many rea tools work on
// the target an earlier call opened.
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { delimiter, dirname, isAbsolute, join } from "node:path";
import { CoreError } from "@re4exa/core/errors";
import { resolveInWorkspace } from "@re4exa/core/mcp/paths";
import { spawnProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import "../errors.ts";
import { reaxHome } from "../pm/db.ts";
import { engineEnv } from "./engines.ts";

export interface ReaTool {
  name: string;
  description: string;
  inputSchema: { properties?: Record<string, unknown>; required?: string[] };
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
}

const PACKAGE = join("node_modules", "rea-agents");
const START_MS = 30_000;
export const CALL_MS = 120_000;
/** A line of rea's answer longer than this ends the connection: nothing it sends is meant to be so long. */
const MAX_LINE = 256 * 1024 * 1024;
const REMEDIATION =
  "Run `npm install` in the reax checkout (rea-agents is an optional dependency), or set REAX_REA to the folder of an installed rea-agents package";

const unavailable = (reason: string) =>
  new CoreError("engine_unavailable", { engine: "rea", reason, remediation: REMEDIATION });

/** The folder of the installed rea-agents package: REAX_REA, or the nearest node_modules above this file. */
export function reaPackage(env = process.env): { dir: string; version: string; script: string } {
  let dir: string | undefined;
  if (env.REAX_REA) dir = env.REAX_REA;
  else
    for (let d = import.meta.dirname; ; d = dirname(d)) {
      if (existsSync(join(d, PACKAGE, "package.json"))) {
        dir = join(d, PACKAGE);
        break;
      }
      if (d === dirname(d)) break;
    }
  if (!dir) throw unavailable("rea-agents is not installed");
  let p: { name?: string; version?: string; bin?: Record<string, string> };
  try {
    p = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as typeof p;
  } catch (e) {
    throw unavailable(`${dir} holds no readable package.json: ${(e as Error).message}`);
  }
  if (p.name !== "rea-agents" || !p.bin?.rea) throw unavailable(`${dir} is not the rea-agents package`);
  return { dir, version: String(p.version), script: join(dir, p.bin.rea) };
}

/** What rea sees of the environment: where programs, languages and engines are, and its own settings.
 * Everything else stays out, API keys among it. */
const KEEP =
  /^(PATH|HOME|USER|LOGNAME|SHELL|LANG|TERM|TZ|DISPLAY|WAYLAND_DISPLAY|SystemRoot|SystemDrive|windir|ComSpec|PATHEXT|USERPROFILE|APPDATA|LOCALAPPDATA|ProgramFiles|ProgramData|NUMBER_OF_PROCESSORS|LC_.*|XDG_.*|JAVA_HOME|GHIDRA_INSTALL_DIR|ANDROID_HOME|ANDROID_SDK_ROOT|DOTNET_ROOT|(HTTPS?|NO)_PROXY|https?_proxy|no_proxy|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|REA_.*)$/i;

export function reaEnv(home: string, env = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (v !== undefined && KEEP.test(k)) out[k] = v;
  const tmp = join(home, "rea", "tmp");
  for (const k of ["TMPDIR", "TMP", "TEMP"]) out[k] = tmp;
  // the user's own setting for an engine comes before the installed one
  for (const [k, v] of Object.entries(engineEnv(home))) out[k] ||= v;
  // rea starts helpers with `node`: they must be this one
  const path = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  out[path] = [dirname(process.execPath), out[path]].filter(Boolean).join(delimiter);
  return out;
}

interface Pending {
  ok(v: unknown): void;
  fail(e: Error): void;
}

export class ReaSession {
  readonly version: string;
  readonly tools: Promise<ReaTool[]>;
  dead = false;
  #child: ReturnType<typeof spawnProcess>;
  #pending = new Map<number, Pending>();
  #next = 0;
  #parts: string[] = [];
  #held = 0;
  #stderr = "";
  #turn: Promise<unknown> = Promise.resolve();

  constructor(workspace: string, home: string) {
    const pkg = reaPackage();
    this.version = pkg.version;
    mkdirSync(join(home, "rea", "tmp"), { recursive: true, mode: 0o700 });
    this.#child = spawnProcess({
      program: process.execPath,
      args: [pkg.script, "mcp"],
      cwd: workspace,
      env: reaEnv(home),
      stdio: ["pipe", "pipe", "pipe"],
    });
    const { stdin, stdout, stderr } = this.#child;
    stdout!.setEncoding("utf8");
    stdout!.on("data", (s: string) => this.#read(s));
    stderr!.setEncoding("utf8");
    stderr!.on("data", (s: string) => {
      this.#stderr = (this.#stderr + s).slice(-2000);
    });
    stdin!.on("error", () => {}); // a closed rea is reported by its exit
    this.#child.on("error", (e: Error) => this.#end(e.message));
    this.#child.on("close", (code: number | null, signal: string | null) =>
      this.#end(`rea ended (${signal ?? `exit ${code}`})`),
    );
    this.#hold(false);
    this.tools = this.#start();
    this.tools.catch(() => {}); // each caller awaits it and gets the error
  }

  /** While a call runs, rea keeps this process alive; between calls it must not. */
  #hold(on: boolean): void {
    const streams = [this.#child.stdin, this.#child.stdout, this.#child.stderr] as unknown as Socket[];
    for (const h of [this.#child, ...streams]) on ? h.ref?.() : h.unref?.();
  }

  #end(why: string): void {
    if (this.dead) return;
    this.dead = true;
    const said = this.#stderr.trim();
    const e = new CoreError("engine_failed", { engine: "rea", why, ...(said ? { stderr: said } : {}) });
    for (const p of [...this.#pending.values()]) p.fail(e);
  }

  close(): void {
    this.#end("the connection was closed");
    this.#child.stdin?.end();
    this.#child.kill();
  }

  #read(s: string): void {
    let from = 0;
    for (let nl = s.indexOf("\n"); nl >= 0; nl = s.indexOf("\n", from)) {
      this.#parts.push(s.slice(from, nl));
      this.#message(this.#parts.join(""));
      this.#parts = [];
      this.#held = 0;
      from = nl + 1;
    }
    if (from < s.length) {
      this.#parts.push(s.slice(from));
      this.#held += s.length - from;
      if (this.#held > MAX_LINE) this.close();
    }
  }

  #message(line: string): void {
    let m: { id?: unknown; method?: unknown; result?: unknown; error?: { message?: string } };
    try {
      m = JSON.parse(line) as typeof m;
    } catch {
      return; // not protocol: rea's own log
    }
    if (typeof m !== "object" || m === null) return;
    if (m.method !== undefined) {
      // rea asks this client for something it does not offer (a request has an id, a notification none)
      if (m.id !== undefined) this.#send({ id: m.id, error: { code: -32601, message: "Method not found" } });
      return;
    }
    const p = this.#pending.get(m.id as number);
    if (!p) return;
    if (m.error) p.fail(new CoreError("engine_failed", { engine: "rea", why: String(m.error.message) }));
    else p.ok(m.result);
  }

  #send(m: object): void {
    this.#child.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", ...m })}\n`);
  }

  /** Run `work` after the work before it has ended. rea has one opened target, so opening a file and
   * asking about it must not be mixed with another call's. */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const mine = this.#turn.then(work);
    this.#turn = mine.catch(() => {});
    return mine;
  }

  request(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    signal?.throwIfAborted();
    if (this.dead) return Promise.reject(new CoreError("engine_failed", { engine: "rea", why: "rea has ended" }));
    const id = ++this.#next;
    return new Promise((resolve, reject) => {
      const done = (settle: () => void) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        this.#pending.delete(id);
        if (this.#pending.size === 0) this.#hold(false);
        settle();
      };
      const stop = (e: unknown) => {
        this.#send({ method: "notifications/cancelled", params: { requestId: id } });
        done(() => reject(e));
      };
      const onAbort = () => stop(signal!.reason);
      const timer = setTimeout(
        () =>
          stop(new CoreError("engine_timeout", { engine: "rea", why: `${method} took longer than ${timeoutMs} ms` })),
        timeoutMs,
      );
      signal?.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, { ok: (v) => done(() => resolve(v)), fail: (e) => done(() => reject(e)) });
      this.#hold(true);
      this.#send({ id, method, params });
    });
  }

  async #start(): Promise<ReaTool[]> {
    await this.request(
      "initialize",
      { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "reax", version: "0" } },
      START_MS,
    );
    this.#send({ method: "notifications/initialized" });
    const tools: ReaTool[] = [];
    let cursor: string | undefined;
    do {
      const r = (await this.request("tools/list", cursor ? { cursor } : {}, START_MS)) as {
        tools: ReaTool[];
        nextCursor?: string;
      };
      tools.push(...r.tools);
      cursor = r.nextCursor;
    } while (cursor && tools.length < 10_000);
    return tools;
  }
}

const sessions = new Map<string, ReaSession>();

/** The rea process for this workspace, started on first use and again after it ended. */
export function reaSession(workspace: string, home?: string): ReaSession {
  const h = reaxHome(home);
  const key = `${workspace}\0${h}`;
  let s = sessions.get(key);
  if (!s || s.dead) {
    s = new ReaSession(workspace, h);
    sessions.set(key, s);
  }
  return s;
}

export function closeReaSessions(): void {
  for (const s of sessions.values()) s.close();
  sessions.clear();
}

/** Arguments of rea's tools named like a path are files or folders on this machine: rea takes them
 * absolute, reax takes them relative to the workspace too, and refuses the ones outside it. These are
 * the exceptions, passed on as they are: a path on a phone or a build computer, inside an application or
 * a JEB project, the name of an archive's root, and a browser or program, which is rarely inside the
 * workspace. */
const PATH_ARG = /(^|_)(paths?|directory|roots?)$/;
const NOT_HERE = new Set(
  "device_path state_paths source_paths roots root unit_path parent_unit_path executable_path expected_server_path".split(
    " ",
  ),
);

export function reaPath(workspace: string, home: string, p: string): string {
  // what rea itself extracted is in its temporary folder, and may be opened next
  const own = join(home, "rea", "tmp");
  if (isAbsolute(p) && existsSync(own) && existsSync(p)) {
    try {
      return resolveInWorkspace(realpathSync(own), realpathSync(p)).abs;
    } catch {
      // not there: the workspace's rule decides
    }
  }
  return resolveInWorkspace(workspace, p, { mustExist: false }).abs;
}

export function reaArguments(workspace: string, home: string, args: Record<string, unknown>): Record<string, unknown> {
  const fix = (v: unknown): unknown =>
    typeof v === "string" ? reaPath(workspace, home, v) : Array.isArray(v) ? v.map(fix) : v;
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, PATH_ARG.test(k) && !NOT_HERE.has(k) ? fix(v) : v]),
  );
}

/** Keep an answer that is too long for one result: the path of the file it was written to. */
export function saveAnswer(home: string, name: string, text: string): string {
  const dir = join(home, "rea", "results");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${name}-${Date.now()}-${process.pid}.json`);
  writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  return file;
}
