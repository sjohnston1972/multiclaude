// Verifies tree classification for arming (2026-07-20 design): a staged rename
// yields both paths and is armable; a stray source edit blocks arming and is
// named; a clean tree is neither dirty nor armable.
// Run with:  npx tsx scripts/arming-test.ts

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { classifyTree, parsePorcelain, isArmablePath } from "../server/autonomous/arming.js";

let failures = 0;
const check = (name: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

function seedRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-arm-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "user.email", "t@t.local"]);
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. step\n");
  fs.writeFileSync(path.join(dir, "src.ts"), "export const a = 1;\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "seed"]);
  return dir;
}

// --- pure parsing -----------------------------------------------------------
{
  const entries = parsePorcelain("R  DONE -> docs/runs/2026-07-20-x/DONE\n?? PLAN.md\n");
  check("parse: two entries", entries.length === 2, JSON.stringify(entries));
  check("parse: rename yields both paths", entries[0].paths.length === 2 && entries[0].paths[0] === "DONE" && entries[0].paths[1] === "docs/runs/2026-07-20-x/DONE", JSON.stringify(entries[0]));
  check("parse: untracked yields one path", entries[1].paths.length === 1 && entries[1].paths[0] === "PLAN.md", JSON.stringify(entries[1]));
}

// --- allowlist membership ---------------------------------------------------
{
  check("allow: PLAN.md", isArmablePath("PLAN.md"));
  check("allow: DONE", isArmablePath("DONE"));
  check("allow: archive path", isArmablePath("docs/runs/2026-07-20-x/DONE"));
  check("deny: source file", !isArmablePath("src.ts"));
  check("deny: lookalike prefix", !isArmablePath("docs/runsaway.md"));
}

// --- clean tree -------------------------------------------------------------
{
  const dir = seedRepo();
  const c = classifyTree(dir);
  check("clean: not dirty", c.dirty === false);
  check("clean: not armable", c.armable === false);
}

// --- staged rename of DONE into the archive ---------------------------------
{
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "DONE"), "handoff note\n");
  git(dir, ["add", "DONE"]);
  git(dir, ["commit", "-m", "done"]);
  fs.mkdirSync(path.join(dir, "docs", "runs", "2026-07-20-x"), { recursive: true });
  fs.renameSync(path.join(dir, "DONE"), path.join(dir, "docs", "runs", "2026-07-20-x", "DONE"));
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. next run step\n");
  git(dir, ["add", "-A"]);

  const c = classifyTree(dir);
  check("rename: dirty", c.dirty === true);
  check("rename: armable", c.armable === true, JSON.stringify(c));
  check("rename: includes old path", c.armablePaths.includes("DONE"), JSON.stringify(c.armablePaths));
  check("rename: includes archive path", c.armablePaths.some((p) => p.startsWith("docs/runs/")), JSON.stringify(c.armablePaths));
  check("rename: no blockers", c.blockers.length === 0, JSON.stringify(c.blockers));
}

// --- a stray source edit blocks arming --------------------------------------
{
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. changed\n");
  fs.writeFileSync(path.join(dir, "src.ts"), "export const a = 2;\n");

  const c = classifyTree(dir);
  check("stray: dirty", c.dirty === true);
  check("stray: not armable", c.armable === false);
  check("stray: names the offender", c.blockers.includes("src.ts"), JSON.stringify(c.blockers));
}

// --- a rename OUT of the allowlist is refused (both sides must qualify) ------
{
  const dir = seedRepo();
  fs.mkdirSync(path.join(dir, "docs", "runs", "2026-07-20-y"), { recursive: true });
  fs.renameSync(path.join(dir, "src.ts"), path.join(dir, "docs", "runs", "2026-07-20-y", "src.ts"));
  git(dir, ["add", "-A"]);

  const c = classifyTree(dir);
  check("rename-out: not armable", c.armable === false, JSON.stringify(c));
  check("rename-out: names the source side", c.blockers.includes("src.ts"), JSON.stringify(c.blockers));
}

console.log(failures ? `\n${failures} failure(s)` : "\nall passed");
process.exit(failures ? 1 : 0);
