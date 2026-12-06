// Verifies cross-origin defence: loopback/no-origin allowed, foreign origin rejected.
import WebSocket from "ws";
const BASE = `http://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}`;
let failures = 0;
const check = (name, cond, extra = "") => {
  console.log(`${cond ? "PASS" : "FAIL"}: ${name}${cond ? "" : " " + extra}`);
  if (!cond) failures++;
};

// --- REST: foreign Origin rejected, no-Origin allowed, loopback Origin allowed
const evil = await fetch(`${BASE}/api/health`, { headers: { origin: "http://evil.com" } });
check("REST rejects foreign origin", evil.status === 403, `status ${evil.status}`);

const noOrigin = await fetch(`${BASE}/api/health`);
check("REST allows no origin (CLI)", noOrigin.ok);

const loopback = await fetch(`${BASE}/api/health`, { headers: { origin: BASE } });
check("REST allows loopback origin", loopback.ok);

// --- WS: foreign Origin rejected
function tryWs(headers, sessionId = "security-test") {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${process.env.MULTICLAUDE_PORT ?? 3001}/ws?session=${encodeURIComponent(sessionId)}`, { headers });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { ws.close(); } catch {}
      resolve(ok);
    };
    ws.on("open", () => done("open"));
    ws.on("error", () => done("error"));
    ws.on("unexpected-response", (_req, res) => {
      res.resume();
      done(res.statusCode);
    });
    setTimeout(() => done("timeout"), 3000);
  });
}

const evilWs = await tryWs({ origin: "http://evil.com" });
check("WS rejects foreign origin", evilWs === 403, `got ${evilWs}`);

const wrongPort = `http://127.0.0.1:${new URL(BASE).port === "9999" ? 9998 : 9999}`;
const wrongPortRest = await fetch(`${BASE}/api/health`, { headers: { origin: wrongPort } });
check("REST rejects another loopback port", wrongPortRest.status === 403);
check("WS rejects another loopback port", await tryWs({ origin: wrongPort }) === 403);
check("WS rejects malformed Host", await tryWs({ host: "[::1" }) === 403);
check("WS rejects an unexpected Host port", await tryWs({ host: new URL(wrongPort).host }) === 403);
check("WS rejects invalid session ID", await tryWs({}, "../bad-id") === 400);
check("WS rejects unknown session ID", await tryWs({}, "absent-session") === 404);

const session = await fetch(`${BASE}/api/sessions`, { method: "POST" });
if (!session.ok) throw new Error(await session.text());
const { id } = await session.json();
const ipv6Host = `[::1]:${new URL(BASE).port}`;
check("WS accepts bracketed IPv6 authority and origin",
  await tryWs({ host: ipv6Host, origin: `http://${ipv6Host}` }, id) === "open");

const okWs = await tryWs({ origin: BASE }, id);
check("WS allows loopback origin", okWs === "open", `got ${okWs}`);

const cliWs = await tryWs({}, id);
check("WS allows no origin (CLI)", cliWs === "open", `got ${cliWs}`);

await fetch(`${BASE}/api/sessions/${id}`, { method: "DELETE" });

console.log(failures === 0 ? "ALL PASS" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
