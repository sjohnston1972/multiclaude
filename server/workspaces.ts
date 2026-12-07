import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import type { FastifyInstance } from "fastify";
import { dataDir } from "./stateStore.js";
import { validateDirPath } from "./launcher.js";
import type { SessionManager } from "./sessionManager.js";

/**
 * Saved workspaces: a named snapshot of a layout — which folders were open,
 * what each one started with (e.g. `claude --dangerously-skip-permissions`),
 * the tab names, and how the panes were split — so one click reopens it all.
 *
 * Only folders, tab names and the layout come from the browser. The startup
 * command of each pane is read from the live session on the server, so the
 * browser can never store an arbitrary command to be run later.
 */

export interface WorkspacePane {
  cwd: string;
  initialCommand?: string;
  name: string;
}

export interface Workspace {
  id: string;
  name: string;
  savedAt: number;
  panes: WorkspacePane[];
  /** flexlayout JSON; terminal tabs carry `config: { pane: <index into panes> }`. */
  layout: unknown;
}

const MAX_PANES = 20;
const MAX_NAME = 60;
const workspacesFile = () => path.join(dataDir, "workspaces.json");

export function readWorkspaces(): Workspace[] {
  try {
    const raw = JSON.parse(fs.readFileSync(workspacesFile(), "utf8"));
    return Array.isArray(raw)
      ? raw.filter(
          (w) =>
            w &&
            typeof w.id === "string" &&
            typeof w.name === "string" &&
            Array.isArray(w.panes) &&
            w.layout &&
            typeof w.layout === "object"
        )
      : [];
  } catch {
    return [];
  }
}

function writeWorkspaces(list: Workspace[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  const tmp = workspacesFile() + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(list, null, 2));
  fs.renameSync(tmp, workspacesFile());
}

type JsonNode = { type?: unknown; children?: unknown; [k: string]: unknown };

const isObj = (x: unknown): x is JsonNode => !!x && typeof x === "object" && !Array.isArray(x);

/**
 * Walk a flexlayout tree, letting `mapTab` replace each tab (or drop it by
 * returning null). Node ids are removed so a reopened layout can never clash
 * with tabs already on screen; a tabset's "selected" index is kept in range.
 */
function mapTabs(node: unknown, mapTab: (tab: JsonNode) => JsonNode | null): JsonNode | null {
  if (!isObj(node)) return null;
  const { id: _id, ...rest } = node;
  if (rest.type === "tab") return mapTab(rest);
  const out: JsonNode = { ...rest };
  if (Array.isArray(node.children)) {
    const kids = node.children
      .map((c) => mapTabs(c, mapTab))
      .filter((c): c is JsonNode => c !== null);
    out.children = kids;
    if (rest.type === "tabset" && typeof out.selected === "number") {
      out.selected = Math.min(out.selected, Math.max(kids.length - 1, 0));
    }
  }
  return out;
}

export interface LiveLookup {
  (sessionId: string): { cwd: string; initialCommand?: string } | undefined;
}

/**
 * Turn the browser's current layout into a saved workspace: every terminal
 * tab whose session is still live becomes a pane; autonomous tabs and border
 * panels are left out (they belong to a run, not to a project's layout).
 */
export function captureWorkspace(
  modelJson: unknown,
  lookup: LiveLookup
): { panes: WorkspacePane[]; layout: JsonNode } | { error: string } {
  if (!isObj(modelJson) || !isObj(modelJson.layout)) {
    return { error: "The layout to save wasn't understood." };
  }
  const panes: WorkspacePane[] = [];
  const layout = mapTabs(modelJson.layout, (tab) => {
    if (tab.component !== "terminal" || !isObj(tab.config)) return null;
    const sid = tab.config.sessionId;
    const live = typeof sid === "string" ? lookup(sid) : undefined;
    if (!live || panes.length >= MAX_PANES) return null;
    const name = typeof tab.name === "string" && tab.name.trim() ? tab.name.trim().slice(0, 100) : path.basename(live.cwd);
    panes.push({ cwd: live.cwd, initialCommand: live.initialCommand, name });
    return { ...tab, name, config: { pane: panes.length - 1 } };
  });
  if (!layout || panes.length === 0) {
    return { error: "There are no open terminal sessions to save." };
  }
  return {
    panes,
    layout: { global: isObj(modelJson.global) ? modelJson.global : {}, borders: [], layout },
  };
}

/**
 * Fill a saved layout with real sessions. `sessionFor(i)` returns the session
 * started for pane i, or null if that pane was skipped (its tab is dropped).
 */
export function instantiateLayout(
  saved: unknown,
  sessionFor: (pane: number) => { id: string; cwd: string } | null
): JsonNode | null {
  if (!isObj(saved)) return null;
  const layout = mapTabs(saved.layout, (tab) => {
    const pane = isObj(tab.config) ? tab.config.pane : undefined;
    if (tab.component !== "terminal" || typeof pane !== "number") return null;
    const s = sessionFor(pane);
    return s ? { ...tab, config: { sessionId: s.id, cwd: s.cwd } } : null;
  });
  return layout ? { global: isObj(saved.global) ? saved.global : {}, borders: [], layout } : null;
}

export function registerWorkspaceRoutes(app: FastifyInstance, sessions: SessionManager): void {
  const summary = (w: Workspace) => ({
    id: w.id,
    name: w.name,
    savedAt: w.savedAt,
    panes: w.panes.map((p) => ({ cwd: p.cwd, name: p.name, claude: /^claude\b/.test(p.initialCommand ?? "") })),
  });

  app.get("/api/workspaces", async () => readWorkspaces().map(summary));

  // Save the current layout under a name. Saving with an existing name
  // (ignoring case) replaces that workspace.
  app.post("/api/workspaces", async (req, reply) => {
    const body = (req.body ?? {}) as { name?: unknown; layout?: unknown };
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name || name.length > MAX_NAME) {
      reply.code(400);
      return { error: `Give the workspace a name (up to ${MAX_NAME} characters).` };
    }
    const captured = captureWorkspace(body.layout, (sid) => {
      const s = sessions.get(sid);
      return s && !s.exited ? { cwd: s.cwd, initialCommand: s.initialCommand } : undefined;
    });
    if ("error" in captured) {
      reply.code(400);
      return captured;
    }
    const list = readWorkspaces();
    const existing = list.find((w) => w.name.toLowerCase() === name.toLowerCase());
    const ws: Workspace = {
      id: existing?.id ?? crypto.randomBytes(4).toString("hex"),
      name,
      savedAt: Date.now(),
      ...captured,
    };
    try {
      writeWorkspaces([ws, ...list.filter((w) => w.id !== ws.id)]);
    } catch (err) {
      reply.code(500);
      return { error: `Couldn't save the workspace: ${(err as Error).message}` };
    }
    return { ...summary(ws), replaced: !!existing };
  });

  // Start a fresh session for every pane and hand back the layout to show.
  app.post("/api/workspaces/:id/open", async (req, reply) => {
    const { id } = req.params as { id: string };
    const ws = readWorkspaces().find((w) => w.id === id);
    if (!ws) {
      reply.code(404);
      return { error: "That workspace no longer exists." };
    }
    const warnings: string[] = [];
    const started: ({ id: string; cwd: string } | null)[] = [];
    const infos = [];
    for (const pane of ws.panes.slice(0, MAX_PANES)) {
      const dir = validateDirPath(pane.cwd, { requireAbsolute: true });
      if (!dir) {
        warnings.push(`Skipped "${pane.name}" — its folder ${pane.cwd} no longer exists.`);
        started.push(null);
        continue;
      }
      try {
        const s = sessions.create({ cwd: dir, initialCommand: pane.initialCommand });
        started.push({ id: s.id, cwd: s.cwd });
        infos.push(sessions.info(s));
      } catch (err) {
        warnings.push(`Couldn't start "${pane.name}": ${(err as Error).message}`);
        started.push(null);
      }
    }
    if (infos.length === 0) {
      reply.code(400);
      return { error: warnings.join(" ") || "This workspace has no panes to open." };
    }
    const layout = instantiateLayout(ws.layout, (i) => started[i] ?? null);
    return { layout, sessions: infos, warnings };
  });

  app.delete("/api/workspaces/:id", async (req) => {
    const { id } = req.params as { id: string };
    const list = readWorkspaces();
    writeWorkspaces(list.filter((w) => w.id !== id));
    return { ok: true };
  });
}
