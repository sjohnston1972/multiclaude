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
