// Live test: a session's git badges (uncommitted files, ahead/behind) match a real repo.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";

const BASE = `http://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}`;
let failures = 0;
const check = (n, c, e = "") => { console.log(`${c ? "PASS" : "FAIL"}: ${n}${c ? "" : " " + e}`); if (!c) failures++; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.invalid", ...args], { cwd, stdio: "pipe" });

const root = fs.mkdtempSync(path.join(os.tmpdir(), "mc-gitstatus-"));
const remote = path.join(root, "remote.git");
const work = path.join(root, "work");
git(root, "init", "--bare", "-b", "main", remote);
git(root, "clone", remote, work);
fs.writeFileSync(path.join(work, "a.txt"), "one");
git(work, "add", ".");
git(work, "commit", "-m", "first");
git(work, "push", "-u", "origin", "main");
fs.writeFileSync(path.join(work, "a.txt"), "two");
git(work, "commit", "-am", "second (not pushed)");
fs.writeFileSync(path.join(work, "new.txt"), "untracked");
fs.writeFileSync(path.join(work, "a.txt"), "three");

const s = await (await fetch(BASE + "/api/sessions", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ cwd: work }),
})).json();
await sleep(2000);
const me = (await (await fetch(BASE + "/api/sessions")).json()).find((x) => x.id === s.id);
check("branch is main", me?.branch === "main", JSON.stringify(me));
check("two uncommitted files", me?.changes === 2, `changes=${me?.changes}`);
check("one commit ahead", me?.ahead === 1, `ahead=${me?.ahead}`);
check("nothing behind", me?.behind === 0, `behind=${me?.behind}`);
check("git left no index.lock behind", !fs.existsSync(path.join(work, ".git", "index.lock")));

await fetch(`${BASE}/api/sessions/${s.id}`, { method: "DELETE" });
await sleep(500);
fs.rmSync(root, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
