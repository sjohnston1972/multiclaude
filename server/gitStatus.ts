/** What a tab shows about a folder's git state. */
export interface GitSummary {
  branch: string | null;
  /** Files with uncommitted changes (staged, unstaged or untracked). */
  changes: number;
  /** Commits not yet pushed / not yet pulled — null when there is no upstream. */
  ahead: number | null;
  behind: number | null;
}

/**
 * Parse `git status --porcelain=v2 --branch`. Header lines start with "#";
 * every other non-empty line is one changed path.
 */
export function parseStatusV2(out: string): GitSummary {
  const summary: GitSummary = { branch: null, changes: 0, ahead: null, behind: null };
  for (const line of out.split(/\r?\n/)) {
    if (!line) continue;
    if (line.startsWith("# branch.head ")) {
      const head = line.slice("# branch.head ".length).trim();
      summary.branch = head === "(detached)" ? null : head;
    } else if (line.startsWith("# branch.ab ")) {
      const m = /^# branch\.ab \+(\d+) -(\d+)/.exec(line);
      if (m) {
        summary.ahead = Number(m[1]);
        summary.behind = Number(m[2]);
      }
    } else if (!line.startsWith("#")) {
      summary.changes++;
    }
  }
  return summary;
}
