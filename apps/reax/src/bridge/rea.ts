// The bridge to rea (npm package rea-agents, MIT, © 2026 morluto). rea runs as its own process and is
// spoken to over MCP on its stdin and stdout, so reax holds none of its code and every rea tool is
// reachable through two operations: rea.tools (find one, read its arguments) and rea.call (run it).
// One rea process per workspace is kept, because many rea tools work on the target an earlier call
// opened; past MAX_SESSIONS the one unused for longest is ended.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import type { Socket } from "node:net";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CoreError } from "@re4exa/core/errors";
import { resolveInWorkspace } from "@re4exa/core/mcp/paths";
import { runProcess, spawnProcess } from "@re4exa/core/vendor/orca-process-host/run-process";
import "../errors.ts";
import { reaxHome } from "../pm/db.ts";
import { engineEnv } from "./engines.ts";

interface Schema {
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  pattern?: string;
  anyOf?: Schema[];
  oneOf?: Schema[];
  allOf?: Schema[];
}

export interface ReaTool {
  name: string;
  description: string;
  inputSchema: Schema;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean; openWorldHint?: boolean };
}

const PACKAGE = join("node_modules", "rea-agents");
const START_MS = 30_000;
export const CALL_MS = 120_000;
/** After a call that was stopped, rea must answer a ping within this time, or it is ended. */
const ALIVE_MS = 5000;
/** rea processes kept at a time; each holds about 200 MB. */
const MAX_SESSIONS = 4;
/** A line of rea's answer longer than this ends the connection: nothing it sends is meant to be so long. */
const MAX_LINE = 256 * 1024 * 1024;
const REMEDIATION =
  "Run `npm install` in the reax checkout (rea-agents is an optional dependency), or set REAX_REA to the folder of an installed rea-agents package. npm leaves it out without saying so when Node is not 24.22.1 or newer in the 24 line, or 26.12.1 or newer";

const unavailable = (reason: string) =>
  new CoreError("engine_unavailable", { engine: "rea", reason, remediation: REMEDIATION });

/** The folder of the installed rea-agents package: REAX_REA, or the nearest node_modules above this file. */
export function reaPackage(env = process.env): { dir: string; version: string; script: string } {
  let dir: string | undefined;
  if (env.REAX_REA) dir = resolve(env.REAX_REA);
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
  // rea does not start with an empty JAVA_HOME or setting of its own
  for (const [k, v] of Object.entries(env)) if (v && KEEP.test(k)) out[k] = v;
  const tmp = join(home, "rea", "tmp");
  for (const k of ["TMPDIR", "TMP", "TEMP"]) out[k] = tmp;
  // the user's own setting for an engine comes before the installed one
  for (const [k, v] of Object.entries(engineEnv(home))) out[k] ||= v;
  // rea starts helpers with `node`: they must be this one
  const path = Object.keys(out).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  out[path] = [dirname(process.execPath), out[path]].filter(Boolean).join(delimiter);
  return out;
}

/** Per reax home: what went wrong, or null. A failure is not kept, so the next call tries again. */
const prepared = new Map<string, Promise<string | null>>();
const PREPARE =
  "const m = await import(process.argv[1]); await m.prepareProcessOwnershipInspection(); process.exit(0);";

/** On a Mac rea builds a small helper with Apple's Swift compiler before it starts a program, and keeps it in the
 * user's cache folder. That can take over a minute, but for Kuna rea 7.2.0 counts it into the 10 seconds it gives
 * `kuna --version`, and throws an unfinished build away: Kuna would fail each time. So it is built before, by rea's
 * own function. It is built again after an update of macOS or the compiler. */
export function prepareKuna(home: string, platform: string = process.platform): Promise<string | null> {
  const env = reaEnv(home);
  if (platform !== "darwin" || !env.REA_KUNA_COMMAND) return Promise.resolve(null);
  let p = prepared.get(home);
  if (!p) {
    p = (async () => {
      const module = pathToFileURL(join(reaPackage().dir, "dist", "process", "ProcessOwnershipObservation.js")).href;
      mkdirSync(join(home, "rea", "tmp"), { recursive: true, mode: 0o700 });
      const args = ["--input-type=module", "-e", PREPARE, module];
      // rea itself stops the compiler after 120 seconds
      const r = await runProcess({ program: process.execPath, args, cwd: home, env, timeoutMs: 150_000 });
      if (r.code === 0) return null;
      return r.timedOut ? "it took more than 150 seconds" : r.stderr.slice(-1000).trim() || `exit ${r.code}`;
    })()
      .catch((e: Error) => e.message)
      .then((problem) => {
        if (problem !== null) prepared.delete(home);
        return problem;
      });
    prepared.set(home, p);
  }
  return p;
}

interface Pending {
  ok(v: unknown): void;
  fail(e: Error): void;
}

/** Sessions with a call running. A signal that ends reax must reach rea too: left alone, rea and a program it
 * started go on for up to 30 seconds. */
const waiting = new Set<ReaSession>();
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
function onSignal(signal: NodeJS.Signals): void {
  closeReaSessions(); // ends the calls, and with the last one this handler
  if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
}

export class ReaSession {
  readonly version: string;
  readonly tools: Promise<ReaTool[]>;
  dead = false;
  /** Operations that use this session now, the ones waiting for their turn included. */
  users = 0;
  /** The engines installed when rea was started: it looks for them once. */
  readonly engines: string;
  #child: ReturnType<typeof spawnProcess>;
  #pending = new Map<number, Pending>();
  #next = 0;
  #parts: string[] = [];
  #held = 0;
  #stderr = "";
  #turn: Promise<unknown> = Promise.resolve();
  #checking: Promise<void> | undefined;

  constructor(workspace: string, home: string) {
    const pkg = reaPackage();
    this.version = pkg.version;
    this.engines = JSON.stringify(engineEnv(home));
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
    const ended = (code: number | null, signal: string | null) => this.#end(`rea ended (${signal ?? `exit ${code}`})`);
    this.#child.on("close", ended);
    // "close" waits for every program that holds rea's output; give the last output a moment, no more
    this.#child.on("exit", (code: number | null, signal: string | null) => {
      if (!this.dead) setTimeout(ended, 500, code, signal);
    });
    this.#hold(false);
    this.tools = this.#start();
    // each caller awaits it and gets the error; the next call starts a new rea
    this.tools.catch(() => this.close("SIGKILL"));
  }

  /** While a call runs, rea keeps this process alive; between calls it must not. */
  #hold(on: boolean): void {
    const streams = [this.#child.stdin, this.#child.stdout, this.#child.stderr] as unknown as Socket[];
    for (const h of [this.#child, ...streams]) on ? h.ref?.() : h.unref?.();
    if (on) {
      if (waiting.size === 0) for (const s of SIGNALS) process.on(s, onSignal);
      waiting.add(this);
    } else if (waiting.delete(this) && waiting.size === 0) for (const s of SIGNALS) process.off(s, onSignal);
  }

  #end(why: string): void {
    if (this.dead) return;
    this.dead = true;
    const said = this.#stderr.trim();
    const e = new CoreError("engine_failed", { engine: "rea", why, ...(said ? { stderr: said } : {}) });
    for (const p of [...this.#pending.values()]) p.fail(e);
  }

  close(signal: NodeJS.Signals = "SIGTERM"): void {
    this.#end("the connection was closed");
    this.#child.stdin?.end();
    this.#child.kill(signal);
  }

  /** Whether rea still answers. One that is stuck reads no cancellation, and every later call would wait for it. */
  #check(): Promise<void> {
    const id = ++this.#next;
    return new Promise<void>((resolve) => {
      const settle = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
        if (this.#pending.size === 0) this.#hold(false);
        this.#checking = undefined;
        resolve();
      };
      const timer = setTimeout(() => {
        this.#end("rea stopped answering and was ended"); // settles this ping too
        this.#child.kill("SIGKILL");
      }, ALIVE_MS);
      this.#pending.set(id, { ok: settle, fail: settle });
      this.#hold(true);
      this.#send({ id, method: "ping" });
    });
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
  inTurn<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const mine = this.#turn.then(() => {
      signal?.throwIfAborted();
      return work();
    });
    const after = () => this.#checking;
    this.#turn = mine.then(after, after);
    if (!signal) return mine;
    // a call cancelled while it waits is answered now, not when its turn comes
    return new Promise<T>((resolve, reject) => {
      const stop = () => reject(signal.reason);
      signal.addEventListener("abort", stop, { once: true });
      mine.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    });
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
        if (!this.dead) this.#checking ??= this.#check();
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
  sessions.delete(key); // set again below: the map is in the order of last use
  if (s && s.users === 0 && s.engines !== JSON.stringify(engineEnv(h))) s.close(); // an engine was installed since
  if (!s || s.dead) {
    for (const [k, old] of sessions) {
      if (!old.dead && (old.users > 0 || sessions.size < MAX_SESSIONS)) continue;
      if (!old.dead) old.close();
      sessions.delete(k);
    }
    s = new ReaSession(workspace, h);
  }
  sessions.set(key, s);
  return s;
}

/** Use this workspace's rea; it is not ended for another workspace meanwhile. */
export async function withRea<T>(
  workspace: string,
  home: string | undefined,
  work: (s: ReaSession) => Promise<T>,
): Promise<T> {
  const s = reaSession(workspace, home);
  s.users++;
  try {
    return await work(s);
  } finally {
    s.users--;
  }
}

/** The same, one after the other; when rea has ended by the time a call's turn comes, a new one takes it. */
export function reaTurn<T>(
  workspace: string,
  home: string | undefined,
  signal: AbortSignal | undefined,
  work: (s: ReaSession) => Promise<T>,
): Promise<T> {
  return withRea(workspace, home, (s) =>
    s.inTurn(() => (s.dead ? reaTurn(workspace, home, signal, work) : work(s)), signal),
  );
}

export function closeReaSessions(): void {
  for (const s of new Set([...waiting, ...sessions.values()])) s.close();
  sessions.clear();
}

/** rea marks an argument that must be an absolute path on this machine with this pattern, at any depth. */
const ABSOLUTE = String.raw`^(?:[\x2f\\]|[A-Za-z]:[\x2f\\])[^\x00]*$`;
/** An argument of the tool itself that is named like this is one too, except for these: a path on a phone or a build
 * computer, inside an application or a JEB project, and the name of an archive's root. */
const PATH_ARG = /(^|_)(paths?|directory|roots?)$/;
const NOT_HERE = new Set("device_path state_paths source_paths root unit_path parent_unit_path".split(" "));
/** Programs to start, and a terminal: rarely inside the workspace, so an absolute one is passed on as it is. */
const PROGRAM = new Set("executable executable_path expected_server_path inferior_tty".split(" "));
/** Where rea writes: never into .git, whose hooks run later as the user. */
const WRITES = /^(output|save|snapshot)_/;

export function reaPath(workspace: string, home: string, p: string, write = false): string {
  // what rea itself extracted is in its temporary folder, and may be opened next
  const own = join(home, "rea", "tmp");
  if (isAbsolute(p) && existsSync(own) && existsSync(p)) {
    try {
      return resolveInWorkspace(realpathSync(own), realpathSync(p)).abs;
    } catch {
      // not there: the workspace's rule decides
    }
  }
  return resolveInWorkspace(workspace, p, write ? { write } : { mustExist: false }).abs;
}

/** The arguments with every path on this machine made absolute. rea takes them absolute, reax takes them
 * relative to the workspace too, and refuses the ones outside it. */
export function reaArguments(
  workspace: string,
  home: string,
  tool: Pick<ReaTool, "name" | "inputSchema">,
  args: Record<string, unknown>,
): Record<string, unknown> {
  const flat = (s: Schema): Schema[] => [s, ...[s.anyOf, s.oneOf, s.allOf].flatMap((x) => x ?? []).flatMap(flat)];
  const fix = (v: unknown, schemas: Schema[], key: string, top: boolean): unknown => {
    const all = schemas.flatMap(flat);
    if (typeof v === "string") {
      const marked = all.some((s) => s.pattern === ABSOLUTE);
      if (!marked && !(top && PATH_ARG.test(key) && !NOT_HERE.has(key))) return v;
      if (PROGRAM.has(key) && isAbsolute(v)) return v;
      const write = top && (WRITES.test(key) || (/^(path|directory)$/.test(key) && tool.name.startsWith("export_")));
      return reaPath(workspace, home, v, write);
    }
    if (Array.isArray(v))
      return v.map((x) =>
        fix(
          x,
          all.flatMap((s) => s.items ?? []),
          key,
          top,
        ),
      );
    if (typeof v !== "object" || v === null) return v;
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [
        k,
        fix(
          x,
          all.flatMap((s) => (s.properties && Object.hasOwn(s.properties, k) ? s.properties[k]! : [])),
          k,
          false,
        ),
      ]),
    );
  };
  const of = tool.inputSchema.properties ?? {};
  return Object.fromEntries(
    Object.entries(args).map(([k, v]) => [k, fix(v, Object.hasOwn(of, k) ? [of[k]!] : [], k, true)]),
  );
}

/** Keep an answer that is too long for one result: the path of the file it was written to. */
export function saveAnswer(home: string, name: string, text: string): string {
  const dir = join(home, "rea", "results");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${name}-${Date.now()}-${randomBytes(4).toString("hex")}.json`);
  writeFileSync(file, text, { mode: 0o600, flag: "wx" });
  return file;
}
