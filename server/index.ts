import Fastify from "fastify";
import fastifyStatic from "@fastify/static";
import { WebSocketServer, WebSocket } from "ws";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { SessionManager } from "./sessionManager.js";
import { readState, writeState, rememberFolder } from "./stateStore.js";
import { registerLauncherRoutes, validateDirPath, workspaceRoot } from "./launcher.js";
import { pruneOldImages, registerImageRoutes } from "./images.js";
import { registerWorkspaceRoutes } from "./workspaces.js";
import { registerAutonomousRoutes } from "./autonomous/routes.js";
import { attachAutonomousViewer } from "./autonomous/manager.js";
import { getManager, getTab, loadPersisted, shutdownAutonomous } from "./autonomous/registry.js";
import { autonomousStatus } from "./autonomous/discovery.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ---------------------------------------------------------------------------
// Safety: this app spawns real shells. It must only ever listen on loopback.
// ---------------------------------------------------------------------------
const HOST = (process.env.MULTICLAUDE_HOST ?? "127.0.0.1").toLowerCase();
const PORT = Number(process.env.MULTICLAUDE_PORT ?? 3001);

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);
const UNSAFE_HOST = process.env.MULTICLAUDE_UNSAFE_HOST === "1";

/** This machine's own LAN IPv4/IPv6 addresses (for LAN access). */
function ownAddresses(): string[] {
  const addrs: string[] = [];
  for (const ifaces of Object.values(os.networkInterfaces())) {
    for (const i of ifaces ?? []) if (!i.internal) addrs.push(i.address.toLowerCase());
  }
  return addrs;
}

if (!LOOPBACK_HOSTS.has(HOST)) {
  if (UNSAFE_HOST) {
    console.warn("");
    console.warn("############################################################");
    console.warn("##  WARNING: multiclaude is binding to a NON-LOOPBACK     ##");
    console.warn(`##  address (${HOST}). Anyone who can reach this          `);
    console.warn("##  port gets a SHELL ON THIS MACHINE. Make sure you      ##");
    console.warn("##  understand exactly who can reach it.                  ##");
    console.warn("############################################################");
    console.warn("");
  } else {
    console.error(
      `Refusing to start: MULTICLAUDE_HOST=${HOST} is not a loopback address.\n` +
        `This app gives anyone who can connect a shell on this machine.\n` +
        `Set MULTICLAUDE_UNSAFE_HOST=1 only if you really mean to do this.`
    );
    process.exit(1);
  }
}

const sessions = new SessionManager();
const app = Fastify({ logger: false, bodyLimit: 25 * 1024 * 1024 });

// ---------------------------------------------------------------------------
// Cross-origin defence. Binding to loopback stops other machines, but NOT
// other websites: a browser will happily open a cross-origin WebSocket, so a
// malicious page you visit could otherwise connect to /ws and spawn a shell.
// Require a full authority and origin, including the configured port.
const LAN_MODE = UNSAFE_HOST && !LOOPBACK_HOSTS.has(HOST);
// In LAN mode also accept this machine's own IPs and its hostname (http://<pc-name>:PORT).
// A DNS-rebinding page carries its *own* domain in Host, so it's still refused.
const addresses = [...LOOPBACK_HOSTS, ...(LAN_MODE ? [...ownAddresses(), os.hostname().toLowerCase()] : [])];
const allowedHosts = new Set(
  addresses.filter((address) => !address.includes("%")).map((address) => {
    const host = address.includes(":") ? `[${address}]` : address;
    return PORT === 80 ? host : `${host}:${PORT}`;
  })
);
const allowedOrigins = new Set([...allowedHosts].map((host) => `http://${host}`));
if (PORT === 80) for (const host of [...allowedHosts]) allowedHosts.add(`${host}:80`);
if (process.env.npm_lifecycle_event === "dev") {
  allowedOrigins.add("http://127.0.0.1:5173"); // vite.config.ts
  allowedOrigins.add("http://localhost:5173");
}

function isAllowedWsRequest(req: { headers: Record<string, unknown> }): boolean {
  const { host, origin } = req.headers;
  if (typeof host !== "string" || !allowedHosts.has(host.toLowerCase())) return false;
  return origin === undefined || (typeof origin === "string" && allowedOrigins.has(origin));
}

// Same cross-origin rule for the REST API (defence-in-depth: JSON bodies
// already force a CORS preflight the browser blocks, but this also covers
// any future endpoint and simple GETs).
app.addHook("onRequest", async (req, reply) => {
  if (!isAllowedWsRequest(req)) {
    reply.code(403).send({ error: "Cross-origin request refused" });
    return;
  }
  // API responses are live state — never let a browser cache them.
  if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
});

// In production (`npm run build` then `npm start`) the server also serves the
// built web UI. In dev, Vite serves the UI on :5173 and proxies to us instead.
const webDist = path.resolve(__dirname, "../../web/dist");
if (fs.existsSync(webDist)) {
  app.register(fastifyStatic, { root: webDist });
}

// ---------------------------------------------------------------------------
// REST API: sessions
// ---------------------------------------------------------------------------

// Whether the server is exposed beyond loopback (LAN mode), and where.
const LAN_URLS = LAN_MODE
  ? ownAddresses()
      .filter((a) => a.includes("."))
      .map((a) => `http://${a}:${PORT}`)
  : [];

app.get("/api/health", async () => ({
  ok: true,
  shell: sessions.shellFriendly,
  pid: process.pid,
  uptimeSeconds: Math.round(process.uptime()),
  lan: LAN_MODE,
  lanUrls: LAN_URLS,
  workspaceRoot,
  sessions: sessions.list(),
}));

app.get("/api/sessions", async () => sessions.list());

// Recent workspaces for the home-screen tiles: recently-used folders that
// still exist, newest first, flagged if they're git repos.
app.get("/api/recent", async () => {
  return readState()
    .recentFolders.filter((f) => {
      try {
        return fs.statSync(f).isDirectory();
      } catch {
        return false;
      }
    })
    .map((f) => ({
      path: f,
      name: path.basename(f) || f,
      isRepo: fs.existsSync(path.join(f, ".git")),
      autonomous: autonomousStatus(f).status, // "completed" | "ready" | "drafting" | "none"
    }));
});

// Clear the recent-workspaces history shown on the home screen.
app.delete("/api/recent", async () => {
  const state = readState();
  state.recentFolders = [];
  writeState(state);
  return { ok: true };
});

// Workspace restore: sessions that were alive when the server last stopped and
// aren't running now. The browser offers to bring them back on load.
app.get("/api/sessions/restorable", async () => sessions.restorableSpecs());

app.post("/api/sessions/restore", async () => {
  const { restored, failed } = sessions.restore();
  return {
    restored: restored.map((s) => sessions.info(s)),
    failed: failed.map(({ id, cwd, title, reason }) => ({ id, cwd, title, reason })),
  };
});

app.post("/api/sessions/restore/dismiss", async () => {
  sessions.dismissRestore();
  return { ok: true };
});

app.post("/api/sessions", async (req, reply) => {
  const body = (req.body ?? {}) as {
    cwd?: string;
    autoClaude?: boolean;
    worktree?: string | null;
    skipPermissions?: boolean;
  };
  let cwd: string | undefined;
  if (body.cwd !== undefined) {
    const dir = validateDirPath(body.cwd, { requireAbsolute: true });
    if (!dir) {
      reply.code(400);
      return { error: "Choose an existing folder on a local drive." };
    }
    cwd = dir;
  }

  // "Auto-start claude" types `claude` into the fresh shell; the worktree
  // option makes it `claude --worktree <name>` so parallel sessions on the
  // same repo don't collide.
  let initialCommand: string | undefined;
  if (body.autoClaude) {
    const flags = body.skipPermissions ? " --dangerously-skip-permissions" : "";
    if (body.worktree) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,49}$/.test(body.worktree)) {
        reply.code(400);
        return { error: "Worktree name must start with a letter or number and may only contain letters, numbers, dots, dashes" };
      }
      initialCommand = `claude --worktree ${body.worktree}${flags}`;
    } else {
      initialCommand = `claude${flags}`;
    }
  }

  try {
    const session = sessions.create({ cwd, initialCommand });
    return { ...sessions.info(session), warning: cwd ? rememberFolder(cwd) : undefined };
  } catch (err) {
    reply.code(500);
    return { error: `Couldn't start ${sessions.shellFriendly}: ${(err as Error).message}` };
  }
});

const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;

// Recover a saved session when a viewer stays open across a server restart.
app.post("/api/sessions/:id/ensure", async (req, reply) => {
  const { id } = req.params as { id: string };
  if (!SESSION_ID.test(id)) {
    reply.code(400);
    return { error: "Invalid session id" };
  }
  const { cwd } = (req.body ?? {}) as { cwd?: unknown };
  if (cwd !== undefined && !validateDirPath(cwd, { requireAbsolute: true })) {
    reply.code(400);
    return { error: "Choose an existing folder on a local drive." };
  }
  try {
    const result = sessions.ensure(id);
    if (!result) {
      reply.code(404);
      return { error: "This session has ended. Close its tab or open a new session." };
    }
    return { ...sessions.info(result.session), created: result.created };
  } catch (err) {
    reply.code(500);
    return { error: `Couldn't start ${sessions.shellFriendly}: ${(err as Error).message}` };
  }
});

// Broadcast a command to every live session, or only to the sessions listed
// in `ids`. Presses Enter after it unless enter:false (used for control
// sequences like Ctrl-C).
app.post("/api/broadcast", async (req, reply) => {
  const body = (req.body ?? {}) as { command?: string; enter?: boolean; ids?: unknown };
  const command = typeof body.command === "string" ? body.command : "";
  const enter = body.enter !== false;
  let ids: Set<string> | undefined;
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || !body.ids.every((x) => typeof x === "string")) {
      reply.code(400);
      return { error: "The list of sessions to send to wasn't understood." };
    }
    if (body.ids.length === 0) {
      reply.code(400);
      return { error: "Pick at least one session to send to." };
    }
    ids = new Set(body.ids as string[]);
  }
  const count = sessions.writeAll(`${command}${enter ? "\r" : ""}`, ids);
  return { ok: true, sent: count };
});

// Kill everything at once (all kills run in parallel, responds when done).
app.delete("/api/sessions", async () => {
  const ids = sessions.list().map((s) => s.id);
  const results = await Promise.all(ids.map(async (id) => ({ id, result: await sessions.kill(id) })));
  const failed = results.filter(({ result }) => result === "unconfirmed").map(({ id }) => id);
  const killedIds = results.filter(({ result }) => result !== "unconfirmed").map(({ id }) => id);
  return { ok: failed.length === 0, killed: killedIds.length, killedIds, failed };
});

// Point a session at a folder (right-click a tab → browse). cd's the shell and
// renames the tab to the folder.
app.post("/api/sessions/:id/cd", async (req, reply) => {
  const { id } = req.params as { id: string };
  const body = (req.body ?? {}) as { path?: string };
  const dir = validateDirPath(body.path, { requireAbsolute: true });
  if (!dir) {
    reply.code(400);
    return { error: "Choose an existing folder on a local drive." };
  }
  const session = sessions.changeDir(id, dir);
  if (!session) {
    reply.code(404);
    return { error: "Session not found or already exited" };
  }
  return { ...sessions.info(session), warning: rememberFolder(dir) };
});

app.delete("/api/sessions/:id", async (req, reply) => {
  const { id } = req.params as { id: string };
  // Resolves once the process has actually exited, so the client's next
  // session list is accurate immediately.
  const result = await sessions.kill(id);
  if (result === "unconfirmed") {
    reply.code(503);
    return { error: "Couldn't confirm the shell exited. It may still be running. Try killing it again from Sessions." };
  }
  return { ok: true };
});

// ---------------------------------------------------------------------------
// REST API: persisted state (layout, settings, recent folders)
// ---------------------------------------------------------------------------

registerLauncherRoutes(app);
registerWorkspaceRoutes(app, sessions);
registerImageRoutes(app);
registerAutonomousRoutes(app, sessions);
loadPersisted(); // bring back autonomous tabs from a previous run (offered for relaunch)
pruneOldImages();
// Prune again daily so a long-running (autostarted) server doesn't hoard images.
setInterval(pruneOldImages, 24 * 60 * 60 * 1000).unref();

app.get("/api/state", async () => readState());

app.put("/api/state", async (req, reply) => {
  const body = (req.body ?? {}) as {
    layout?: unknown;
    settings?: { fontSize?: number; scrollback?: number };
  };
  const state = readState();
  if (body.layout !== undefined) state.layout = body.layout;
  if (body.settings) {
    if (body.settings.fontSize !== undefined && Number.isFinite(body.settings.fontSize)) {
      state.settings.fontSize = Math.min(32, Math.max(8, body.settings.fontSize));
    }
    if (body.settings.scrollback !== undefined && Number.isFinite(body.settings.scrollback)) {
      state.settings.scrollback = Math.min(200_000, Math.max(200, body.settings.scrollback));
    }
  }
  try {
    writeState(state);
    return { ok: true };
  } catch (err) {
    console.error("multiclaude: couldn't save app state:", (err as Error).message);
    reply.code(503);
    return { error: "Couldn't save multiclaude's state file. Try again in a moment." };
  }
});

// ---------------------------------------------------------------------------
// WebSocket: one connection per attached terminal pane.
// Client → server: {type:"input", data} | {type:"resize", cols, rows}
// Server → client: {type:"ready", shell} | {type:"replay"|"output", data} | {type:"exit", code}
// ---------------------------------------------------------------------------
const wss = new WebSocketServer({ noServer: true });
const MAX_VIEWER_BUFFER = 4 * 1024 * 1024;
const HEARTBEAT_MS = 30_000;

// ---------------------------------------------------------------------------
// WebSocket: one connection per attached Autonomous tab.
// Server → client: {type:"ready"} | {type:"replay", events, status}
//                | {type:"event", event} | {type:"status", status}
// ---------------------------------------------------------------------------
const autonomousWss = new WebSocketServer({ noServer: true });

autonomousWss.on("connection", (ws: WebSocket, tabId: string) => {
  ws.on("error", () => ws.terminate());
  const manager = getManager(tabId);
  if (!manager) {
    // A reopened run has a record but no live supervisor (server restarted, or the
    // run finished). That's not an error — say what it is and what to do about it.
    const known = getTab(tabId);
    ws.send(
      JSON.stringify({
        type: "error",
        message: known
          ? `This run isn't live right now (last state: ${known.state}). Click Resume to continue it from where it left off — its session and history are intact.`
          : "No such autonomous run — it may have been removed.",
      }),
    );
    ws.close();
    return;
  }
  attachAutonomousViewer(ws, manager);
});

wss.on("connection", (ws: WebSocket, sessionId: string) => {
  ws.on("error", () => ws.terminate());
  const session = sessions.get(sessionId);
  if (!session || session.exited) {
    ws.close(1008, "Session has ended");
    return;
  }

  const send = (message: object) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const payload = JSON.stringify(message);
    if (ws.bufferedAmount + Buffer.byteLength(payload) > MAX_VIEWER_BUFFER) {
      ws.terminate();
      return;
    }
    ws.send(payload);
  };

  let alive = true;
  ws.on("pong", () => { alive = true; });
  const heartbeat = setInterval(() => {
    if (!alive) {
      ws.terminate();
      return;
    }
    alive = false;
    ws.ping();
  }, HEARTBEAT_MS);
  heartbeat.unref();

  const { scrollback, detach } = sessions.attach(
    sessionId,
    (data) => send({ type: "output", data }),
    (code) => {
      send({ type: "exit", code });
      ws.close();
    }
  );

  send({ type: "ready", shell: sessions.shellFriendly });
  send({ type: "replay", data: scrollback });

  ws.on("message", (raw) => {
    let msg: { type?: string; data?: string; cols?: number; rows?: number };
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || sessions.get(sessionId) !== session) return;
    if (msg.type === "input" && typeof msg.data === "string") {
      sessions.write(sessionId, msg.data);
    } else if (
      msg.type === "resize" &&
      typeof msg.cols === "number" &&
      typeof msg.rows === "number"
    ) {
      sessions.resize(sessionId, msg.cols, msg.rows);
    }
  });

  ws.on("close", () => {
    clearInterval(heartbeat);
    detach();
  });
});

async function main() {
  await app.listen({ host: HOST, port: PORT });

  // Attach the WebSocket servers to Fastify's HTTP server:
  //   /ws?session=<id>            → a terminal pane
  //   /ws/autonomous?tab=<id>     → an autonomous tab's event + status stream
  app.server.on("upgrade", (req, socket, head) => {
    // Reject cross-origin / non-loopback WebSocket attempts before spawning
    // anything — see isAllowedWsRequest above.
    if (!isAllowedWsRequest(req)) {
      socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
      socket.destroy();
      return;
    }
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://localhost");
    } catch {
      socket.destroy();
      return;
    }
    if (url.pathname === "/ws") {
      const sessionId = url.searchParams.get("session") ?? "";
      if (!SESSION_ID.test(sessionId)) {
        socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
        return;
      }
      if (!sessions.get(sessionId)) {
        socket.end("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, sessionId));
    } else if (url.pathname === "/ws/autonomous") {
      const tabId = url.searchParams.get("tab") ?? "";
      autonomousWss.handleUpgrade(req, socket, head, (ws) => autonomousWss.emit("connection", ws, tabId));
    } else {
      socket.destroy();
    }
  });

  console.log(`multiclaude server listening on http://${HOST}:${PORT}`);
  console.log(`shell: ${sessions.shellFriendly}`);
  if (UNSAFE_HOST) {
    console.log("reachable from your LAN at:");
    for (const a of ownAddresses().filter((a) => a.includes("."))) {
      console.log(`  http://${a}:${PORT}`);
    }
    console.log("(Windows Firewall may need an inbound rule allowing this port.)");
  }
}

// Clean shutdown: kill child shells so we don't leave orphaned PowerShell
// processes behind.
function shutdown() {
  console.log("\nshutting down — killing sessions...");
  sessions.flushManifest(); // persist the current sessions so they can be restored
  sessions.killAll();
  shutdownAutonomous();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

// Backstop: for a local single-user tool, a logged survivor beats a silent
// death. Log stray errors and keep the server (and everyone's sessions) up
// rather than letting one bad async throw take everything down.
process.on("uncaughtException", (err) => {
  console.error("multiclaude: uncaught exception (server kept running):", err);
});
process.on("unhandledRejection", (reason) => {
  console.error("multiclaude: unhandled rejection (server kept running):", reason);
});

main().catch((err) => {
  console.error("Failed to start server:", err);
  process.exit(1);
});
