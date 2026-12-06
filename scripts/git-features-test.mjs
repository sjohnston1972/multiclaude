// Tests: mkdir git-init, isRepo detection in session info, publish validation.
// Does NOT create a real GitHub repo (outward-facing) — publish happy path is
// the user's to run.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const BASE = `http://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}`;
let failures = 0;
const check = (n, c, e = "") => { console.log(`${c ? "PASS" : "FAIL"}: ${n}${c ? "" : " " + e}`); if (!c) failures++; };
const post = (u, b) => fetch(BASE + u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(b) });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const parent = "C:\\cloudflare_projects\\multiclaude";

// --- mkdir with git init
const folder = "mc-git-test-" + Math.floor(Date.now() / 1000);
const mk = await (await post("/api/mkdir", { parent, name: folder, git: true })).json();
const made = path.join(parent, folder);
check("mkdir git:true creates folder", fs.existsSync(made));
check("mkdir git:true reports git", mk.git === true, JSON.stringify(mk));
check(".git directory exists", fs.existsSync(path.join(made, ".git")));

// --- session in the new repo reports isRepo=true (branch main from init -b main)
const s = await (await post("/api/sessions", { cwd: made })).json();
await sleep(1200); // let the git refresh run
const listA = await (await fetch(BASE + "/api/sessions")).json();
const meA = listA.find((x) => x.id === s.id);
check("new git folder session isRepo=true", meA?.isRepo === true, JSON.stringify(meA));
check("new git folder branch is main", meA?.branch === "main", `branch=${meA?.branch}`);
await fetch(`${BASE}/api/sessions/${s.id}`, { method: "DELETE" });

// --- session in a plain (non-repo) folder reports isRepo=false
// Must be OUTSIDE any git repo (a subfolder of a repo is still "inside a work
// tree"), so use the OS temp dir.
const plain = path.join(process.env.TEMP ?? "C:\\Windows\\Temp", "mc-plain-" + Math.floor(Date.now() / 1000));
fs.mkdirSync(plain);
const s2 = await (await post("/api/sessions", { cwd: plain })).json();
await sleep(1200);
const listB = await (await fetch(BASE + "/api/sessions")).json();
const meB = listB.find((x) => x.id === s2.id);
check("plain folder session isRepo=false", meB?.isRepo === false, JSON.stringify(meB));
await fetch(`${BASE}/api/sessions/${s2.id}`, { method: "DELETE" });

// cleanup created folders
fs.rmSync(made, { recursive: true, force: true });
fs.rmSync(plain, { recursive: true, force: true });

// --- publish validation (no real repo created)
const noVis = await post("/api/github/publish", { path: parent, name: "x" });
check("publish requires visibility", noVis.status === 400);
const badName = await post("/api/github/publish", { path: parent, name: "bad name;rm", visibility: "private" });
check("publish rejects bad name", badName.status === 400);
const badPath = await post("/api/github/publish", { path: "C:\\no-such-zzz", name: "ok", visibility: "private" });
check("publish rejects bad path", badPath.status === 400);

// --- publish secret guard + default .gitignore (never calls GitHub)
{
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pub-sec1-"));
  fs.writeFileSync(path.join(dir1, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(dir1, "server.pem"), "-----BEGIN KEY-----\n");
  fs.writeFileSync(path.join(dir1, "credentials.json"), '{"key":"abc"}\n');
  fs.writeFileSync(path.join(dir1, "cert.pfx"), "binary");

  const r1 = await post("/api/github/publish", { path: dir1, name: "secret-test-1", visibility: "private" });
  const b1 = await r1.json();
  check("publish refuses secret files with 400", r1.status === 400, `${r1.status} ${JSON.stringify(b1)}`);
  const gi = fs.existsSync(path.join(dir1, ".gitignore")) ? fs.readFileSync(path.join(dir1, ".gitignore"), "utf8") : "";
  check("publish writes sensible .gitignore when missing", gi.includes(".env") && gi.includes("node_modules/") && gi.includes("*.pem") && gi.includes("id_rsa*"), gi);
  check("publish lists unignored secret files in error", typeof b1.error === "string" && b1.error.includes("credentials.json") && b1.error.includes("cert.pfx"), JSON.stringify(b1));
  check("auto-gitignored .env and .pem are excluded from commit", typeof b1.error === "string" && !b1.error.includes(".env") && !b1.error.includes("server.pem"), JSON.stringify(b1));
  fs.rmSync(dir1, { recursive: true, force: true });
}
{
  // Existing .gitignore that does NOT ignore .env / id_rsa / private.key
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mc-pub-sec2-"));
  fs.writeFileSync(path.join(dir2, ".gitignore"), "tmp/\n");
  fs.writeFileSync(path.join(dir2, ".env"), "TOKEN=xyz\n");
  fs.writeFileSync(path.join(dir2, "id_rsa"), "PRIVATE\n");
  fs.writeFileSync(path.join(dir2, "private.key"), "KEY\n");

  const r2 = await post("/api/github/publish", { path: dir2, name: "secret-test-2", visibility: "private" });
  const b2 = await r2.json();
  check("publish refuses .env/id_rsa/key when existing .gitignore misses them", r2.status === 400 && b2.error?.includes(".env") && b2.error?.includes("id_rsa") && b2.error?.includes("private.key"), JSON.stringify(b2));
  check("existing .gitignore is not overwritten", fs.readFileSync(path.join(dir2, ".gitignore"), "utf8") === "tmp/\n");
  fs.rmSync(dir2, { recursive: true, force: true });
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
