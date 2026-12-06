import type { FastifyInstance } from "fastify";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createTab, getTab, listTabs, relaunchTab, pauseTab, resumeTab, killTab, previewRollback, rollbackTab, type CreateTabInput } from "./registry.js";
import { hasBlockers } from "./loop.js";
import { runPreflight } from "./preflight.js";
import { armRun, ArmRefused } from "./arming.js";
import { prepareLaunch } from "./launch.js";
import { scaffoldProject } from "./scaffold.js";
import { appendDiscipline } from "./discipline.js";
import { writePlanAuthoringPrompt, buildDraftPlanCommand } from "./planAuthoring.js";
import { listAutonomousRepos } from "./discovery.js";
import { readAddDirs, writeAddDirs } from "./addDirsStore.js";
import { readState } from "../stateStore.js";

/** Sibling folders of a project dir (its parent's other children) — quick-pick candidates for --add-dir. */
function siblingDirs(projectDir: string): { name: string; path: string }[] {
  try {
    const resolved = path.resolve(projectDir);
    const parent = path.dirname(resolved);
    const self = path.basename(resolved).toLowerCase();
    return fs
      .readdirSync(parent, { withFileTypes: true })
      .filter((e) => e.isDirectory() && e.name.toLowerCase() !== self && !e.name.startsWith("."))
      .map((e) => ({ name: e.name, path: path.join(parent, e.name) }))
      .slice(0, 60);
  } catch {
    return [];
  }
}
import type { SessionManager } from "../sessionManager.js";

/**
 * REST API for autonomous tabs. Follows multiclaude's envelope: on failure
 * `reply.code(4xx); return { error: "<plain English>" }`; on success return the
 * resource JSON.
 */
export function registerAutonomousRoutes(app: FastifyInstance, sessions?: SessionManager): void {
  // Open a normal interactive claude session, primed to co-author a PLAN.md (v2
  // "Draft a plan with Claude" helper). Assisted authoring — the human drives it;
  // when they commit PLAN.md, pre-flight re-detects it and Launch enables.
  app.post("/api/autonomous/draft-plan", async (req, reply) => {
    if (!sessions) {
      reply.code(503);
      return { error: "Session manager unavailable." };
    }
    const body = (req.body ?? {}) as { projectDir?: string };
    const projectDir = (body.projectDir ?? "").trim();
    try {
      if (!projectDir || !fs.statSync(projectDir).isDirectory()) throw new Error();
    } catch {
      reply.code(400);
      return { error: `Project directory doesn't exist: ${projectDir}` };
    }
    const promptPath = writePlanAuthoringPrompt();
    const session = sessions.create({ cwd: projectDir, initialCommand: buildDraftPlanCommand(promptPath) });
    return sessions.info(session);
  });

  // Create a tab and start its supervisor. (Step 15 routes this through the full
  // launch sequence — tag, state dir, gitignore — gated on pre-flight.)
  app.post("/api/autonomous", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<CreateTabInput>;

    const taskName = (body.taskName ?? "").trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(taskName)) {
      reply.code(400);
      return { error: "Task name is required and must be kebab-case (letters, numbers, dashes)." };
    }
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

    const record = createTab({
      taskName,
      projectDir,
      addDirs: Array.isArray(body.addDirs) ? body.addDirs : [],
      model: body.model,
      budgetUsd: body.budgetUsd ?? null,
      extraAllowRules: body.extraAllowRules,
    });
    return record;
  });

  // Pre-flight validation for the new-tab dialog (R6). Gate Launch on canLaunch.
  app.post("/api/autonomous/preflight", async (req, reply) => {
    const body = (req.body ?? {}) as { projectDir?: string; addDirs?: string[] };
    const projectDir = (body.projectDir ?? "").trim();
    if (!projectDir) {
      reply.code(400);
      return { error: "A project directory is required." };
    }
    return runPreflight(projectDir, Array.isArray(body.addDirs) ? body.addDirs : []);
  });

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

  // Full launch (R7): pre-flight gate → rollback tag + state dir + gitignore + UUID
  // → start the supervisor. This is the real entry point the new-tab dialog uses.
  app.post("/api/autonomous/launch", async (req, reply) => {
    const body = (req.body ?? {}) as Partial<CreateTabInput> & { seedProgress?: boolean };
    const taskName = (body.taskName ?? "").trim();
    if (!/^[a-z0-9][a-z0-9-]*$/.test(taskName)) {
      reply.code(400);
      return { error: "Task name is required and must be kebab-case (letters, numbers, dashes)." };
    }
    const projectDir = (body.projectDir ?? "").trim();
    try {
      if (!projectDir || !fs.statSync(projectDir).isDirectory()) throw new Error();
    } catch {
      reply.code(400);
      return { error: `Project directory doesn't exist: ${projectDir}` };
    }

    const addDirs = Array.isArray(body.addDirs) ? body.addDirs : [];
    const pf = await runPreflight(projectDir, addDirs);
    if (!pf.canLaunch) {
      reply.code(400);
      return { error: "Pre-flight has blocking (❌) checks — resolve them before launch.", preflight: pf };
    }

    const sessionId = crypto.randomUUID();
    let launchTag: string;
    try {
      ({ launchTag } = prepareLaunch({
        projectDir,
        taskName,
        sessionId,
        seedProgress: body.seedProgress === true && pf.seedable,
        now: Math.floor(Date.now() / 1000),
      }));
    } catch (err) {
      reply.code(500);
      return { error: `Launch setup failed: ${(err as Error).message}` };
    }

    writeAddDirs(projectDir, addDirs); // remember these grants for next time this project launches

    return createTab({
      taskName,
      projectDir,
      addDirs,
      model: body.model,
      budgetUsd: body.budgetUsd ?? null,
      extraAllowRules: body.extraAllowRules,
      sessionId,
      launchTag,
    });
  });

  // Append the discipline block to the user-global CLAUDE.md if missing (R6.6).
  // Idempotent + heading-match: never clobbers an existing (possibly shorter) section.
  app.post("/api/autonomous/discipline", async () => appendDiscipline());

  // Scaffold PLAN.md + PROGRESS.md from templates into a target dir (R12).
  app.post("/api/autonomous/scaffold", async (req, reply) => {
    const body = (req.body ?? {}) as { projectDir?: string };
    const projectDir = (body.projectDir ?? "").trim();
    try {
      if (!projectDir || !fs.statSync(projectDir).isDirectory()) throw new Error();
    } catch {
      reply.code(400);
      return { error: `Project directory doesn't exist: ${projectDir}` };
    }
    const result = scaffoldProject(projectDir);
    if (result.conflict) {
      reply.code(409);
      return { error: `Won't overwrite existing ${result.conflict} — edit it instead.` };
    }
    return result;
  });

  // Remembered --add-dir grants for a project + its sibling folders (quick-pick candidates).
  app.get("/api/autonomous/adddirs", async (req) => {
    const projectDir = ((req.query as { projectDir?: string }).projectDir ?? "").trim();
    if (!projectDir) return { remembered: [], siblings: [] };
    return { remembered: readAddDirs(projectDir), siblings: siblingDirs(projectDir) };
  });

  // Autonomous-capable repos among the user's recent folders (for the dialog quick-pick).
  app.get("/api/autonomous/ready", async () => {
    const existing = readState().recentFolders.filter((f) => {
      try {
        return fs.statSync(f).isDirectory();
      } catch {
        return false;
      }
    });
    return { repos: listAutonomousRepos(existing) };
  });

  app.get("/api/autonomous", async () => listTabs());

  app.get("/api/autonomous/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const record = getTab(id);
    if (!record) {
      reply.code(404);
      return { error: "No such autonomous tab." };
    }
    return record;
  });

  // Relaunch a persisted/stopped run with its pinned UUID (R9). --resume continues
  // the conversation rather than restarting.
  app.post("/api/autonomous/:id/relaunch", async (req, reply) => {
    const { id } = req.params as { id: string };
    const record = relaunchTab(id);
    if (!record) {
      reply.code(404);
      return { error: "No such autonomous tab." };
    }
    return record;
  });

  // R5 controls. pause/resume/kill act on the live manager; rollback resets the repo.
  for (const action of ["pause", "resume", "kill"] as const) {
    app.post(`/api/autonomous/:id/${action}`, async (req, reply) => {
      const { id } = req.params as { id: string };
      const fn = { pause: pauseTab, resume: resumeTab, kill: killTab }[action];
      const record = await fn(id);
      if (!record) {
        reply.code(404);
        return { error: "No such autonomous tab (or its supervisor isn't live)." };
      }
      return record;
    });
  }

  app.get("/api/autonomous/:id/rollback-preview", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await previewRollback(id);
    if ("error" in result) {
      reply.code(result.error === "No such autonomous tab." ? 404 : 400);
      return result;
    }
    return result;
  });

  app.post("/api/autonomous/:id/rollback", async (req, reply) => {
    const { id } = req.params as { id: string };
    const result = await rollbackTab(id);
    if ("error" in result) {
      reply.code(400);
      return result;
    }
    return result;
  });

  // Live state files for the R4 side pane. blockersPresent is the feature's most
  // important signal — the UI surfaces it prominently.
  app.get("/api/autonomous/:id/files", async (req, reply) => {
    const { id } = req.params as { id: string };
    const record = getTab(id);
    if (!record) {
      reply.code(404);
      return { error: "No such autonomous tab." };
    }
    const read = (name: string): string | null => {
      try {
        return fs.readFileSync(path.join(record.projectDir, name), "utf8");
      } catch {
        return null;
      }
    };
    const progress = read("PROGRESS.md");
    return {
      plan: read("PLAN.md"),
      progress,
      blockersPresent: progress ? hasBlockers(progress) : false,
    };
  });
}
