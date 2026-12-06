// Verifies the manager derives the R2 status strip (Step 6): current step, last
// commit (git-reconciled at the turn boundary), and accumulated cost — from the
// event stream. Deterministic via the fake-claude stub. Run with:
//
//     npx tsx scripts/manager-events-test.ts

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AutonomousManager, buildClaudeArgs } from "../server/autonomous/manager.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const stub = path.join(__dirname, "_stub", "fake-claude.mjs");

let failures = 0;
const check = (name: string, cond: boolean, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " — " + extra}`);
  if (!cond) failures++;
};

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, stdio: "pipe" });

// A real git repo with one seed commit, so last-commit reconciliation has something to read.
const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "mc-evt-"));
git(cwd, ["init", "-b", "main"]);
git(cwd, ["config", "user.name", "t"]);
git(cwd, ["config", "user.email", "t@t.local"]);
fs.writeFileSync(path.join(cwd, "PLAN.md"), "1. scaffold\n");
fs.writeFileSync(path.join(cwd, "PROGRESS.md"), "## Blockers\n");
git(cwd, ["add", "-A"]);
git(cwd, ["commit", "-m", "seed: fixtures for status strip"]);

const prev = process.env.STUB_SCENARIO;
process.env.STUB_SCENARIO = "done"; // emits step text + git commit + result cost, writes DONE

const mgr = new AutonomousManager({
  cwd,
  turnDelayMs: 5,
  spawn: { command: process.execPath, args: [stub] },
});
await mgr.start();

if (prev === undefined) delete process.env.STUB_SCENARIO;
else process.env.STUB_SCENARIO = prev;

const status = mgr.getStatus();
console.log("  status:", JSON.stringify({ ...status, totalElapsedMs: "…", turnElapsedMs: "…" }));

check("reached done", status.state === "done", status.state);
check("currentStep parsed from 'Working on Step 1: scaffold'", status.currentStep === "Step 1: scaffold", String(status.currentStep));
check("costUsd summed from result event", Math.abs(status.costUsd - 0.01) < 1e-9, String(status.costUsd));
check("cacheHitPct derived from usage (900/1000 = 90)", status.cacheHitPct === 90, String(status.cacheHitPct));
check("lastCommit reconciled from git", status.lastCommit?.subject === "seed: fixtures for status strip", JSON.stringify(status.lastCommit));
check("lastCommit sha looks like a short sha", /^[0-9a-f]{7,}$/.test(status.lastCommit?.sha ?? ""), status.lastCommit?.sha);
check("events carry rendered lines", mgr.getEvents().some((e) => e.rendered.length > 0));

// B4: buildClaudeArgs omits --include-partial-messages and stream_event partials are dropped.
check("buildClaudeArgs does not pass --include-partial-messages", !buildClaudeArgs({ cwd }, "conv-1", false).includes("--include-partial-messages"));
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), "mc-evt-stream-"));
  fs.writeFileSync(path.join(dir2, "PLAN.md"), "1. step\n");
  fs.writeFileSync(path.join(dir2, "PROGRESS.md"), "## Blockers\n");
  const floodStub = path.join(os.tmpdir(), `mc-flood-stub-${process.pid}.mjs`);
  fs.writeFileSync(
    floodStub,
    `import fs from "node:fs";
import path from "node:path";
for (let i = 0; i < 50; i++) {
  process.stdout.write(JSON.stringify({ type: "stream_event", event: { type: "content_block_delta", delta: { text: "x" } } }) + "\\n");
}
process.stdout.write(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Step 1: real" }] } }) + "\\n");
process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, total_cost_usd: 0.01 }) + "\\n");
fs.writeFileSync(path.join(process.cwd(), "DONE"), "");
process.exit(0);
`
  );
  const broadcastKinds: string[] = [];
  const mgr2 = new AutonomousManager({ cwd: dir2, turnDelayMs: 5, spawn: { command: process.execPath, args: [floodStub] } });
  mgr2.onEvent((ev) => broadcastKinds.push(ev.kind));
  await mgr2.start();
  check("stream_event partials are not buffered", mgr2.getEvents().every((e) => e.kind !== "stream_event"));
  check("stream_event partials are not broadcast", !broadcastKinds.includes("stream_event"));
  check("real assistant/result events survive alongside stream_event flood", mgr2.getEvents().some((e) => e.kind === "assistant") && mgr2.getEvents().some((e) => e.kind === "result"));
  try {
    fs.rmSync(floodStub, { force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  } catch {
    /* best effort */
  }
}

fs.rmSync(cwd, { recursive: true, force: true });

console.log(`\n${failures === 0 ? "ALL PASS" : failures + " FAILURES"}`);
process.exit(failures === 0 ? 0 : 1);
