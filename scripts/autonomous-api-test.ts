// Verifies the autonomous REST routes (Step 7): create → {id,state}, list, get,
// and the error envelope on bad input. In-process via Fastify's app.inject() —
// no external server, no port, stub injected through the registry seam.
// Run with:  npx tsx scripts/autonomous-api-test.ts

import Fastify from "fastify";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerAutonomousRoutes } from "../server/autonomous/routes.js";
import { __setSpawnOverride, __resetForTests } from "../server/autonomous/registry.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stub = path.join(__dirname, "_stub", "fake-claude.mjs");

let failures = 0;
const check = (name: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};

// A valid project dir the integrity guard is happy with.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-api-"));
fs.writeFileSync(path.join(dir, "PLAN.md"), "1. do a thing\n");
fs.writeFileSync(path.join(dir, "PROGRESS.md"), "## Blockers\n");

process.env.STUB_SCENARIO = "done"; // created tabs settle quickly, no runaway loop
process.env.MULTICLAUDE_AUTONOMOUS_FILE = path.join(dir, "autonomous.json"); // isolate persistence
__setSpawnOverride({ command: process.execPath, args: [stub] });

const app = Fastify();
registerAutonomousRoutes(app);

// create
const created = await app.inject({ method: "POST", url: "/api/autonomous", payload: { taskName: "my-task", projectDir: dir } });
const createdBody = created.json();
check("create → 200", created.statusCode === 200, String(created.statusCode));
check("create returns id + state", typeof createdBody.id === "string" && typeof createdBody.state === "string", JSON.stringify(createdBody));
check("create pins a session UUID", /^[0-9a-f-]{36}$/.test(createdBody.sessionId), createdBody.sessionId);
const id = createdBody.id;

// list
const list = await app.inject({ url: "/api/autonomous" });
check("list → 200 and includes the tab", list.statusCode === 200 && list.json().some((t: { id: string }) => t.id === id));

// get one
const one = await app.inject({ url: `/api/autonomous/${id}` });
check("get one → 200 with state", one.statusCode === 200 && typeof one.json().state === "string");

// get missing → 404
const missing = await app.inject({ url: "/api/autonomous/nope123" });
check("get unknown → 404 + error", missing.statusCode === 404 && typeof missing.json().error === "string");

// bad create: missing taskName → 400
const bad1 = await app.inject({ method: "POST", url: "/api/autonomous", payload: { projectDir: dir } });
check("missing taskName → 400 + error", bad1.statusCode === 400 && typeof bad1.json().error === "string");

// bad create: non-existent dir → 400
const bad2 = await app.inject({ method: "POST", url: "/api/autonomous", payload: { taskName: "x", projectDir: path.join(dir, "nope") } });
check("bad projectDir → 400 + error", bad2.statusCode === 400 && typeof bad2.json().error === "string");

// B11: UNC paths rejected across autonomous endpoints, leading '-' rejected in model/addDirs
for (const [method, url, payload] of [
  ["POST", "/api/autonomous", { taskName: "unc-task", projectDir: "\\\\evil\\share" }],
  ["POST", "/api/autonomous/preflight", { projectDir: "\\\\evil\\share" }],
  ["POST", "/api/autonomous/arm", { projectDir: "\\\\evil\\share" }],
  ["POST", "/api/autonomous/launch", { taskName: "unc-task", projectDir: "\\\\evil\\share" }],
  ["POST", "/api/autonomous/scaffold", { projectDir: "\\\\evil\\share" }],
] as const) {
  const r = await app.inject({ method, url, payload });
  check(`${url} rejects UNC path → 400`, r.statusCode === 400, String(r.statusCode));
}
const uncAdd = await app.inject({ url: `/api/autonomous/adddirs?projectDir=${encodeURIComponent("\\\\evil\\share")}` });
check("/api/autonomous/adddirs rejects UNC path → 400", uncAdd.statusCode === 400, String(uncAdd.statusCode));

const dashModel = await app.inject({ method: "POST", url: "/api/autonomous", payload: { taskName: "opt-task", projectDir: dir, model: "--dangerously-skip-permissions" } });
check("leading '-' model rejected → 400", dashModel.statusCode === 400, String(dashModel.statusCode));

const dashAddDir = await app.inject({ method: "POST", url: "/api/autonomous", payload: { taskName: "opt-task", projectDir: dir, addDirs: ["-p"] } });
check("leading '-' addDir rejected → 400", dashAddDir.statusCode === 400, String(dashAddDir.statusCode));

const uncAddDir = await app.inject({ method: "POST", url: "/api/autonomous/preflight", payload: { projectDir: dir, addDirs: ["\\\\evil\\share"] } });
check("UNC addDir in preflight rejected → 400", uncAddDir.statusCode === 400, String(uncAddDir.statusCode));

__resetForTests();
await app.close();
// Best-effort temp cleanup — a just-killed child can briefly hold the cwd on Windows.
await new Promise((r) => setTimeout(r, 300));
try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  /* OS will reap the temp dir later */
}

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
process.exit(failures === 0 ? 0 : 1);
