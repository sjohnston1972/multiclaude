import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { AutonomousManager } from "./manager.js";
import { withCheckoutLock } from "./gitLock.js";
import { readRecords, writeRecords } from "./store.js";
import type { AutonomousRecord } from "./types.js";

const execFileA = promisify(execFile);

/**
 * The live registry of autonomous tabs: the managers (owning the claude
 * processes) and their persisted records. Kept in one place so the routes stay
 * thin and Steps 11 (persist) / 12 (relaunch) have a single source of truth.
 */

const managers = new Map<string, AutonomousManager>();
const records = new Map<string, AutonomousRecord>();

/** Test seam: when set, new managers spawn this command+args instead of real `claude`. */
let spawnOverride: { command: string; args: string[] } | null = null;
export function __setSpawnOverride(x: { command: string; args: string[] } | null): void {
  spawnOverride = x;
}

export interface CreateTabInput {
  taskName: string;
  projectDir: string;
  addDirs?: string[];
  model?: string;
  budgetUsd?: number | null;
  extraAllowRules?: string;
  /** Reuse a pinned UUID (relaunch, Step 12). */
  sessionId?: string;
  launchTag?: string | null;
}

/** Write all current records to disk (R9). Called on create and every state change. */
function persist(): void {
  try {
    writeRecords(listTabs());
  } catch {
    /* best-effort — a transient file lock must never crash the server */
  }
}

/**
 * Load persisted records on startup. Their supervisors aren't live yet, so they
 * come back as relaunchable (Step 12 offers a one-click relaunch with the pinned
 * UUID). Records mid-run when the server died are marked so, not shown as running.
 */
export function loadPersisted(): void {
  for (const r of readRecords()) {
    if (records.has(r.id)) continue;
    records.set(r.id, { ...r, state: r.state === "done" || r.state === "blocked" ? r.state : "error" });
  }
}

/** Merge the static record with the manager's live status into the API DTO. */
function dto(id: string): AutonomousRecord | undefined {
  const r = records.get(id);
  if (!r) return undefined;
  const m = managers.get(id);
  if (!m) return { ...r, relaunchable: true };
  const s = m.getStatus();
  // activeModel/fellBackFrom come from the live supervisor: `model` on the record is
  // only the launch choice, so without these the list can't show that a run has
  // fallen back and is doing its work on a lesser model.
  return {
    ...r,
    state: s.state,
    currentStep: s.currentStep,
    costUsd: s.costUsd,
    lastError: s.lastError,
    activeModel: s.activeModel,
    fellBackFrom: s.fellBackFrom,
    relaunchable: false,
  };
}

export function createTab(input: CreateTabInput): AutonomousRecord {
  const id = crypto.randomUUID().slice(0, 8);
  const manager = new AutonomousManager({
    cwd: input.projectDir,
    model: input.model,
    addDirs: input.addDirs,
    budgetUsd: input.budgetUsd ?? undefined,
    extraAllowRules: input.extraAllowRules,
    sessionId: input.sessionId,
    launchTag: input.launchTag ?? undefined,
    spawn: spawnOverride ?? undefined,
  });
  const record: AutonomousRecord = {
    id,
    taskName: input.taskName,
    projectDir: input.projectDir,
    addDirs: input.addDirs ?? [],
    model: input.model ?? "sonnet",
    budgetUsd: input.budgetUsd ?? null,
    extraAllowRules: input.extraAllowRules ?? "",
    sessionId: manager.sessionId,
    launchTag: input.launchTag ?? null,
    state: "preflight",
    currentStep: null,
    startedAt: Date.now(),
    lastTurnAt: null,
    costUsd: 0,
    lastError: null,
  };
  managers.set(id, manager);
  records.set(id, record);

  manager.onState((s) => {
    const st = manager.getStatus();
    record.state = s;
    record.currentStep = st.currentStep;
    record.costUsd = st.costUsd;
    record.lastTurnAt = Date.now();
    record.lastError = manager.lastError;
    persist();
  });

  void manager.start();
  record.state = manager.getState();
  persist();
  return dto(id)!;
}

export function listTabs(): AutonomousRecord[] {
  return [...records.keys()].map((id) => dto(id)!).filter(Boolean);
}

/**
 * Relaunch a persisted (or stopped) run, reusing its pinned UUID as the run's
 * identity (R9). Under fresh mode (the default) the relaunch's first call mints
 * a new conversation id, same as any other turn — it does not resume the old
 * conversation. Legacy mode (`freshSessionPerTurn: false`) is what continues the
 * conversation via --resume. No-op if the supervisor is already live.
 */
export function relaunchTab(id: string): AutonomousRecord | undefined {
  const record = records.get(id);
  if (!record) return undefined;
  const existing = managers.get(id);
  if (existing && (existing.getState() === "running" || existing.getState() === "sleeping")) {
    return dto(id); // already live — nothing to do
  }
  const manager = new AutonomousManager({
    cwd: record.projectDir,
    model: record.model,
    addDirs: record.addDirs,
    budgetUsd: record.budgetUsd ?? undefined,
    extraAllowRules: record.extraAllowRules,
    // Reuse the pinned UUID as the run's persistent identity only — under fresh
    // mode (the default) it must NOT be reused as a conversation id, since it was
    // already spent as an earlier turn's --session-id; startResumed below just
    // marks the manager as already `invoked` so its first call mints a new
    // conversation id instead of re-pinning this one. Only under legacy mode
    // (freshSessionPerTurn: false) does startResumed make the first call --resume.
    sessionId: record.sessionId,
    launchTag: record.launchTag ?? undefined,
    startResumed: true,
    initialCostUsd: record.costUsd,
    spawn: spawnOverride ?? undefined,
  });
  managers.set(id, manager);
  if (existing) {
    existing.stop();
    existing.closeViewers();
  }
  manager.onState((s) => {
    const st = manager.getStatus();
    record.state = s;
    record.currentStep = st.currentStep;
    record.costUsd = st.costUsd;
    record.lastTurnAt = Date.now();
    record.lastError = manager.lastError;
    persist();
  });
  void manager.start();
  record.state = manager.getState();
  persist();
  return dto(id);
}

export function getTab(id: string): AutonomousRecord | undefined {
  return dto(id);
}

export function getManager(id: string): AutonomousManager | undefined {
  return managers.get(id);
}

/** R5 Pause — stop the loop, session preserved. */
export function pauseTab(id: string): AutonomousRecord | undefined {
  const m = managers.get(id);
  if (!m) return undefined;
  m.pause();
  persist();
  return dto(id);
}

/**
 * R5 Resume — re-enter the loop (or relaunch if the manager is gone). Under
 * fresh mode (the default) the resumed turn mints a new conversation id, not
 * --resume; legacy mode (`freshSessionPerTurn: false`) is what uses --resume.
 */
export function resumeTab(id: string): AutonomousRecord | undefined {
  const m = managers.get(id);
  if (!m) return relaunchTab(id);
  void m.resume();
  persist();
  return dto(id);
}

/** R5 Kill — hard stop; await child exit + WIP salvage before returning. */
export async function killTab(id: string): Promise<AutonomousRecord | undefined> {
  const m = managers.get(id);
  if (!m) return undefined;
  await m.kill();
  persist();
  return dto(id);
}

export interface RollbackPreview {
  branch: string;
  launchTag: string;
  command: string;
  commits: { sha: string; subject: string }[];
  uncommitted: string[];
}

/**
 * Inspect what Rollback would discard — current branch, commits since the launch
 * tag, and uncommitted/untracked files — so the user can review before resetting.
 */
export async function previewRollback(id: string): Promise<RollbackPreview | { error: string }> {
  const record = records.get(id);
  if (!record) return { error: "No such autonomous tab." };
  if (!record.launchTag) return { error: "No launch tag recorded — nothing to roll back to." };
  const launchTag = record.launchTag;
  const cwd = record.projectDir;
  const command = `git reset --hard ${launchTag} && git clean -fd`;

  return withCheckoutLock(cwd, async () => {
    try {
      await execFileA("git", ["-C", cwd, "rev-parse", "--verify", "--quiet", `refs/tags/${launchTag}`], {
        windowsHide: true,
        timeout: 10_000,
      });
    } catch {
      return { error: `Launch tag "${launchTag}" no longer exists in this repository.` };
    }

    let branch = "HEAD";
    try {
      const { stdout } = await execFileA("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"], {
        windowsHide: true,
        timeout: 10_000,
      });
      if (stdout.trim()) branch = stdout.trim();
    } catch {
      /* detached or empty */
    }

    let commits: { sha: string; subject: string }[] = [];
    try {
      const { stdout } = await execFileA("git", ["-C", cwd, "log", `${launchTag}..HEAD`, "--format=%h%x09%s"], {
        windowsHide: true,
        timeout: 10_000,
      });
      commits = stdout
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0)
        .map((line) => {
          const tab = line.indexOf("\t");
          return tab === -1
            ? { sha: line.trim(), subject: "" }
            : { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
        });
    } catch (err) {
      return { error: `Couldn't inspect commits since launch: ${(err as Error).message}` };
    }

    let uncommitted: string[] = [];
    try {
      const { stdout } = await execFileA("git", ["-C", cwd, "status", "--porcelain"], {
        windowsHide: true,
        timeout: 10_000,
      });
      uncommitted = stdout
        .split(/\r?\n/)
        .map((l) => l.trimEnd())
        .filter((l) => l.length > 0);
    } catch (err) {
      return { error: `Couldn't inspect working tree: ${(err as Error).message}` };
    }

    return { branch, launchTag, command, commits, uncommitted };
  });
}

/**
 * R5 Rollback — wait for confirmed child exit, then `git reset --hard <launch-tag>`
 * + `git clean -fd` (serialised per checkout), remove the state dir, and forget the tab.
 */
export async function rollbackTab(id: string): Promise<{ ok: true; command: string } | { error: string }> {
  const record = records.get(id);
  if (!record) return { error: "No such autonomous tab." };
  if (!record.launchTag) return { error: "No launch tag recorded — nothing to roll back to." };
  await managers.get(id)?.stopAndWait();
  const launchTag = record.launchTag;
  const command = `git reset --hard ${launchTag} && git clean -fd`;
  const gitErr = await withCheckoutLock(record.projectDir, async () => {
    try {
      await execFileA("git", ["-C", record.projectDir, "reset", "--hard", launchTag], { windowsHide: true, timeout: 30_000 });
      await execFileA("git", ["-C", record.projectDir, "clean", "-fd"], { windowsHide: true, timeout: 30_000 });
      return null;
    } catch (err) {
      return `Rollback failed: ${(err as Error).message}`;
    }
  });
  if (gitErr) return { error: gitErr };
  try {
    fs.rmSync(path.join(record.projectDir, ".multiclaude", record.taskName), { recursive: true, force: true });
  } catch {
    /* best effort — the reset already restored tracked files */
  }
  managers.get(id)?.closeViewers();
  managers.delete(id);
  records.delete(id);
  persist();
  return { ok: true, command };
}

/** Synchronously stop every live autonomous manager and kill its process tree on server shutdown. */
export function shutdownAutonomous(): void {
  for (const m of managers.values()) m.stopSync();
  managers.clear();
}

/** Stop and forget everything — used by tests between cases. */
export function __resetForTests(): void {
  for (const m of managers.values()) m.stop();
  managers.clear();
  records.clear();
  spawnOverride = null;
}
