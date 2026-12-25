// A reax daemon with one more operation, test.busy, for the test of a client that stops waiting. It holds
// the event loop, as indexing a large file does, until the workspace has a file `go`, or for 60 s.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { startDaemon } from "../../src/daemon/server.ts";
import { OPERATIONS, operation } from "../../src/ops/registry.ts";
import type { Operation } from "../../src/ops/types.ts";
import { reaxHome } from "../../src/pm/db.ts";

const busy: Operation = {
  ...OPERATIONS[0]!,
  name: "test.busy",
  input: { type: "object" },
  async run(ctx) {
    const never = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 3000 && !existsSync(join(ctx.workspace, "go")); i++) Atomics.wait(never, 0, 0, 20);
    return { data: {}, text: "done", coverage: "complete", limitations: [] };
  },
};

const resolveOperation = (name: string) => (name === busy.name ? busy : operation(name));
const { closed, close, ...ready } = await startDaemon({ home: reaxHome(), sched: { resolveOperation } });
process.stdout.write(`${JSON.stringify({ ready: true, ...ready })}\n`);
await closed;
