# Arming Autonomous Runs Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a one-click "commit the run files" action to the autonomous launch dialog so the handoff artifacts between two runs can be committed without an interactive Claude session, and block launching a run that would stop on turn one.

**Architecture:** A new focused module `server/autonomous/arming.ts` parses `git status --porcelain`, classifies the dirty tree against a strict allowlist, and performs the commit + best-effort push. Pre-flight consumes the classifier for its existing `clean-tree` check and gains a new `done-absent` check. A new `POST /api/autonomous/arm` route performs the action and returns fresh pre-flight, which the dialog swaps into state.

**Tech Stack:** Node 22 + TypeScript (ESM, `.js` import specifiers), Fastify, React 18 + Tailwind, `execFileSync` for git. Tests are standalone `tsx` scripts.

**Spec:** `docs/superpowers/specs/2026-07-20-arming-autonomous-runs-design.md`

## Global Constraints

- TypeScript ESM: **all relative imports use the `.js` extension**, even for `.ts` sources (`import { x } from "./arming.js"`).
- All git calls use `execFileSync` with `{ cwd, stdio: "pipe", windowsHide: true }`, matching `server/autonomous/launch.ts:33-35`.
- Never `git add -A` in arming. Stage explicitly named allowlisted paths only.
- Errors must reach the UI in plain English, never console-only (project CLAUDE.md).
- Commits are conventional and one feature each (`feat:`, `fix:`, `docs:`).
- Tests are standalone scripts run with `npx tsx scripts/<name>-test.ts`, printing `PASS:`/`FAIL:` lines and exiting non-zero on failure — follow `scripts/preflight-test.ts`.
- Git porcelain output always uses forward slashes, on Windows too. Compare paths as such.

---

### Task 1: Tree classification in `arming.ts`

**Files:**
- Create: `server/autonomous/arming.ts`
- Test: `scripts/arming-test.ts`

**Interfaces:**
- Consumes: nothing from earlier tasks.
- Produces:
  - `ARMABLE_PATHS: readonly string[]`
  - `isArmablePath(p: string): boolean`
  - `parsePorcelain(stdout: string): PorcelainEntry[]` where `PorcelainEntry = { status: string; paths: string[] }`
  - `classifyTree(projectDir: string): TreeClassification` where `TreeClassification = { dirty: boolean; armable: boolean; armablePaths: string[]; blockers: string[] }`

- [ ] **Step 1: Write the failing test**

Create `scripts/arming-test.ts`:

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx scripts/arming-test.ts`
Expected: FAIL — cannot find module `../server/autonomous/arming.js`.

- [ ] **Step 3: Write minimal implementation**

Create `server/autonomous/arming.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx scripts/arming-test.ts`
Expected: PASS on every line, ending `all passed`, exit 0.

- [ ] **Step 5: Commit**

```bash
git add server/autonomous/arming.ts scripts/arming-test.ts
git commit -m "feat: classify a dirty tree as armable (run handoff files only)"
```

---

### Task 2: `armRun` — commit and best-effort push

**Files:**
- Modify: `server/autonomous/arming.ts`
- Test: `scripts/arming-test.ts`

**Interfaces:**
- Consumes: `classifyTree`, `TreeClassification` from Task 1.
- Produces:
  - `ARM_COMMIT_MESSAGE: string`
  - `class ArmRefused extends Error { blockers: string[] }`
  - `armRun(projectDir: string): ArmResult` where `ArmResult = { committed: string[]; pushed: boolean; pushError?: string }`

- [ ] **Step 1: Write the failing test**

Append to `scripts/arming-test.ts`, immediately **before** the final two `console.log` / `process.exit` lines:

```ts
// --- armRun commits ONLY allowlisted paths ----------------------------------
{
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. next run\n");
  fs.writeFileSync(path.join(dir, "PROGRESS.md"), "## Log\n");

  const r = armRun(dir);
  const files = execFileSync("git", ["show", "--name-only", "--pretty=format:", "HEAD"], { cwd: dir, stdio: "pipe" })
    .toString()
    .split(/\r?\n/)
    .filter(Boolean)
    .sort();
  check("arm: committed both run files", files.join(",") === "PLAN.md,PROGRESS.md", files.join(","));
  check("arm: reports what it committed", r.committed.join(",") === "PLAN.md,PROGRESS.md", r.committed.join(","));
  check("arm: tree now clean", classifyTree(dir).dirty === false);
  check("arm: no remote → push failed but reported", r.pushed === false && !!r.pushError, JSON.stringify(r));
}

// --- armRun refuses a non-armable tree, committing nothing ------------------
{
  const dir = seedRepo();
  fs.writeFileSync(path.join(dir, "src.ts"), "export const a = 3;\n");
  const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: "pipe" }).toString().trim();
  let refused: ArmRefused | null = null;
  try {
    armRun(dir);
  } catch (err) {
    if (err instanceof ArmRefused) refused = err;
  }
  const after = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: "pipe" }).toString().trim();
  check("refuse: threw ArmRefused", refused !== null);
  check("refuse: carries the blockers", !!refused && refused.blockers.includes("src.ts"), JSON.stringify(refused?.blockers));
  check("refuse: made no commit", before === after);
}

// --- a clean tree is a benign no-op, not an error ---------------------------
{
  const dir = seedRepo();
  const before = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: "pipe" }).toString().trim();
  const r = armRun(dir);
  const after = execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, stdio: "pipe" }).toString().trim();
  check("noop: nothing committed", r.committed.length === 0);
  check("noop: no new commit", before === after);
}
```

Update the import at the top of the file to:

```ts
import { classifyTree, parsePorcelain, isArmablePath, armRun, ArmRefused } from "../server/autonomous/arming.js";
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx scripts/arming-test.ts`
Expected: FAIL — `armRun` and `ArmRefused` are not exported.

- [ ] **Step 3: Write minimal implementation**

Append to `server/autonomous/arming.ts`:

```ts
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
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx scripts/arming-test.ts`
Expected: PASS on every line, ending `all passed`, exit 0.

- [ ] **Step 5: Commit**

```bash
git add server/autonomous/arming.ts scripts/arming-test.ts
git commit -m "feat: commit and push a run's handoff files (arming)"
```

---

### Task 3: Pre-flight — `done-absent` check and armable reporting

**Files:**
- Modify: `server/autonomous/preflight.ts:57-73` (the `clean-tree` block), plus the `PreflightResult` interface and the return statement
- Test: `scripts/preflight-test.ts`

**Interfaces:**
- Consumes: `classifyTree`, `TreeClassification` from Task 1.
- Produces: `PreflightResult` gains `armable: boolean` and `armableFiles: string[]`; `checks` gains an entry with `id: "done-absent"`.

- [ ] **Step 1: Write the failing test**

Append to `scripts/preflight-test.ts`, immediately **before** its final summary/exit lines (match the existing file's ending; it uses the same `check`/`seedRepo`/`level` helpers already defined there):

```ts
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx tsx scripts/preflight-test.ts`
Expected: FAIL — `done-absent` is undefined and `r.armable` is undefined.

- [ ] **Step 3: Write minimal implementation**

In `server/autonomous/preflight.ts`, add the import beneath the existing ones:

```ts
import { classifyTree, type TreeClassification } from "./arming.js";
```

Add two fields to `PreflightResult`, after `pathScan`:

```ts
  /** The dirty tree contains only run-handoff files — the dialog may offer to commit them. */
  armable: boolean;
  /** Exact paths arming would commit. Empty unless `armable`. */
  armableFiles: string[];
```

Declare the classification alongside the other locals at the top of `runPreflight`, after `let pathScan: PathScanRow[] = [];`:

```ts
  let classification: TreeClassification | null = null;
```

Replace the whole check-2 block (`preflight.ts:57-73`) with:

```ts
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
```

Finally, extend the return statement at the end of `runPreflight`:

```ts
  return {
    checks,
    seedable,
    disciplineOfferAppend,
    pathScan,
    armable: classification?.armable ?? false,
    armableFiles: classification?.armablePaths ?? [],
    canLaunch: checks.every((c) => c.level !== "fail"),
  };
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx tsx scripts/preflight-test.ts`
Expected: PASS on every line, including the pre-existing cases (the seeded repos create no `DONE`, so they stay green).

- [ ] **Step 5: Commit**

```bash
git add server/autonomous/preflight.ts scripts/preflight-test.ts
git commit -m "feat: preflight blocks a leftover DONE and reports an armable tree"
```

---

### Task 4: `POST /api/autonomous/arm`

**Files:**
- Modify: `server/autonomous/routes.ts` (import block near line 9; new route after the `/api/autonomous/preflight` route, which ends at line 102)
- Test: `scripts/arming-test.ts` is unit-level; this task is verified by build + manual curl below.

**Interfaces:**
- Consumes: `armRun`, `ArmRefused` (Task 2), `runPreflight` (Task 3, already imported in this file).
- Produces: HTTP `POST /api/autonomous/arm` taking `{ projectDir, addDirs? }` and returning `{ committed, pushed, pushError?, preflight }`.

- [ ] **Step 1: Add the import**

Add beneath the existing `import { runPreflight } from "./preflight.js";`:

```ts
import { armRun, ArmRefused } from "./arming.js";
```

- [ ] **Step 2: Add the route**

Insert directly after the closing `});` of the `/api/autonomous/preflight` route:

```ts
  // Arm a run (2026-07-20 design): commit the handoff artifacts so clean-tree goes
  // green, push best-effort, and hand back a fresh pre-flight for the dialog.
  app.post("/api/autonomous/arm", async (req, reply) => {
    const body = (req.body ?? {}) as { projectDir?: string; addDirs?: string[] };
    const projectDir = (body.projectDir ?? "").trim();
    if (!projectDir) {
      reply.code(400);
      return { error: "A project directory is required." };
    }
    try {
      if (!fs.statSync(projectDir).isDirectory()) throw new Error("not a directory");
    } catch {
      reply.code(400);
      return { error: `Project directory doesn't exist: ${projectDir}` };
    }

    let result;
    try {
      result = armRun(projectDir);
    } catch (err) {
      if (err instanceof ArmRefused) {
        reply.code(409);
        return { error: `Won't commit — these aren't run files: ${err.blockers.join(", ")}` };
      }
      reply.code(500);
      return { error: `Couldn't commit the run files: ${(err as Error).message}` };
    }

    const addDirs = Array.isArray(body.addDirs) ? body.addDirs : [];
    return { ...result, preflight: await runPreflight(projectDir, addDirs) };
  });
```

- [ ] **Step 3: Verify it compiles**

Run: `npx tsc -p tsconfig.server.json --noEmit`
Expected: exit 0, no output.

- [ ] **Step 4: Verify the route end-to-end**

Start the server (`npm run build && npm start`), then in a scratch repo with a dirty `PLAN.md`:

```bash
curl -s -X POST http://127.0.0.1:3001/api/autonomous/arm \
  -H "content-type: application/json" \
  -d '{"projectDir":"C:\\path\\to\\scratch-repo"}'
```

Expected: JSON with `"committed":["PLAN.md"]` and a `preflight` object whose `clean-tree` check is now `"ok"`. With a stray non-run file dirty, expect HTTP 409 and an `error` naming that file.

- [ ] **Step 5: Commit**

```bash
git add server/autonomous/routes.ts
git commit -m "feat: POST /api/autonomous/arm commits a run's handoff files"
```

---

### Task 5: Launch dialog — the "Commit run files" button

**Files:**
- Modify: `web/src/AutonomousNewDialog.tsx` — the `Preflight` interface (lines 25-31), a new action beside `scaffoldPlan` (after line 190), and the per-check button area (inside the `pf.checks.map`, near line 441)

**Interfaces:**
- Consumes: `POST /api/autonomous/arm` (Task 4); `pf.armable` and `pf.armableFiles` (Task 3).
- Produces: no exports; UI only.

- [ ] **Step 1: Extend the `Preflight` interface**

Add two fields to the interface at lines 25-31:

```ts
interface Preflight {
  checks: Check[];
  seedable: boolean;
  disciplineOfferAppend: boolean;
  pathScan: PathRow[];
  armable: boolean;
  armableFiles: string[];
  canLaunch: boolean;
}
```

- [ ] **Step 2: Add the action**

Insert directly after the `scaffoldPlan` function (which ends at line 190):

```tsx
  // Commit the run-handoff files so clean-tree goes green. The response carries a
  // fresh pre-flight, so swap it straight in rather than re-fetching.
  const armRunFiles = async () => {
    if (!projectDir.trim()) return;
    setActing("arm");
    setError(null);
    try {
      const addDirs = addDirsText.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
      const res = await fetch("/api/autonomous/arm", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectDir: projectDir.trim(), addDirs }),
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error ?? "Couldn't commit the run files.");
        return;
      }
      if (data.pushError) setError(`Committed, but the push failed: ${data.pushError}`);
      if (data.preflight) setPf(data.preflight);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setActing(null);
    }
  };
```

- [ ] **Step 3: Render the button**

Inside the `pf.checks.map` button area, add directly after the `c.id === "discipline"` block (which closes at line 451):

```tsx
                    {c.id === "clean-tree" && c.level === "fail" && pf.armable && (
                      <button
                        onClick={() => void armRunFiles()}
                        disabled={acting !== null}
                        title={`Commit ${pf.armableFiles.join(", ")} and push, so pre-flight goes green. Only ever commits run files — never your source changes.`}
                        className="rounded bg-blue-600 px-2 py-0.5 text-white hover:bg-blue-500 disabled:opacity-50"
                      >
                        {acting === "arm" ? "Committing…" : "Commit run files"}
                      </button>
                    )}
```

- [ ] **Step 4: Verify it builds and works**

Run: `npm run build`
Expected: exit 0, no TypeScript errors.

Then `npm start`, open the Autonomous dialog on a repo with an uncommitted `PLAN.md`. Expected: the ❌ clean-tree line reads *"uncommitted run files (PLAN.md) — multiclaude can commit these for you"* with a **Commit run files** button; clicking it turns that line ✅ and enables Launch (assuming no other ❌).

- [ ] **Step 5: Commit**

```bash
git add web/src/AutonomousNewDialog.tsx
git commit -m "feat: one-click commit of a run's handoff files in the launch dialog"
```

---

### Task 6: Document the feature

**Files:**
- Modify: `docs/autonomous-tab-status.md`

- [ ] **Step 1: Add a section**

Append verbatim to `docs/autonomous-tab-status.md`:

```markdown
## Arming a run

Between two runs on the same repo the tree is usually dirty: the finished run's
`DONE` is being moved into `docs/runs/<date>-<name>/`, and the next run's
`PLAN.md` has been written but not committed. Pre-flight's `clean-tree` check is
a hard fail, so Launch stays disabled until someone commits.

The launch dialog now offers to do it. When every dirty path is one of

    PLAN.md   PROGRESS.md   DONE   docs/runs/**

the `clean-tree` line gains a **Commit run files** button. It stages those paths
by name (never `git add -A`), commits them as
`chore: arm autonomous run (PLAN.md + run archive)`, pushes, and re-runs
pre-flight in place.

If anything else is dirty the button does not appear and the check names the
files in the way. A source edit you forgot about can never be swept into a run's
baseline. Both sides of a rename must qualify, so a rename *out of* `src/` and
into `docs/runs/` is refused.

The push is best-effort: a failure (no remote, no upstream, auth, rejected) is
reported as a warning and Launch stays enabled, matching the run discipline's
rule that a failed push is noted and worked around rather than treated as a
blocker. It is a bare `git push` — no upstream is chosen for a branch that lacks
one.

Arming happens *before* the rollback tag is taken, so the armed commit is part
of the run's baseline: `git reset --hard <tag>` rolls back the run's work but
keeps the plan that directed it.

### The `done-absent` check

A `DONE` at the repo root means the previous run finished. Under the run
discipline a fresh turn that sees one stops immediately, so launching against it
burns a turn to no effect. Pre-flight therefore fails outright on a leftover
`DONE`.

Arming does not resolve this by itself — it commits a `DONE` *move* that is
already staged, which is the common case, but it never performs the archive.
Archiving remains the ending run's job.
```

- [ ] **Step 2: Commit**

```bash
git add docs/autonomous-tab-status.md
git commit -m "docs: describe arming an autonomous run"
```

---

## Verification

Run all three, expecting exit 0 from each:

```bash
npx tsx scripts/arming-test.ts
npx tsx scripts/preflight-test.ts
npm run build
```
