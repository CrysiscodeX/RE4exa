// The working guides of the two merged projects, readable by any agent: leanrea's skill (copied to
// skills/leanrea, MIT, © 2026 AICodeKing) and the skill rea ships in its own package.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CoreError } from "@re4exa/core/errors";
import { reaPackage } from "../bridge/rea.ts";
import { PLATFORMS } from "../ledger/schema.ts";
import type { Operation, OpResult } from "./types.ts";

const LEANREA = join(import.meta.dirname, "..", "..", "skills", "leanrea", "SKILL.md");

export const guideRead: Operation = {
  tool: "fetch",
  name: "guide.read",
  summary:
    "How to approach a target: leanrea (the fastest plain shell command for each kind of file, and the traps) or rea (how to work with rea's tools; its reference files by name).",
  input: {
    type: "object",
    properties: {
      guide: { type: "string", enum: ["leanrea", "rea"], default: "leanrea" },
      reference: { type: "string", maxLength: 100, description: "A file that rea's guide links to in references/" },
    },
    additionalProperties: false,
  },
  effect: "read",
  cost: "cheap",
  untrusted: false,
  platforms: [...PLATFORMS],
  examples: [
    { title: "leanrea's guide", workspace: "fixtures", args: { guide: "leanrea" }, expect: { guide: "leanrea" } },
  ],
  covers: [],
  async run(_ctx, args): Promise<OpResult> {
    const guide = String(args.guide);
    let file = LEANREA;
    if (guide === "rea") file = join(reaPackage().dir, "skills", "reverse-engineer-anything", "SKILL.md");
    if (args.reference !== undefined) {
      const dir = join(file, "..", "references");
      const names = guide === "rea" ? readdirSync(dir).sort() : [];
      const name = String(args.reference).replace(/^references\//, "");
      if (!names.includes(name))
        throw new CoreError("bad_request", {
          field: "reference",
          why: names.length ? `one of ${names.join(", ")}` : "leanrea's guide is one file; use guide=rea",
        });
      file = join(dir, name);
    }
    const text = readFileSync(file, "utf8");
    return { data: { guide, text }, text, coverage: "complete", limitations: [] };
  },
};
