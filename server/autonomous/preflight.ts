import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { scanPlanForPaths, type PathScanRow } from "./pathScan.js";
import { claudeMdPath, DISCIPLINE_HEADING } from "./discipline.js";
import { classifyTree, type TreeClassification } from "./arming.js";
import { resolveClaudeBin } from "./claudeBin.js";

const execFileA = promisify(execFile);

/**
 * Pre-flight validation (R6). Every check reports ✅/⚠️/❌ so the UI can gate
 * Launch: disabled while any `fail` remains; each `warn` needs an explicit
 * "I accept this risk". This module covers checks 1-4, 6, 7; the PLAN.md path
 * scan (check 5) lives in pathScan.ts and is merged in by the route.
 */

export type CheckLevel = "ok" | "warn" | "fail";
export interface PreflightCheck {
  id: string;
  label: string;
  level: CheckLevel;
  detail: string;
}
export interface PreflightResult {
  checks: PreflightCheck[];
  /** PROGRESS.md missing → offer to seed + commit it (R6.4). */
  seedable: boolean;
  /** Discipline block missing from CLAUDE.md → offer to append (R6.6). */
  disciplineOfferAppend: boolean;
  /** PLAN.md path-scan table (R6.5) — one row per referenced filesystem path. */
  pathScan: PathScanRow[];
  /** The dirty tree contains only run-handoff files — the dialog may offer to commit them. */
  armable: boolean;
  /** Exact paths arming would commit. Empty unless `armable`. */
  armableFiles: string[];
  /** No ❌ remaining — Launch may be enabled (⚠️ still require explicit accept in the UI). */
  canLaunch: boolean;
}

export async function runPreflight(projectDir: string, addDirs: string[] = []): Promise<PreflightResult> {
  const checks: PreflightCheck[] = [];
  let seedable = false;
  let disciplineOfferAppend = false;
  let pathScan: PathScanRow[] = [];
  let classification: TreeClassification | null = null;

  // 1. project directory is a git repo
  let isRepo = false;
  try {
    const { stdout } = await execFileA("git", ["-C", projectDir, "rev-parse", "--is-inside-work-tree"], { timeout: 5000, windowsHide: true });
    isRepo = stdout.trim() === "true";
  } catch {
    /* not a repo / git missing */
  }
  checks.push({
    id: "git-repo",
    label: "Project directory is a git repo",
    level: isRepo ? "ok" : "fail",
    detail: isRepo ? projectDir : `Not a git repository: ${projectDir}`,
  });

  // 2. working tree clean — and if not, is the dirt only run-handoff files?
  if (isRepo) {
    try {
      classification = classifyTree(projectDir);
      const shown = classification.blockers.slice(0, 10).join(", ");
      const more = classification.blockers.length > 10 ? `, +${classification.blockers.length - 10} more` : "";
      checks.push({
        id: "clean-tree",
        label: "Working tree is clean",
        level: classification.dirty ? "fail" : "ok",
        detail: !classification.dirty
          ? "no uncommitted changes"
          : classification.armable
            ? `uncommitted run files (${classification.armablePaths.join(", ")}) — multiclaude can commit these for you`
            : `uncommitted changes present — commit or stash before launching: ${shown}${more}`,
      });
    } catch {
      checks.push({ id: "clean-tree", label: "Working tree is clean", level: "fail", detail: "couldn't read git status" });
    }
  } else {
    checks.push({ id: "clean-tree", label: "Working tree is clean", level: "fail", detail: "not a git repo" });
  }

  // 2b. no leftover DONE — a run that sees one stops on turn one (run discipline).
  const doneExists = fs.existsSync(path.join(projectDir, "DONE"));
  checks.push({
    id: "done-absent",
    label: "No leftover DONE at repo root",
    level: doneExists ? "fail" : "ok",
    detail: doneExists
      ? "DONE present — the previous run hasn't been archived; a new run would read it and stop on turn one"
      : "none",
  });

  // 3. PLAN.md exists
  const planExists = fs.existsSync(path.join(projectDir, "PLAN.md"));
  checks.push({
    id: "plan",
    label: "PLAN.md exists at repo root",
    level: planExists ? "ok" : "fail",
    detail: planExists ? "found" : "No PLAN.md — writing it is your job, and the highest-leverage part (R11)",
  });

  // 4. PROGRESS.md exists (else offer to seed)
  const progressExists = fs.existsSync(path.join(projectDir, "PROGRESS.md"));
  if (progressExists) {
    checks.push({ id: "progress", label: "PROGRESS.md exists at repo root", level: "ok", detail: "found" });
  } else {
    seedable = true;
    checks.push({ id: "progress", label: "PROGRESS.md exists at repo root", level: "warn", detail: "missing — multiclaude can seed it and commit before launch" });
  }

  // 5. PLAN.md path scan — flag paths that leave the sandbox (R6.5, fixes B3/B4)
  if (planExists) {
    try {
      pathScan = scanPlanForPaths(fs.readFileSync(path.join(projectDir, "PLAN.md"), "utf8"), projectDir, addDirs);
    } catch {
      /* unreadable — the PLAN.md check above already reflects that */
    }
  }
  const flagged = pathScan.filter((r) => !r.reachable || r.issue);
  checks.push({
    id: "path-scan",
    label: "PLAN.md paths stay in the sandbox",
    level: flagged.length === 0 ? "ok" : "warn",
    detail:
      flagged.length === 0
        ? pathScan.length
          ? `${pathScan.length} path(s) checked, all reachable`
          : "no filesystem paths referenced"
        : `${flagged.length} path(s) may be outside the sandbox — add them to Additional directories or fix the plan`,
  });

  // 6. discipline block present (heading-match only — never overwrite a shorter live version)
  try {
    const md = fs.readFileSync(claudeMdPath(), "utf8");
    if (DISCIPLINE_HEADING.test(md)) {
      checks.push({ id: "discipline", label: "Autonomous run discipline installed", level: "ok", detail: "found in CLAUDE.md" });
    } else {
      disciplineOfferAppend = true;
      checks.push({ id: "discipline", label: "Autonomous run discipline installed", level: "warn", detail: "missing from CLAUDE.md — multiclaude can append it" });
    }
  } catch {
    disciplineOfferAppend = true;
    checks.push({ id: "discipline", label: "Autonomous run discipline installed", level: "warn", detail: "no CLAUDE.md yet — multiclaude can create it" });
  }

  // 7. claude CLI on PATH (resolved identically to AutonomousManager spawn)
  const claude = resolveClaudeBin();
  if (!claude.ok) {
    checks.push({ id: "claude-cli", label: "claude CLI available", level: "fail", detail: claude.message });
  } else {
    try {
      const { stdout } = await execFileA(claude.command, ["--version"], { timeout: 10000, windowsHide: true });
      checks.push({ id: "claude-cli", label: "claude CLI available", level: "ok", detail: stdout.trim() });
    } catch (err) {
      checks.push({
        id: "claude-cli",
        label: "claude CLI available",
        level: "fail",
        detail: `Found ${claude.command}, but running --version failed: ${(err as Error).message}`,
      });
    }
  }

  return {
    checks,
    seedable,
    disciplineOfferAppend,
    pathScan,
    armable: classification?.armable ?? false,
    armableFiles: classification?.armablePaths ?? [],
    canLaunch: checks.every((c) => c.level !== "fail"),
  };
}
