// `reax mcp`: the MCP server on stdin and stdout, one JSON-RPC message per line. Only tool calls
// are queued, and they run one at a time in order; every other message is answered as it is read.
// SIGINT and SIGTERM have no handler here: an operation is mostly synchronous, so a handler would
// wait for it, while the default action ends the process at once. (A call to rea is waited for and can take
// long: src/bridge/rea.ts handles signals while one runs.)
import { isUtf8 } from "node:buffer";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setImmediate as turn } from "node:timers/promises";
import { createServer, ERR, type Reply, rpcError, type ServerOptions, type ToolCall } from "./server.ts";

/** The longest line, in bytes. A longer one is dropped as it arrives. */
export const LINE_MAX = 1024 * 1024;
/** Calls still unanswered this long after stdin ended are cancelled: a client that is gone cannot do it. */
export const DRAIN_MS = 30_000;
/** The most messages in one JSON-RPC batch. */
export const BATCH_MAX = 32;
/** The most tool calls that wait behind the running message; past it, stdin is not read. */
export const WAITING_MAX = 64;

export interface StdioOptions extends ServerOptions {
  input: Readable;
  output: Writable;
  /** Test seam: DRAIN_MS. */
  drainMs?: number;
}

interface Task {
  call: ToolCall;
  abort: AbortController;
}

/** One message or batch with at least one tool call. */
interface Job {
  batch: boolean;
  steps: (Reply | Task)[];
  tasks: number;
}

/** False as well when the path cannot be examined (too long, a link loop, no permission). */
function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** --workspace, else $CLAUDE_PROJECT_DIR when it is a directory, else the current directory; null
 * when --workspace is not a directory. */
export function workspaceDir(option: string | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (option !== undefined) return isDir(option) ? resolve(option) : null;
  const project = env.CLAUDE_PROJECT_DIR;
  return resolve(project && isDir(project) ? project : ".");
}

/** Serve until stdin ends and everything read from it is answered, or stdout is closed. */
export function serveStdio(o: StdioOptions): Promise<void> {
  // the client may close stderr and go on: a log line that cannot be written is dropped
  if (process.stderr.listenerCount("error") === 0) process.stderr.on("error", () => undefined);
  const server = createServer(o);
  const line = Buffer.allocUnsafe(LINE_MAX);
  let used = 0;
  let over = false;
  let unread: Buffer = Buffer.alloc(0);
  let ended = false;
  let closed = false;
  let full = false; // stdout asked to wait for "drain"
  let busy = false;
  let held: Job | null = null; // read, but there is no room for it yet
  let waiting = 0;
  const queue: Job[] = [];
  const live = new Set<Task>();

  return new Promise((done) => {
    function send(reply: Reply | Reply[]): void {
      if (!closed && !o.output.write(`${JSON.stringify(reply)}\n`)) full = true;
    }

    function enqueue(job: Job): void {
      if (waiting + job.tasks > WAITING_MAX) {
        held = job;
        return;
      }
      waiting += job.tasks;
      queue.push(job);
      void work();
    }

    async function work(): Promise<void> {
      if (busy) return;
      busy = true;
      while (!closed && !full) {
        const job = queue.shift();
        if (!job) break;
        waiting -= job.tasks;
        pump(); // there is room to read again
        const replies: Reply[] = [];
        for (const step of job.steps) {
          if (!("call" in step)) {
            replies.push(step);
            continue;
          }
          // two turns of the event loop, so at least one whole poll for input (a cancellation)
          await turn();
          await turn();
          const r = step.abort.signal.aborted ? null : await server.call(step.call, step.abort.signal);
          live.delete(step);
          if (r) replies.push(r);
        }
        if (replies.length) send(job.batch ? replies : replies[0]!);
      }
      busy = false;
      finish();
    }

    function message(msg: unknown): void {
      const batch = Array.isArray(msg);
      if (batch && (msg.length === 0 || msg.length > BATCH_MAX)) {
        send(rpcError(null, ERR.invalidRequest, `Invalid Request: a batch holds 1 to ${BATCH_MAX} messages`));
        return;
      }
      const steps: Job["steps"] = [];
      let tasks = 0;
      for (const m of batch ? msg : [msg]) {
        const s = server.open(m);
        if (s === null) continue;
        if ("cancel" in s) {
          for (const t of live) if (t.call.id === s.cancel) t.abort.abort();
        } else if ("call" in s) {
          const t = { call: s.call, abort: new AbortController() };
          live.add(t);
          steps.push(t);
          tasks++;
        } else steps.push(s.reply);
      }
      if (tasks) enqueue({ batch, steps, tasks });
      else if (steps.length) send(batch ? (steps as Reply[]) : (steps[0] as Reply));
    }

    function endLine(): void {
      const bytes = line.subarray(0, used);
      const tooLong = over;
      used = 0;
      over = false;
      if (tooLong) {
        send(rpcError(null, ERR.invalidRequest, `Invalid Request: a line holds at most ${LINE_MAX} bytes`));
        return;
      }
      let msg: unknown;
      try {
        if (!isUtf8(bytes)) throw new Error("not UTF-8");
        const text = bytes.toString("utf8");
        if (text.trim() === "") return;
        msg = JSON.parse(text);
      } catch {
        send(rpcError(null, ERR.parse, "Parse error"));
        return;
      }
      message(msg);
    }

    /** Take lines from what was read, until it is used up or there is no room for more. */
    function pump(): void {
      if (held && waiting + held.tasks <= WAITING_MAX) {
        const job = held;
        held = null;
        enqueue(job);
      }
      while (unread.length && !held && !full && !closed) {
        const nl = unread.indexOf(0x0a);
        const part = nl < 0 ? unread : unread.subarray(0, nl);
        unread = unread.subarray(nl < 0 ? unread.length : nl + 1);
        if (over || used + part.length > LINE_MAX) over = true;
        else used += part.copy(line, used);
        if (nl >= 0) endLine();
      }
      // the last line may have no newline
      if (ended && !unread.length && !held && !full && (used || over)) endLine();
      if (unread.length || held || full) o.input.pause();
      else o.input.resume();
      finish();
    }

    function finish(): void {
      if (ended && !busy && !queue.length && !held && !full && !unread.length && !used && !over) done();
    }

    function end(): void {
      ended = true;
      setTimeout(() => {
        for (const t of live) t.abort.abort();
      }, o.drainMs ?? DRAIN_MS).unref();
      pump();
    }

    o.output.on("drain", () => {
      full = false;
      pump();
      void work();
    });
    // the client is gone: stop reading and let the process end
    o.output.on("error", (e: Error) => {
      if (!closed) o.log(`reax mcp: stdout closed: ${e.message}`);
      closed = true;
      for (const t of live) t.abort.abort();
      o.input.destroy();
      done();
    });
    o.input.on("data", (chunk: Buffer) => {
      unread = unread.length ? Buffer.concat([unread, chunk]) : chunk;
      pump();
    });
    o.input.on("end", end);
    o.input.on("error", (e) => {
      if (closed) return;
      o.log(`reax mcp: stdin: ${e.message}`);
      end();
    });
  });
}
