import fs from "node:fs";
import path from "node:path";

export type ClaudeResolution =
  | { ok: true; command: string }
  | { ok: false; kind: "shim-only"; shims: string[]; message: string }
  | { ok: false; kind: "missing"; message: string };

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the native `claude` executable on PATH so pre-flight and
 * AutonomousManager spawn the exact same binary. On Windows, npm-global installs
 * only provide `claude.cmd` / `claude.ps1` shims which cannot be spawned directly
 * without a shell; detect that explicitly and tell the user to install native
 * `claude.exe` via `claude install`.
 */
export function resolveClaudeBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform
): ClaudeResolution {
  const pathEntry = Object.entries(env).find(([k]) => k.toLowerCase() === "path")?.[1] ?? "";
  const dirs = pathEntry
    .split(path.delimiter)
    .map((d) => d.trim().replace(/^"|"$/g, ""))
    .filter(Boolean);

  if (platform !== "win32") {
    for (const dir of dirs) {
      const candidate = path.join(dir, "claude");
      if (isFile(candidate)) return { ok: true, command: candidate };
    }
    return {
      ok: false,
      kind: "missing",
      message: "`claude` isn't on PATH. Install Claude Code and make sure it's on PATH.",
    };
  }

  const shims: string[] = [];
  for (const dir of dirs) {
    const exe = path.join(dir, "claude.exe");
    if (isFile(exe)) return { ok: true, command: exe };
    for (const shimName of ["claude.cmd", "claude.ps1", "claude.bat"]) {
      const p = path.join(dir, shimName);
      if (isFile(p)) shims.push(p);
    }
  }

  if (shims.length > 0) {
    return {
      ok: false,
      kind: "shim-only",
      shims,
      message:
        "Only a .cmd/.ps1 shim for `claude` was found on PATH — autonomous runs need the native claude.exe. Run `claude install` in a terminal to install the native binary, then retry.",
    };
  }

  return {
    ok: false,
    kind: "missing",
    message: "`claude` isn't on PATH. Run `claude install` so the native claude.exe is installed on PATH.",
  };
}
