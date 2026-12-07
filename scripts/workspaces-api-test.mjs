// Live test for saved workspaces: save, list, open (incl. a vanished folder), delete.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const BASE = `http://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}`;
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " " + extra}`);
  if (!cond) failures++;
};
const call = async (method, url, body) => {
  const r = await fetch(BASE + url, {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, json: await r.json() };
};

const keep = fs.mkdtempSync(path.join(os.tmpdir(), "mc-ws-keep-"));
const gone = fs.mkdtempSync(path.join(os.tmpdir(), "mc-ws-gone-"));
const started = [];
const a = (await call("POST", "/api/sessions", { cwd: keep })).json;
const b = (await call("POST", "/api/sessions", { cwd: gone })).json;
started.push(a.id, b.id);

const layout = {
  global: {},
  borders: [],
  layout: {
    type: "row",
    children: [
      { type: "tabset", children: [{ type: "tab", name: "keeper", component: "terminal", config: { sessionId: a.id } }] },
      { type: "tabset", children: [{ type: "tab", name: "goner", component: "terminal", config: { sessionId: b.id } }] },
    ],
  },
};
const name = `test-ws-${Date.now()}`;

const saved = await call("POST", "/api/workspaces", { name, layout });
check("save succeeds", saved.status === 200 && saved.json.panes?.length === 2, JSON.stringify(saved));
const again = await call("POST", "/api/workspaces", { name: name.toUpperCase(), layout });
check("saving the same name replaces it", again.json.replaced === true && again.json.id === saved.json.id);
check("blank name refused", (await call("POST", "/api/workspaces", { name: " ", layout })).status === 400);
check(
  "layout with no live sessions refused",
  (await call("POST", "/api/workspaces", { name: "x", layout: { layout: { type: "row", children: [] } } })).status === 400
);

const list = (await call("GET", "/api/workspaces")).json;
check("listed once", list.filter((w) => w.id === saved.json.id).length === 1);

// Close both shells, remove one folder, then reopen the workspace.
for (const id of started.splice(0)) await call("DELETE", `/api/sessions/${id}`);
fs.rmSync(gone, { recursive: true, force: true });
const opened = await call("POST", `/api/workspaces/${saved.json.id}/open`);
check("open succeeds", opened.status === 200, JSON.stringify(opened.json));
check("one session started", opened.json.sessions?.length === 1);
opened.json.sessions?.forEach((s) => started.push(s.id));
check("missing folder reported", opened.json.warnings?.some((w) => w.includes("goner")));
const tabs = [];
const walk = (n) => (n.type === "tab" ? tabs.push(n) : (n.children ?? []).forEach(walk));
walk(opened.json.layout?.layout ?? {});
check(
  "layout points at the new session",
  tabs.length === 1 && tabs[0].name === "keeper" && tabs[0].config.sessionId === opened.json.sessions?.[0]?.id
);
check("new session is in the saved folder", opened.json.sessions?.[0]?.cwd === keep);

check("unknown workspace is 404", (await call("POST", "/api/workspaces/nope/open")).status === 404);
await call("DELETE", `/api/workspaces/${saved.json.id}`);
check("deleted", !(await call("GET", "/api/workspaces")).json.some((w) => w.id === saved.json.id));

for (const id of started) await call("DELETE", `/api/sessions/${id}`);
fs.rmSync(keep, { recursive: true, force: true });
console.log(failures ? `${failures} FAILED` : "all passed");
process.exit(failures ? 1 : 0);
