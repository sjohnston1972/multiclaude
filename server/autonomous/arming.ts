import { execFileSync } from "node:child_process";

/**
 * Arming: committing the handoff artifacts between two autonomous runs so
 * pre-flight's clean-tree check goes green, without a human running git by hand.
 * Design: docs/superpowers/specs/2026-07-20-arming-autonomous-runs-design.md
 *
 * Strictly allowlisted — only a run's own paperwork is ever staged. Anything else
 * dirty makes the tree non-armable and the UI reports what is in the way.
 */

/** Exact repo-root files arming may stage. */
export const ARMABLE_PATHS = ["PLAN.md", "PROGRESS.md", "DONE"] as const;
/** The run archive; anything beneath it qualifies. Trailing slash matters — it
 *  stops `docs/runsaway.md` from being treated as an archive path. */
const ARCHIVE_PREFIX = "docs/runs/";

export interface PorcelainEntry {
  /** The two-character status field, e.g. `"R "`, `"??"`, `" M"`. */
  status: string;
  /** Every path the entry touches: two for a rename, one otherwise. */
  paths: string[];
}

export interface TreeClassification {
  dirty: boolean;
  /** Dirty, and every dirty path is allowlisted. A clean tree is never armable. */
  armable: boolean;
  /** Repo-relative paths arming would stage (deduped, sorted). */
  armablePaths: string[];
  /** Dirty paths outside the allowlist — the reason arming is refused. */
  blockers: string[];
}

export function isArmablePath(p: string): boolean {
  return (ARMABLE_PATHS as readonly string[]).includes(p) || p.startsWith(ARCHIVE_PREFIX);
}

/**
 * Parse `git status --porcelain` (v1). Lines are `XY path` or, for a rename,
 * `XY old -> new`.
 *
 * Paths containing unusual characters are quoted by git. We deliberately do not
 * unquote: an unparsed path simply fails the allowlist and becomes a blocker, so
 * the failure mode is "refuse to arm", never "stage something unintended".
 */
export function parsePorcelain(stdout: string): PorcelainEntry[] {
  return stdout
    .split(/\r?\n/)
    .filter((l) => l.length > 3)
    .map((line) => {
      const status = line.slice(0, 2);
      const rest = line.slice(3);
      const arrow = rest.indexOf(" -> ");
      const paths = arrow === -1 ? [rest] : [rest.slice(0, arrow), rest.slice(arrow + 4)];
      return { status, paths: paths.map((p) => p.trim()) };
    });
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: "pipe", windowsHide: true }).toString();
}

export function classifyTree(projectDir: string): TreeClassification {
  const entries = parsePorcelain(git(projectDir, ["status", "--porcelain"]));
  const all = entries.flatMap((e) => e.paths);
  // Per-path classification also enforces the spec's "both sides of a rename must
  // qualify" rule: a rename out of src/ contributes its source path, which fails.
  const armablePaths = [...new Set(all.filter(isArmablePath))].sort();
  const blockers = [...new Set(all.filter((p) => !isArmablePath(p)))].sort();
  return {
    dirty: entries.length > 0,
    armable: entries.length > 0 && blockers.length === 0,
    armablePaths,
    blockers,
  };
}

export const ARM_COMMIT_MESSAGE = "chore: arm autonomous run (PLAN.md + run archive)";

/** Thrown when the tree contains changes outside the allowlist. Carries them for the UI. */
export class ArmRefused extends Error {
  constructor(public blockers: string[]) {
    super(`Not a run-handoff tree: ${blockers.join(", ")}`);
    this.name = "ArmRefused";
  }
}

export interface ArmResult {
  committed: string[];
  pushed: boolean;
  /** Set when the commit succeeded but the push did not. Never fatal. */
  pushError?: string;
}

/** git's stderr is where the useful message lives; fall back to the JS message. */
function gitStderr(err: unknown): string {
  const e = err as { stderr?: Buffer | string; message?: string };
  const s = e.stderr ? e.stderr.toString().trim() : "";
  return s || e.message || "unknown git error";
}

/**
 * Commit the run-handoff files and push. Throws `ArmRefused` if anything outside
 * the allowlist is dirty; a clean tree is a benign no-op (the tree can go clean
 * between the pre-flight check and the click).
 *
 * The push is deliberately a bare `git push` — no `-u`, no remote named — so a
 * branch with no upstream fails cleanly and is reported rather than having an
 * upstream chosen for it. A failed push never fails the arming.
 */
export function armRun(projectDir: string): ArmResult {
  const c = classifyTree(projectDir);
  if (!c.dirty) return { committed: [], pushed: false };
  if (!c.armable) throw new ArmRefused(c.blockers);

  git(projectDir, ["add", "--", ...c.armablePaths]);
  git(projectDir, ["commit", "-m", ARM_COMMIT_MESSAGE]);

  try {
    git(projectDir, ["push"]);
    return { committed: c.armablePaths, pushed: true };
  } catch (err) {
    return { committed: c.armablePaths, pushed: false, pushError: gitStderr(err) };
  }
}
