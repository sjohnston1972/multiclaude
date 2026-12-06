import WebSocket from "ws";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Simulates what the browser does: attach, resize, type a command, read output.
// Then attaches a SECOND connection to verify scrollback replay (reattach).

const base = `http://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}`;
const created = await fetch(`${base}/api/sessions`, { method: "POST" });
if (!created.ok) throw new Error(await created.text());
const { id } = await created.json();

function connect(resize = false) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}/ws?session=${id}`);
    let output = "";
    let replay = "";
    if (resize) ws.on("open", () => ws.send(JSON.stringify({ type: "resize", cols: 100, rows: 30 })));
    ws.on("message", (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === "output") output += msg.data;
      if (msg.type === "replay") replay = msg.data;
    });
    ws.on("error", reject);
    setTimeout(() => resolve({ ws, get output() { return output; }, get replay() { return replay; } }), 1000);
  });
}

const first = await connect(true);
first.ws.send(JSON.stringify({ type: "resize", cols: 100.5, rows: 30 }));
first.ws.send(JSON.stringify({ type: "input", data: "echo ('e2e-' + (7*6))\r" }));
await new Promise((r) => setTimeout(r, 4000));

const test1 = first.output.includes("e2e-42");
console.log("TEST 1 live output:", test1 ? "PASS" : "FAIL");
first.ws.close();

// New connection — server should replay scrollback containing the old output.
const second = await connect();
await new Promise((r) => setTimeout(r, 1500));
const test2 = second.replay.includes("e2e-42") && !second.output.includes("e2e-42");
console.log("TEST 2 scrollback replay on reattach:", test2 ? "PASS" : "FAIL");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "multiclaude-cd-"));
const folder = path.join(temp, "folder ' \u2019 $literal $() " + String.fromCharCode(96));
let cdWorks = false;
try {
  fs.mkdirSync(folder);
  const changed = await fetch(`${base}/api/sessions/${id}/cd`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: folder }),
  });
  if (changed.ok) {
    second.ws.send(JSON.stringify({ type: "input", data: "Write-Output ('CWD=' + (Get-Location).Path)\r" }));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    cdWorks = second.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").includes("CWD=" + folder);
  }
  console.log("TEST 3 folder path with PowerShell metacharacters:", cdWorks ? "PASS" : "FAIL");
} finally {
  second.ws.close();
  await fetch(`${base}/api/sessions/${id}`, { method: "DELETE" });
  if (fs.existsSync(folder)) fs.rmdirSync(folder);
  fs.rmdirSync(temp);
}

if (!test1) console.log("--- first output ---\n" + first.output.slice(-2000));
if (!test2) console.log("--- replay ---\n" + second.replay.slice(-2000));
process.exit(test1 && test2 && cdWorks ? 0 : 1);
