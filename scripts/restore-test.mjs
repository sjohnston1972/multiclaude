// Run against an isolated server. For restart coverage, seed sessions.json
// before startup with "saved-browser" (startup command writes RESTORE_MARKER),
// "missing-workspace" (missing cwd), and "restores-after-missing" (valid cwd).
// Set MULTICLAUDE_RESTORE_FIXTURE=1 when running against this seed.
import WebSocket from "ws";
const fixture = process.env.MULTICLAUDE_RESTORE_FIXTURE === "1";
const BASE = `http://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}`;
let failures = 0;
const check = (n, c, e = "") => { console.log(`${c ? "PASS" : "FAIL"}: ${n}${c ? "" : " " + e}`); if (!c) failures++; };

const rest = await (await fetch(BASE + "/api/sessions/restorable")).json();
check("restorable returns an array", Array.isArray(rest));

if (fixture) {
  const ensure = await fetch(BASE + "/api/sessions/saved-browser/ensure", { method: "POST" });
  check("ensure recreates the saved session", ensure.ok && (await ensure.json()).created === true);
  const remaining = await (await fetch(BASE + "/api/sessions/restorable")).json();
  check("ensure consumes the restored spec", !remaining.some((s) => s.id === "saved-browser"));

  const socket = new WebSocket(BASE.replace(/^http/, "ws") + "/ws?session=saved-browser");
  const output = await new Promise((resolve) => {
    let text = "";
    const timer = setTimeout(() => resolve(text), 5000);
    socket.on("message", (raw) => {
      const frame = JSON.parse(raw.toString());
      if (frame.type === "replay" || frame.type === "output") text += frame.data;
      if (text.includes("RESTORE_MARKER")) {
        clearTimeout(timer);
        resolve(text);
      }
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve(text);
    });
  });
  socket.close();
  check("ensure runs the saved startup command", output.includes("RESTORE_MARKER"));
}

const restored = await (await fetch(BASE + "/api/sessions/restore", { method: "POST" })).json();
check("restore returns successes and failures", Array.isArray(restored.restored) && Array.isArray(restored.failed));

if (fixture) {
  check("restore continues after a missing folder",
    restored.restored.some((s) => s.id === "restores-after-missing"));
  check("restore returns a reason for the missing folder",
    restored.failed.some((s) => s.id === "missing-workspace" && s.reason.includes("saved folder")));
}

const dismiss = await (await fetch(BASE + "/api/sessions/restore/dismiss", { method: "POST" })).json();
check("dismiss returns ok", dismiss.ok === true);

const restAfter = await (await fetch(BASE + "/api/sessions/restorable")).json();
check("restorable empty after dismiss", restAfter.length === 0);

if (fixture) {
  for (const id of ["saved-browser", "restores-after-missing"]) {
    await fetch(BASE + "/api/sessions/" + id, { method: "DELETE" });
  }
}

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
