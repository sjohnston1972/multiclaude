// Verifies B10: GitHub picker distinguishes same-named repos by their origin
// remote, falls back to <name>-<owner>, and rejects "." / ".." / leading "-".
// Run with:  npx tsx scripts/github-clone-test.ts

import Fastify from "fastify";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ws = fs.mkdtempSync(path.join(os.tmpdir(), "mc-gh-ws-"));
process.env.MULTICLAUDE_WORKSPACES = ws;

// Dynamic import AFTER setting MULTICLAUDE_WORKSPACES so workspaceRoot picks it up.
const {
  isValidRepoComponent,
  parseRemoteOwnerRepo,
  resolveCloneDestination,
  registerLauncherRoutes,
} = await import("../server/launcher.js");

let failures = 0;
const check = (name: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};
const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

// --- pure helpers -----------------------------------------------------------
check("parseRemoteOwnerRepo handles HTTPS .git", parseRemoteOwnerRepo("https://github.com/Alice/Tools.git") === "alice/tools");
check("parseRemoteOwnerRepo handles HTTPS without .git", parseRemoteOwnerRepo("https://github.com/Alice/Tools/") === "alice/tools");
check("parseRemoteOwnerRepo handles SSH SCP", parseRemoteOwnerRepo("git@github.com:Alice/Tools.git") === "alice/tools");
check("parseRemoteOwnerRepo handles ssh:// URL", parseRemoteOwnerRepo("ssh://git@github.com/Alice/Tools.git") === "alice/tools");
check("parseRemoteOwnerRepo rejects local path", parseRemoteOwnerRepo("C:\\local\\repo") === null);

check("isValidRepoComponent accepts normal name", isValidRepoComponent("my-repo_1.0"));
check("isValidRepoComponent rejects '.'", !isValidRepoComponent("."));
check("isValidRepoComponent rejects '..'", !isValidRepoComponent(".."));
check("isValidRepoComponent rejects leading '-'", !isValidRepoComponent("--template=evil"));

// --- resolveCloneDestination ------------------------------------------------
const pEmpty = await resolveCloneDestination(ws, "alice", "tools");
check("empty workspace plans <root>/tools", "existing" in pEmpty && !pEmpty.existing && pEmpty.path === path.join(ws, "tools"), JSON.stringify(pEmpty));

// Create a plain non-git folder named "tools"
fs.mkdirSync(path.join(ws, "tools"));
const pPlain = await resolveCloneDestination(ws, "alice", "tools");
check("plain folder does not count as cloned; plans tools-alice", "existing" in pPlain && !pPlain.existing && pPlain.path === path.join(ws, "tools-alice"), JSON.stringify(pPlain));

// Turn <ws>/tools into a git repo belonging to alice/tools
git(path.join(ws, "tools"), ["init", "-b", "main"]);
git(path.join(ws, "tools"), ["remote", "add", "origin", "https://github.com/alice/tools.git"]);

const pAlice = await resolveCloneDestination(ws, "alice", "tools");
check("matching origin remote counts as existing", "existing" in pAlice && pAlice.existing && pAlice.path === path.join(ws, "tools"), JSON.stringify(pAlice));

const pBob = await resolveCloneDestination(ws, "bob", "tools");
check("same-named repo under different owner plans tools-bob", "existing" in pBob && !pBob.existing && pBob.path === path.join(ws, "tools-bob"), JSON.stringify(pBob));

// Now create <ws>/tools-bob pointing to bob/tools
fs.mkdirSync(path.join(ws, "tools-bob"));
git(path.join(ws, "tools-bob"), ["init", "-b", "main"]);
git(path.join(ws, "tools-bob"), ["remote", "add", "origin", "git@github.com:bob/tools.git"]);

const pBob2 = await resolveCloneDestination(ws, "bob", "tools");
check("qualified tools-bob counts as existing for bob/tools", "existing" in pBob2 && pBob2.existing && pBob2.path === path.join(ws, "tools-bob"), JSON.stringify(pBob2));

// --- /api/github/clone endpoint ---------------------------------------------
const app = Fastify();
registerLauncherRoutes(app);

for (const bad of ["alice/.", "alice/..", "./tools", "../tools", "alice/-flag", "-alice/tools", "noslash"]) {
  const r = await app.inject({ method: "POST", url: "/api/github/clone", payload: { nameWithOwner: bad } });
  check(`/api/github/clone rejects "${bad}" → 400`, r.statusCode === 400, String(r.statusCode));
}

const openAlice = await app.inject({ method: "POST", url: "/api/github/clone", payload: { nameWithOwner: "alice/tools" } });
check("clone opens existing alice/tools", openAlice.statusCode === 200 && openAlice.json().existing === true && openAlice.json().path === path.join(ws, "tools"), JSON.stringify(openAlice.json()));

const openBob = await app.inject({ method: "POST", url: "/api/github/clone", payload: { nameWithOwner: "bob/tools" } });
check("clone opens existing bob/tools at tools-bob", openBob.statusCode === 200 && openBob.json().existing === true && openBob.json().path === path.join(ws, "tools-bob"), JSON.stringify(openBob.json()));

await app.close();
fs.rmSync(ws, { recursive: true, force: true });

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
process.exit(failures === 0 ? 0 : 1);
