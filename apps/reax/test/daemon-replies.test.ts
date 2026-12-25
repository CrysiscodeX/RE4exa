// How large a frame between the daemon and its client may be: a reply holds the largest result that the budget
// allows, and `reax daemon run` prints it as `reax op` does; a larger reply is an error that says so, on either
// side; a request stays within 64 KiB. The bytes are counted here, on frames that the raw client of
// fixtures/daemon-wire.ts sends and reads, or that its stub daemon writes.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { daemonCall, daemonSession } from "../src/daemon/client.ts";
import { MAX_REPLY, MAX_REQUEST } from "../src/daemon/protocol.ts";
import { startDaemon } from "../src/daemon/server.ts";
import { operation, TEXT_CAP } from "../src/ops/registry.ts";
import type { OpResult } from "../src/ops/types.ts";
import { SCHED_LIMITS, type SchedLimits } from "../src/sched/scheduler.ts";
import {
  authed,
  type Box,
  cli,
  failCode,
  ok,
  reap,
  serve,
  shutdown,
  stubDaemon,
  survivors,
  tempBox,
} from "./fixtures/daemon-wire.ts";

const LIMIT = { timeout: 120_000 };

after(async () => assert.deepEqual(await survivors(), []));

test(
  "[+RX-SCH/protocol] reax daemon run prints a result over 64 KiB, and one near the 512 KiB budget, as reax op does",
  LIMIT,
  async () => {
    const box = tempBox();
    const c = serve(box);
    try {
      assert.ok(await c.ready, c.err());
      for (const [chars, least] of [
        [150, 64 * 1024],
        [460, 500 * 1024],
      ] as const) {
        const strings = Array.from({ length: 1000 }, (_, i) => `${i}-`.padEnd(chars, "s"));
        writeFileSync(join(box.root, "a.txt"), strings.join("\0"));
        const args = ["read.strings", "path=a.txt", "limit=1000", "--workspace", box.root, "--format", "json"];
        const op = await cli(box, "op", ...args);
        assert.equal(op.code, 0, op.err);
        const texts = (JSON.parse(op.out) as { data: { items: { text: string }[] } }).data.items.map((x) => x.text);
        assert.deepEqual(texts, strings);
        assert.ok(op.out.length > least && op.out.length < SCHED_LIMITS.resultBudget, `${op.out.length} bytes`);
        assert.deepEqual(await cli(box, "daemon", "run", ...args), op);
      }
      assert.equal(await shutdown(box, c), 0);
    } finally {
      await reap(c);
      box.done();
    }
  },
);

/** Calls `body` with the home of an in-process daemon whose one operation gives the result that `make` returns for
 * its argument n. */
async function giving(
  make: (n: number) => Partial<OpResult>,
  limits: Partial<SchedLimits>,
  body: (box: Box) => Promise<void>,
): Promise<void> {
  const box = tempBox();
  const op = {
    ...operation("identify.file"),
    input: { type: "object" as const, properties: { n: { type: "integer" as const } } },
    run: async (_: unknown, args: Record<string, unknown>) =>
      ({ text: "", coverage: "complete", limitations: [], ...make(Number(args.n)) }) as OpResult,
  };
  const h = await startDaemon({ home: box.home, sched: { limits, resolveOperation: () => op } });
  try {
    await body(box);
  } finally {
    await h.close();
    box.done();
  }
}

test(
  "[+RX-SCH/protocol] the client reads the largest result that the budget and the text's cap allow",
  LIMIT,
  async () => {
    // each of these characters takes 6 bytes in JSON; the empty list of limitations takes 2, the quotes of data 2
    const make = (n: number) => ({ data: "x".repeat(n), text: "\u0001".repeat(2 * TEXT_CAP) });
    await giving(make, {}, async (box) => {
      const s = await daemonSession(box.home);
      const result = async (n: number) => {
        const { job } = (await s.call("job.submit", { operation: "x", args: { n }, workspace: box.root })) as {
          job: string;
        };
        await s.call("job.wait", { job });
        return (await s.call("job.result", { job })) as { result: OpResult };
      };
      const most = SCHED_LIMITS.resultBudget - 4;
      const r = await result(most);
      assert.equal(r.result.data, "x".repeat(most));
      assert.ok(r.result.text.startsWith("\u0001".repeat(TEXT_CAP)));
      const bytes = Buffer.byteLength(JSON.stringify({ id: Number.MAX_SAFE_INTEGER, ok: true, result: r }));
      assert.ok(bytes > SCHED_LIMITS.resultBudget + 6 * TEXT_CAP && bytes < MAX_REPLY, `${bytes} bytes`);
      await assert.rejects(result(most + 1), { code: "result_too_large" });
      s.close();
    });
  },
);

test(
  "[-RX-SCH/protocol] a reply over the limit is the error result_too_large and the connection stays open; a request over 64 KiB is refused",
  LIMIT,
  async () => {
    // more than any result that a daemon of `reax serve` gives
    await giving(
      (n) => ({ data: "x".repeat(n) }),
      { resultBudget: 2 * MAX_REPLY },
      async (box) => {
        const raw = await authed(box);
        const reply = async (n: number) => {
          const args = { operation: "x", args: { n }, workspace: box.root };
          const { job } = ok<{ job: string }>(await raw.job("job.submit", args));
          await raw.job("job.wait", { job });
          return raw.job("job.result", { job });
        };
        const room = MAX_REPLY - Buffer.byteLength(JSON.stringify(await reply(0)));
        const whole = await reply(room);
        assert.deepEqual([Buffer.byteLength(JSON.stringify(whole)), whole.ok], [MAX_REPLY, true]);
        const over = await reply(room + 1);
        assert.equal(failCode(over), "result_too_large");
        assert.deepEqual((over.error as { detail: unknown }).detail, { bytes: MAX_REPLY + 1, budget: MAX_REPLY });

        assert.equal(MAX_REQUEST, 64 * 1024);
        const ping = '{"id":9,"method":"ping","x":""}';
        const request = (bytes: number) => ping.replace('""', `"${"x".repeat(bytes - ping.length)}"`);
        const most = await raw.call(`${request(MAX_REQUEST)}\n`);
        assert.ok(most && most !== "timeout" && most.ok === true, "the same connection answers a request of 64 KiB");
        const more = await raw.call(`${request(MAX_REQUEST + 1)}\n`);
        assert.ok(more && more !== "timeout");
        assert.equal(failCode(more), "bad_request");
        assert.equal(await raw.next(5000), null, "the connection closes");
      },
    );
  },
);

test(
  "[-RX-SCH/protocol] a reply over the limit from another version's daemon is result_too_large, never a daemon that does not answer",
  LIMIT,
  async () => {
    const box = tempBox();
    let bytes = MAX_REPLY;
    const empty = '{"id":1,"ok":true,"result":""}';
    const end = await stubDaemon(box, () => empty.replace('""', () => `"${"x".repeat(bytes - empty.length)}"`));
    try {
      assert.equal(await daemonCall(box.home, "job.list"), "x".repeat(MAX_REPLY - empty.length));
      bytes++;
      const message = "The daemon's reply is over 655360 bytes, the most that this reax reads";
      await assert.rejects(daemonCall(box.home, "job.list"), { code: "result_too_large", message });
      const jobs = await cli(box, "daemon", "jobs");
      assert.deepEqual([jobs.code, jobs.err], [1, `${message} [result_too_large] {"budget":655360}\n`]);
      const run = await cli(box, "daemon", "run", "identify.file", "path=a");
      assert.equal(run.code, 1);
      assert.match(run.err, /^The result is larger than the response budget.* \[result_too_large\]\nFix: Ask for less/);
      assert.ok(run.err.includes(`\n${message}\n`), run.err);
    } finally {
      await end();
      box.done();
    }
  },
);
