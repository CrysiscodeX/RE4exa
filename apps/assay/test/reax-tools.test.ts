// reax's search in rea's tools, running one, and the guides, as Assay tools: rea.call only runs after the person
// approves, and everything it says, its errors too, reaches the model as untrusted. rea is the installed
// package; the expected values come from the database made here.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { ApprovalQueue } from "@re4exa/core/policy/approvals";
import { closeReaSessions } from "reax/bridge/rea";
import type { ToolContext } from "../src/contracts.ts";
import { AssayError } from "../src/errors.ts";
import { createToolRegistry } from "../src/mcp/registry.ts";
import { stubEngine } from "./fixtures/tripwire/_support/stub-engine.ts";
import { openTemp } from "./helpers.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "assay-rea-")));
process.env.REAX_HOME = join(root, "home");
const store = openTemp();
const approvals = new ApprovalQueue(store.k);
after(() => {
  closeReaSessions();
  approvals.close();
  store.cleanup();
  rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});
const db = new DatabaseSync(join(root, "t.db"));
db.exec("CREATE TABLE customer(id INTEGER PRIMARY KEY, name TEXT); INSERT INTO customer(name) VALUES ('Ada')");
db.close();

const caseId = store.k.createCase({ title: "rea" }).id;
const reg = createToolRegistry({ kernel: store.k, engine: stubEngine(store.k, root), approvals, workspace: root });
let approve = false;
const asked: unknown[] = [];
const ctx: ToolContext = {
  caseId,
  caller: "coordinator",
  workspace: root,
  signal: new AbortController().signal,
  approve: async (_action, detail) => {
    asked.push(detail);
    if (!approve) throw new AssayError("approval_denied", {});
  },
};
const sqlite = { tool: "inspect_sqlite_database", arguments: { path: "t.db", table: "customer" } };

test("the search and the guides need no approval and name Assay's tools", async () => {
  const found = await reg.call(ctx, "assay_rea_tools", { query: "sqlite database" });
  assert.match(found.text, /inspect_sqlite_database/);
  const guide = await reg.call(ctx, "assay_guide_read", {});
  assert.ok(!guide.isError && guide.text.length > 500, guide.text);
  assert.deepEqual(asked, []);
  assert.equal(reg.taint.isTainted(caseId, "coordinator"), false);
  for (const t of reg.tools)
    assert.doesNotMatch(`${t.description}${JSON.stringify(t.inputSchema)}`, /\brea\.(call|tools)\b/);
});

test("a rea tool runs only after the person approves, and its answer is untrusted", async () => {
  const denied = await reg.call(ctx, "assay_rea_call", sqlite);
  assert.equal(denied.isError, true);
  assert.doesNotMatch(denied.text, /Ada/);
  assert.match(JSON.stringify(asked[0]), /inspect_sqlite_database.*t\.db/, "the person sees what would run");
  approve = true;
  const r = await reg.call(ctx, "assay_rea_call", sqlite);
  assert.equal(r.untrusted, true, r.text);
  assert.match(r.text, /<untrusted-content [^>]*origin="reax:rea\.call:inspect_sqlite_database"/);
  assert.match(r.text, /reax has not checked it/);
  const page = r.handle ? (await reg.call(ctx, "assay_fetch", { handle: r.handle })).text : "";
  assert.match(r.text + page, /CREATE TABLE customer/);
  assert.equal(reg.taint.isTainted(caseId, "coordinator"), true);
});

test("a failure keeps rea's reason, wrapped as untrusted; a path outside the workspace is refused", async () => {
  approve = true;
  const bad = await reg.call(ctx, "assay_rea_call", { tool: sqlite.tool, arguments: { path: "no.db" } });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /<untrusted-content /);
  assert.match(bad.text, /rea_failed/);
  const out = await reg.call(ctx, "assay_rea_call", { tool: sqlite.tool, arguments: { path: "../x.db" } });
  assert.equal(out.isError, true);
  assert.match(out.text, /path_outside_workspace/);
});
