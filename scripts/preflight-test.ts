// Verifies core pre-flight checks (Step 13, R6.1-4,6,7): a clean repo with
// PLAN+PROGRESS + discipline is all-ok; a dirty tree fails; a missing discipline
// heading warns + offers append; a missing PROGRESS.md warns + seedable.
// Run with:  npx tsx scripts/preflight-test.ts

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runPreflight } from "../server/autonomous/preflight.js";
import { resolveClaudeBin } from "../server/autonomous/claudeBin.js";

let failures = 0;
const check = (name: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });
const level = (r: { checks: { id: string; level: string }[] }, id: string) => r.checks.find((c) => c.id === id)?.level;

function seedRepo(withProgress = true) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pf-"));
  git(dir, ["init", "-b", "main"]);
  git(dir, ["config", "user.name", "t"]);
  git(dir, ["config", "user.email", "t@t.local"]);
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. do a thing\n");
  if (withProgress) fs.writeFileSync(path.join(dir, "PROGRESS.md"), "## Blockers\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "seed"]);
  return dir;
}

// A CLAUDE.md WITH the discipline heading, and one WITHOUT.
const goodMd = path.join(os.tmpdir(), `mc-pf-good-${process.pid}.md`);
const badMd = path.join(os.tmpdir(), `mc-pf-bad-${process.pid}.md`);
fs.writeFileSync(goodMd, "# stuff\n\n## Autonomous run discipline\n\n1. rules\n");
fs.writeFileSync(badMd, "# stuff\n\nno discipline here\n");

// --- clean, fully configured repo → all ok ----------------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo();
  const r = await runPreflight(dir);
  check("clean repo: git-repo ok", level(r, "git-repo") === "ok");
  check("clean repo: clean-tree ok", level(r, "clean-tree") === "ok");
  check("clean repo: plan ok", level(r, "plan") === "ok");
  check("clean repo: progress ok", level(r, "progress") === "ok");
  check("clean repo: discipline ok", level(r, "discipline") === "ok", JSON.stringify(r.checks.find((c) => c.id === "discipline")));
  check("clean repo: claude-cli ok", level(r, "claude-cli") === "ok");
  check("clean repo: canLaunch true", r.canLaunch === true);
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- dirty tree → clean-tree fail, cannot launch ----------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "uncommitted.txt"), "dirty");
  const r = await runPreflight(dir);
  check("dirty tree: clean-tree fail", level(r, "clean-tree") === "fail");
  check("dirty tree: canLaunch false", r.canLaunch === false);
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- missing discipline heading → warn + offer append -----------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = badMd;
  const dir = seedRepo();
  const r = await runPreflight(dir);
  check("no discipline: discipline warn", level(r, "discipline") === "warn");
  check("no discipline: disciplineOfferAppend true", r.disciplineOfferAppend === true);
  check("no discipline: still canLaunch (warn only)", r.canLaunch === true);
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- missing PROGRESS.md → warn + seedable ----------------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo(false);
  const r = await runPreflight(dir);
  check("no PROGRESS.md: progress warn", level(r, "progress") === "warn");
  check("no PROGRESS.md: seedable true", r.seedable === true);
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- non-repo dir → git-repo fail -------------------------------------------
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pf-norepo-"));
  const r = await runPreflight(dir);
  check("non-repo: git-repo fail", level(r, "git-repo") === "fail");
  check("non-repo: canLaunch false", r.canLaunch === false);
  fs.rmSync(dir, { recursive: true, force: true });
}

// --- a leftover DONE at the root blocks launch ------------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "DONE"), "handoff\n");
  git(dir, ["add", "-A"]);
  git(dir, ["commit", "-m", "done"]);
  const r = await runPreflight(dir);
  check("DONE present: done-absent fails", level(r, "done-absent") === "fail");
  check("DONE present: canLaunch false", r.canLaunch === false);
}

// --- no DONE → the check passes ---------------------------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo();
  const r = await runPreflight(dir);
  check("no DONE: done-absent ok", level(r, "done-absent") === "ok");
}

// --- a dirty tree of run files is reported as armable ------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. edited\n");
  const r = await runPreflight(dir);
  check("armable: clean-tree still fails", level(r, "clean-tree") === "fail");
  check("armable: flagged armable", r.armable === true);
  check("armable: names the file", r.armableFiles.includes("PLAN.md"), JSON.stringify(r.armableFiles));
}

// --- a dirty tree with a stray file is NOT armable ---------------------------
{
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "stray.ts"), "export const x = 1;\n");
  const r = await runPreflight(dir);
  check("stray: not armable", r.armable === false);
  check("stray: named in detail", (r.checks.find((c) => c.id === "clean-tree")?.detail ?? "").includes("stray.ts"));
}

// --- B14: shim-only claude install fails preflight with plain-English fix ---
{
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pf-shim-"));
  const exeDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pf-exe-"));
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pf-empty-"));
  fs.writeFileSync(path.join(shimDir, "claude.cmd"), "@echo off\r\n");
  fs.writeFileSync(path.join(shimDir, "claude.ps1"), "# shim\n");
  fs.writeFileSync(path.join(exeDir, "claude.exe"), "stub");

  const rShim = resolveClaudeBin({ PATH: shimDir }, "win32");
  check("B14: shim-only PATH detected", !rShim.ok && rShim.kind === "shim-only" && rShim.message.includes("claude.exe") && rShim.message.includes("claude install"), JSON.stringify(rShim));

  const rBoth = resolveClaudeBin({ PATH: `${shimDir}${path.delimiter}${exeDir}` }, "win32");
  check("B14: native claude.exe wins over earlier shim", rBoth.ok && rBoth.command === path.join(exeDir, "claude.exe"), JSON.stringify(rBoth));

  const rMiss = resolveClaudeBin({ PATH: emptyDir }, "win32");
  check("B14: missing PATH returns missing", !rMiss.ok && rMiss.kind === "missing", JSON.stringify(rMiss));

  // Verify runPreflight surfaces the shim-only message when PATH has only shims (plus git's dir so git checks still run).
  const dir = seedRepo();
  const prevPath = process.env.PATH;
  const gitBin = path.dirname(execFileSync("where.exe", ["git"], { encoding: "utf8" }).trim().split(/\r?\n/)[0]);
  process.env.PATH = `${shimDir}${path.delimiter}${gitBin}`;
  process.env.MULTICLAUDE_CLAUDE_MD = goodMd;
  try {
    const r = await runPreflight(dir);
    const cli = r.checks.find((c) => c.id === "claude-cli");
    check("B14: preflight fails claude-cli on shim-only install", cli?.level === "fail" && cli.detail.includes("claude.exe") && cli.detail.includes("claude install"), JSON.stringify(cli));
    check("B14: preflight blocks launch on shim-only install", r.canLaunch === false);
  } finally {
    process.env.PATH = prevPath;
    for (const d of [shimDir, exeDir, emptyDir, dir]) {
      try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
    }
  }
}

try {
  fs.rmSync(goodMd, { force: true });
  fs.rmSync(badMd, { force: true });
} catch {
  /* best effort */
}

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
process.exit(failures === 0 ? 0 : 1);
