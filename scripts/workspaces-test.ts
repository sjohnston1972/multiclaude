import assert from "node:assert/strict";
import { captureWorkspace, instantiateLayout } from "../server/workspaces.js";

// A 2-pane split plus an autonomous tab and a dead session.
const model = {
  global: { splitterSize: 6 },
  borders: [{ type: "border", children: [] }],
  layout: {
    type: "row",
    id: "r1",
    children: [
      {
        type: "tabset",
        id: "ts1",
        selected: 2,
        children: [
          { type: "tab", id: "t1", name: "api", component: "terminal", config: { sessionId: "a", cwd: "C:/a" } },
          { type: "tab", id: "t2", name: "run", component: "autonomous", config: { tabId: "x" } },
          { type: "tab", id: "t3", name: "gone", component: "terminal", config: { sessionId: "dead" } },
        ],
      },
      {
        type: "tabset",
        id: "ts2",
        children: [{ type: "tab", id: "t4", name: "", component: "terminal", config: { sessionId: "b" } }],
      },
    ],
  },
};
const live: Record<string, { cwd: string; initialCommand?: string }> = {
  a: { cwd: "C:/proj/api", initialCommand: "claude --dangerously-skip-permissions" },
  b: { cwd: "C:/proj/web" },
};

const cap = captureWorkspace(model, (sid) => live[sid]);
assert.ok(!("error" in cap));
if ("error" in cap) throw new Error();
assert.deepEqual(cap.panes, [
  { cwd: "C:/proj/api", initialCommand: "claude --dangerously-skip-permissions", name: "api" },
  { cwd: "C:/proj/web", initialCommand: undefined, name: "web" },
]);
const json = JSON.stringify(cap.layout);
assert.ok(!json.includes('"id"'), "node ids are stripped");
assert.ok(!json.includes("sessionId"), "session ids are not saved");
assert.ok(!json.includes("autonomous"), "autonomous tabs are left out");
assert.deepEqual((cap.layout as any).borders, []);
assert.equal((cap.layout as any).layout.children[0].selected, 0, "selected index kept in range");
console.log("PASS: capture keeps live terminal panes, drops the rest");

assert.ok("error" in captureWorkspace(model, () => undefined), "nothing live → error");
assert.ok("error" in captureWorkspace("junk", () => undefined), "junk layout → error");
console.log("PASS: capture refuses empty or junk layouts");

const opened = instantiateLayout(cap.layout, (i) => (i === 0 ? { id: "new1", cwd: "C:/proj/api" } : null));
const tabs: any[] = [];
const walk = (n: any) => (n.type === "tab" ? tabs.push(n) : (n.children ?? []).forEach(walk));
walk((opened as any).layout);
assert.equal(tabs.length, 1, "skipped pane's tab is dropped");
assert.deepEqual(tabs[0].config, { sessionId: "new1", cwd: "C:/proj/api" });
assert.equal(tabs[0].name, "api");
console.log("PASS: open fills panes with new sessions and drops skipped ones");
