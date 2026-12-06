// Verifies B1: a rapid Pause → Resume during an active turn leaves exactly one
// supervisor loop and one child, old child close never clears the new child,
// stop() unwinds pending delay promises, and resume() can wake a sleeping run.
// Run with:  npx tsx scripts/manager-race-test.ts

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AutonomousManager } from "../server/autonomous/manager.js";

let failures = 0;
const check = (name: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pidAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function seedDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mc-race-"));
  fs.writeFileSync(path.join(dir, "PLAN.md"), "1. step\n");
  fs.writeFileSync(path.join(dir, "PROGRESS.md"), "## Blockers\n");
  return dir;
}

// A slow stub that logs its PID on startup and stays alive for 5 seconds so
// Pause → Resume happens mid-turn while the child is still running.
const slowStub = path.join(os.tmpdir(), `mc-slow-stub-${process.pid}.mjs`);
fs.writeFileSync(
  slowStub,
  `import fs from "node:fs";
import path from "node:path";
const log = path.join(process.cwd(), "pids.log");
fs.appendFileSync(log, process.pid + "\\n");
process.stdout.write(JSON.stringify({ type: "system", subtype: "init", pid: process.pid }) + "\\n");
setTimeout(() => {
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01 }) + "\\n");
  process.exit(0);
}, 5000);
`
);

// --- 1. Fast Pause → Resume during an active turn ---------------------------
{
  const dir = seedDir();
  const mgr = new AutonomousManager({
    cwd: dir,
    turnDelayMs: 50,
    retryBackoffMs: [10, 10],
    spawn: { command: process.execPath, args: [slowStub] },
  });

  const firstRun = mgr.start();
  // Wait for child #1 to spawn and log its PID.
  const logFile = path.join(dir, "pids.log");
  for (let i = 0; i < 40 && !fs.existsSync(logFile); i++) await sleep(25);
  const pidsBefore = fs.existsSync(logFile)
    ? fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).map(Number)
    : [];
  check("child #1 spawned", pidsBefore.length === 1 && pidAlive(pidsBefore[0]), JSON.stringify(pidsBefore));

  // Rapid Pause → Resume with zero delay between them.
  mgr.pause();
  const secondRun = mgr.resume();

  // First start() promise must unwind promptly (not hang or continue looping).
  const firstUnwound = await Promise.race([
    firstRun.then(() => true),
    sleep(2000).then(() => false),
  ]);
  check("old loop unwound promptly after Pause→Resume", firstUnwound);

  // Wait for child #2 to spawn, then wait a bit more to make sure no ghost loop spawns a #3.
  for (let i = 0; i < 60; i++) {
    const lines = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean);
    if (lines.length >= 2) break;
    await sleep(25);
  }
  await sleep(300);

  const pidsAfter = fs.readFileSync(logFile, "utf8").trim().split(/\r?\n/).filter(Boolean).map(Number);
  const alive = pidsAfter.filter(pidAlive);
  const retries = mgr.getEvents().filter((e) => e.kind === "turn-retry");
  check("exactly 2 children total spawned (initial + resumed, no duplicate loop)", pidsAfter.length === 2, JSON.stringify(pidsAfter));
  check("exactly 1 child alive after Pause→Resume", alive.length === 1 && alive[0] === pidsAfter[1], `alive=${JSON.stringify(alive)} all=${JSON.stringify(pidsAfter)}`);
  check("old killed child did not trigger retry in new loop", retries.length === 0, `retries=${retries.length}`);

  // Pausing again MUST kill child #2 (proving child #1's close did not clobber this.child).
  mgr.pause();
  await Promise.race([secondRun, sleep(2000)]);
  for (let i = 0; i < 40 && pidAlive(pidsAfter[1]); i++) await sleep(25);
  check("subsequent pause kills child #2 (handle was not clobbered)", !pidAlive(pidsAfter[1]), `pid=${pidsAfter[1]}`);

  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

// --- 2. stop() during turn delay resolves the waiting loop ------------------
{
  const dir = seedDir();
  const fastStub = path.join(os.tmpdir(), `mc-fast-stub-${process.pid}.mjs`);
  fs.writeFileSync(fastStub, `process.exit(0);\n`);

  const mgr = new AutonomousManager({
    cwd: dir,
    turnDelayMs: 60_000, // huge delay — must unwind immediately on stop()
    spawn: { command: process.execPath, args: [fastStub] },
  });
  const runP = mgr.start();
  await sleep(250); // let turn 1 exit 0 and enter delay(60_000)
  mgr.stop();
  const resolved = await Promise.race([
    runP.then(() => true),
    sleep(1000).then(() => false),
  ]);
  check("stop() resolves cancelled delay() so loop unwinds immediately", resolved);

  try {
    fs.rmSync(fastStub, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

// --- 3. resume() can wake a sleeping run (looping cleared on sleep) ---------
{
  const dir = seedDir();
  const limitThenDone = path.join(os.tmpdir(), `mc-sleep-stub-${process.pid}.mjs`);
  fs.writeFileSync(
    limitThenDone,
    `import fs from "node:fs";
import path from "node:path";
const marker = path.join(process.cwd(), "seen");
if (!fs.existsSync(marker)) {
  fs.writeFileSync(marker, "1");
  const reset = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  process.stderr.write(\`You've hit your session limit. resets at \${reset}\\n\`);
  process.exit(1);
}
fs.writeFileSync(path.join(process.cwd(), "DONE"), "");
process.exit(0);
`
  );
  const mgr = new AutonomousManager({
    cwd: dir,
    turnDelayMs: 5,
    spawn: { command: process.execPath, args: [limitThenDone] },
  });
  await mgr.start();
  check("entered sleeping state", mgr.getState() === "sleeping", mgr.getState());
  await mgr.resume();
  check("resume() woke sleeping run and completed to done", mgr.getState() === "done", mgr.getState());
  mgr.stop();

  try {
    fs.rmSync(limitThenDone, { force: true });
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

try {
  fs.rmSync(slowStub, { force: true });
} catch {
  /* best effort */
}

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
process.exit(failures === 0 ? 0 : 1);
