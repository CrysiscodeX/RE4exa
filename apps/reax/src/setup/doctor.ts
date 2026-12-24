// reax doctor: whether reax works on this machine (checks.ts), and whether Claude Code has its
// entry. It creates nothing in the home or the reax home.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { reaxHome } from "../pm/db.ts";
import { type runSandboxed, sandboxBackend } from "../sandbox/index.ts";
import {
  type Check,
  checkLlvm,
  checkMcp,
  checkNode,
  checkReaxHome,
  checkSandbox,
  commandLine,
  oneLine,
} from "./checks.ts";
import { defaultEntry, inspect } from "./claude-code.ts";
import { type Env, homeFrom } from "./home.ts";
import type { JsonObject, MalformedReason } from "./jsonedit.ts";

/** The mcp check's limit; ending a process tree that ignores SIGTERM comes on top. */
const MCP_MS = 10_000;
/** The mcp check's limit counted from doctor's start, for when finding the sandbox was slow. */
const MCP_BY_MS = 14_000;

export function reaxVersion(): string {
  const pkg = JSON.parse(readFileSync(join(import.meta.dirname, "..", "..", "package.json"), "utf8")) as {
    version: string;
  };
  return pkg.version;
}

export interface DoctorOptions {
  /** Test seams: the entry to start and compare with, Node's version, and the sandbox. */
  entry?: JsonObject;
  nodeVersion?: string;
  run?: typeof runSandboxed;
  /** Ends the checks' processes early; the report is then of no use. */
  signal?: AbortSignal;
}

/** What Claude Code's configuration says: information, never a failed check. */
export type ClientReport = ReturnType<typeof inspect> & {
  /** The command that registers reax, when it is not registered. */
  register?: string;
};

export interface DoctorReport {
  reax_version: string;
  /** false when a check has status "fail" */
  ok: boolean;
  checks: Check[];
  clients: ClientReport[];
}

function client(env: Env, entry: JsonObject): ClientReport {
  let c = inspect(env, entry);
  // `claude mcp add` writes the same entry with an empty env
  if (c.state === "configured_differently") c = inspect(env, { ...entry, env: {} });
  if (c.state !== "absent" && c.state !== "not_configured") return c;
  const argv = [String(entry.command), ...(entry.args as string[])];
  return { ...c, register: `claude mcp add --scope user reax -- ${commandLine(argv)}` };
}

export async function doctor(env: Env, o: DoctorOptions = {}): Promise<DoctorReport> {
  const home = reaxHome(env.REAX_HOME || join(homeFrom(env), ".reax"));
  const entry = o.entry ?? defaultEntry(env);
  const clients = [client(env, entry)];
  const start = Date.now();
  // finding the backend blocks this process, so it comes before the checks that have a time limit
  sandboxBackend();
  const mcpMs = Math.min(MCP_MS, MCP_BY_MS - (Date.now() - start));
  // core's timers do not keep the process alive, so this one does until every check has settled
  const hold = setInterval(() => {}, 1000);
  try {
    const checks = await Promise.all([
      checkNode(o.nodeVersion ?? process.versions.node),
      checkSandbox(o.run, o.signal),
      checkLlvm(env, o.signal),
      checkReaxHome(home),
      checkMcp(entry, env, mcpMs, o.signal),
    ]);
    return { reax_version: reaxVersion(), ok: checks.every((c) => c.status !== "fail"), checks, clients };
  } finally {
    clearInterval(hold);
  }
}

const LABEL = { pass: "PASS", fail: "FAIL", optional: "OPT " } as const;

const AGAIN = "then run `reax doctor` again";
const ASK = "reax setup will not edit it; `claude mcp get reax` says whether Claude Code has reax";
/** What is wrong with a configuration file reax does not use, and what to do. */
const MALFORMED: Record<MalformedReason, [what: string, next: string]> = {
  syntax: ["is not plain JSON", `correct it (a comment, a trailing comma or a byte-order mark also counts), ${AGAIN}`],
  duplicate_key: ["has the same key twice in one object", `remove one of the two, ${AGAIN}`],
  number_precision: ["holds a number that reax could not write back exactly", ASK],
  not_object: ["does not hold a JSON object", `correct it, ${AGAIN}`],
  servers_not_object: ["has an mcpServers that is not an object", `correct it, ${AGAIN}`],
  too_large: ["is over 16 MiB", ASK],
  symlink: ["is a symbolic link, which reax does not follow", ASK],
  not_file: ["is not a regular file", `move it away, ${AGAIN}`],
};

/** What the client's file says, and the next step when there is one. */
function clientText(c: ClientReport): [text: string, next?: string] {
  if (c.register) return [`no reax entry in ${c.path}`, `to register it: ${c.register}`];
  if (c.state === "configured") return [`reax is registered in ${c.path}`];
  if (c.state === "unreadable")
    return [
      `${c.path} cannot be read (${"errno" in c ? c.errno : ""})`,
      `next: make sure you can open the file and its directory, ${AGAIN}`,
    ];
  if ("reason" in c && c.reason) {
    const [what, next] = MALFORMED[c.reason];
    return [`${c.path} ${what}`, `next: ${next}`];
  }
  return [`${c.path} has a reax entry that is not the one for this reax`, "next: see it with `claude mcp get reax`"];
}

/** The report for a person: a line per check, what to do under it, and a summary. */
export function doctorText(r: DoctorReport): string {
  const row = (label: string, id: string, text: string) => `${label}  ${id.padEnd(11)}  ${text}`;
  const lines: string[] = [];
  for (const c of r.checks) {
    lines.push(row(LABEL[c.status], c.id, c.found));
    if (c.fix) lines.push(`      ${c.status === "fail" ? "fix" : "note"}: ${c.fix}`);
  }
  for (const c of r.clients) {
    const [text, next] = clientText(c);
    lines.push(row("INFO", c.client, text));
    if (next) lines.push(`      ${next}`);
  }
  const failed = r.checks.filter((c) => c.status === "fail").map((c) => c.id);
  lines.push(
    r.ok ? `reax ${r.reax_version} works on this machine` : `reax ${r.reax_version}: failed: ${failed.join(", ")}`,
  );
  // the lines quote paths, so none may hold a line break or a control character
  return lines.map((l) => l.slice(0, l.search(/\S/)) + oneLine(l)).join("\n");
}
