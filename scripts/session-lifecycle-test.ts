import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import pty from "node-pty";

const tempRoot = path.resolve(os.tmpdir());
const dataRoot = fs.mkdtempSync(path.join(tempRoot, "multiclaude-lifecycle-"));
process.env.LOCALAPPDATA = dataRoot;
const { SessionManager } = await import("../server/sessionManager.js");

await test("stale exits preserve the current PTY, and a kill waits for its exit", async (t) => {
  const exits: Array<() => void> = [];
  const writes: string[] = [];
  t.mock.method(pty, "spawn", () => ({
    onData() {},
    onExit(listener: (event: { exitCode: number }) => void) {
      exits.push(() => listener({ exitCode: 0 }));
    },
    write(data: string) {
      writes.push(data);
    },
  }));

  const sessions = new SessionManager();
  sessions.create({ id: "same-id", cwd: dataRoot });
  const replacement = sessions.create({ id: "same-id", cwd: dataRoot });
  exits[0]();
  assert.equal(sessions.get("same-id"), replacement);

  const firstKill = sessions.kill("same-id");
  const secondKill = sessions.kill("same-id");
  assert.equal(sessions.get("same-id"), replacement);
  assert.deepEqual(writes, ["\x03"]);
  exits[1]();
  assert.deepEqual(await Promise.all([firstKill, secondKill]), ["exited", "exited"]);
  assert.equal(sessions.get("same-id"), undefined);
  const manifest = fs.readFileSync(path.join(dataRoot, "multiclaude", "sessions.json"), "utf8");
  assert.deepEqual(JSON.parse(manifest), []);
});

assert.equal(path.dirname(dataRoot), tempRoot);
fs.rmSync(dataRoot, { recursive: true, force: true });
