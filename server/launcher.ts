import type { FastifyInstance } from "fastify";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { readState } from "./stateStore.js";
import { autonomousStatus } from "./autonomous/discovery.js";

const execFileAsync = promisify(execFile);

/**
 * Routes behind the "New session" dialog: a server-side folder browser and a
 * GitHub repo picker that shells out to the `gh` CLI (no OAuth of our own —
 * gh already holds the credentials).
 */

export const workspaceRoot =
  process.env.MULTICLAUDE_WORKSPACES ?? path.join(os.homedir(), "multiclaude-workspaces");

const DEFAULT_GITIGNORE =
  [".env", ".env.*", "node_modules/", "dist/", "*.log", "*.pem", "*.key", "id_rsa*"].join("\n") + "\n";

const SECRET_FILE_PATTERNS: RegExp[] = [
  /^\.env/i,
  /\.pem$/i,
  /\.key$/i,
  /^id_rsa/i,
  /^credentials.*\.json$/i,
  /\.pfx$/i,
];

/** Return any repo-relative paths whose filename matches a common secret/credential pattern. */
export function findSecretFiles(relPaths: string[]): string[] {
  return relPaths.filter((p) => {
    const base = path.posix.basename(p.replace(/\\/g, "/"));
    return SECRET_FILE_PATTERNS.some((re) => re.test(base));
  });
}

/** Repo/owner name component: safe characters, never "." or "..", never leading "-". */
export function isValidRepoComponent(s: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(s) && s !== "." && s !== ".." && !s.startsWith("-");
}

/** Extract lowercased `owner/repo` from a GitHub HTTPS/SSH/SCP remote URL, or null if unrecognised. */
export function parseRemoteOwnerRepo(remoteUrl: string): string | null {
  const u = remoteUrl.trim().replace(/\/+$/, "").replace(/\.git$/i, "");
  const scp = u.match(/^[^@/\s]+@[^:/\s]+:([^/\s]+\/[^/\s]+)$/);
  if (scp) return scp[1].toLowerCase();
  try {
    const parsed = new URL(u);
    const parts = parsed.pathname.replace(/^\/+/, "").split("/");
    if (parts.length === 2 && parts[0] && parts[1]) {
      return `${parts[0]}/${parts[1]}`.toLowerCase();
    }
  } catch {
    /* not a URL */
  }
  return null;
}

export async function folderMatchesRepo(dir: string, owner: string, repo: string): Promise<boolean> {
  if (!fs.existsSync(dir)) return false;
  try {
    const { stdout } = await execFileAsync("git", ["-C", dir, "remote", "get-url", "origin"], {
      timeout: 3000,
      windowsHide: true,
    });
    return parseRemoteOwnerRepo(stdout) === `${owner}/${repo}`.toLowerCase();
  } catch {
    return false;
  }
}

export type ClonePlan =
  | { existing: true; path: string }
  | { existing: false; path: string }
  | { conflict: string };

function staysInside(root: string, target: string): boolean {
  const rr = path.resolve(root);
  const rrWithSep = rr.endsWith(path.sep) ? rr : rr + path.sep;
  const rt = path.resolve(target);
  return rt.startsWith(rrWithSep);
}

/**
 * Determine whether `owner/repo` is already cloned in `root` (matching its
 * `origin` remote), or where it should be cloned (`<repo>`, falling back to
 * `<repo>-<owner>` when `<repo>` belongs to something else).
 */
export async function resolveCloneDestination(root: string, owner: string, repo: string): Promise<ClonePlan> {
  const primary = path.join(root, repo);
  const qualified = path.join(root, `${repo}-${owner}`);
  if (!staysInside(root, primary) || !staysInside(root, qualified)) {
    return { conflict: "Repository path escapes the workspace folder." };
  }
  if (fs.existsSync(primary)) {
    if (await folderMatchesRepo(primary, owner, repo)) return { existing: true, path: primary };
    if (fs.existsSync(qualified)) {
      if (await folderMatchesRepo(qualified, owner, repo)) return { existing: true, path: qualified };
      return {
        conflict: `Both "${repo}" and "${repo}-${owner}" already exist in your workspace for something else.`,
      };
    }
    return { existing: false, path: qualified };
  }
  if (fs.existsSync(qualified) && (await folderMatchesRepo(qualified, owner, repo))) {
    return { existing: true, path: qualified };
  }
  return { existing: false, path: primary };
}

/** Folder paths must be plain absolute drive paths — no UNC, no traversal tricks. */
export function validateDirPath(input: unknown, { requireAbsolute = false } = {}): string | null {
  if (typeof input !== "string" || !input || input.trim().startsWith("\\\\")) return null; // no UNC
  if (requireAbsolute && !/^[A-Za-z]:[\\/]/.test(input)) return null;
  const resolved = path.resolve(input);
  if (!/^[A-Za-z]:[\\/]/.test(resolved)) return null; // must be C:\... style
  if (resolved.startsWith("\\\\")) return null; // no UNC shares
  try {
    if (!fs.statSync(resolved).isDirectory()) return null;
  } catch {
    return null;
  }
  return resolved;
}

function listDrives(): string[] {
  const drives: string[] = [];
  for (let c = 65; c <= 90; c++) {
    const root = String.fromCharCode(c) + ":\\";
    try {
      fs.accessSync(root);
      drives.push(root);
    } catch {
      // drive letter not present
    }
  }
  return drives;
}

export function registerLauncherRoutes(app: FastifyInstance): void {
  // ---------------------------------------------------------- folder browse
  app.get("/api/browse", async (req, reply) => {
    const { path: q } = req.query as { path?: string };

    if (!q) {
      return {
        path: null,
        parent: null,
        home: os.homedir(),
        dirs: [],
        drives: listDrives(),
        recent: readState().recentFolders.filter((f) => fs.existsSync(f)),
      };
    }

    const resolved = validateDirPath(q);
    if (!resolved) {
      reply.code(400);
      return { error: `Not a browsable folder: ${q}` };
    }

    let dirs: string[] = [];
    try {
      dirs = fs
        .readdirSync(resolved, { withFileTypes: true })
        .filter((e) => e.isDirectory())
        .map((e) => e.name)
        .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
    } catch {
      reply.code(403);
      return { error: `Can't read that folder (access denied): ${resolved}` };
    }

    // Subset of the listed dirs that are autonomous-capable (have a PLAN.md), so
    // the browser can badge them.
    const autonomous = dirs.filter((name) => autonomousStatus(path.join(resolved, name)).status !== "none");

    const parent = path.dirname(resolved);
    return {
      path: resolved,
      parent: parent !== resolved ? parent : null,
      home: os.homedir(),
      dirs,
      drives: [],
      autonomous,
      recent: readState().recentFolders.filter((f) => fs.existsSync(f)),
    };
  });

  // ------------------------------------------------------- create a subfolder
  app.post("/api/mkdir", async (req, reply) => {
    const body = (req.body ?? {}) as {
      parent?: string;
      name?: string;
      git?: boolean;
      file?: { name?: string; content?: string };
    };
    const parent = body.parent ? validateDirPath(body.parent) : null;
    if (!parent) {
      reply.code(400);
      return { error: "That parent folder can't be written to" };
    }
    // Allow a nested path like "projects\triage-demo" (created mkdir -p style).
    // Split into segments and validate each — no drive letters, no "..".
    const name = (body.name ?? "").trim();
    const segments = name.split(/[\\/]+/).filter((s) => s.length > 0);
    const segmentOk = (s: string) => /^[A-Za-z0-9 ._-]{1,80}$/.test(s) && s !== "." && s !== "..";
    if (segments.length === 0 || !segments.every(segmentOk)) {
      reply.code(400);
      return {
        error: "Folder name may only use letters, numbers, spaces, dots, dashes (use \\ for nested folders)",
      };
    }

    // Optional starter file — validate its name before creating anything.
    let fileName: string | null = null;
    if (body.file) {
      fileName = (body.file.name ?? "").trim();
      if (!/^[A-Za-z0-9 ._-]{1,120}$/.test(fileName) || fileName === "." || fileName === "..") {
        reply.code(400);
        return { error: "File name may only use letters, numbers, spaces, dots, dashes" };
      }
      if ((body.file.content ?? "").length > 1_000_000) {
        reply.code(400);
        return { error: "Starter file is too large (max ~1 MB)" };
      }
    }

    const target = path.join(parent, ...segments);
    // Belt-and-suspenders: the created path must stay inside the parent.
    // Normalise the trailing separator so a drive root ("C:\") compares right.
    const rp = path.resolve(parent);
    const rpWithSep = rp.endsWith(path.sep) ? rp : rp + path.sep;
    const rt = path.resolve(target);
    if (rt !== rp && !rt.startsWith(rpWithSep)) {
      reply.code(400);
      return { error: "That folder path escapes the parent folder" };
    }
    if (fs.existsSync(target)) {
      reply.code(409);
      return { error: `"${name}" already exists here` };
    }
    try {
      fs.mkdirSync(target, { recursive: true }); // creates intermediate folders
    } catch (err) {
      reply.code(500);
      return { error: `Couldn't create the folder: ${(err as Error).message}` };
    }

    // Write the starter file (before git init, so a later publish commits it).
    let file: string | undefined;
    if (fileName) {
      try {
        fs.writeFileSync(path.join(target, fileName), body.file?.content ?? "");
        file = fileName;
      } catch (err) {
        return { path: target, git: false, fileWarning: `Folder created, but the file couldn't be written: ${(err as Error).message}` };
      }
    }

    let git = false;
    let gitWarning: string | undefined;
    if (body.git) {
      try {
        // -b main gives the repo a named branch straight away (shown in the
        // tab title) even before the first commit.
        await execFileAsync("git", ["-C", target, "init", "-b", "main"], {
          timeout: 15_000,
          windowsHide: true,
        });
        git = true;
      } catch (err) {
        const e = err as NodeJS.ErrnoException;
        gitWarning =
          e.code === "ENOENT"
            ? "Folder created, but git isn't installed so it wasn't initialised."
            : `Folder created, but 'git init' failed: ${(e.message ?? "").trim()}`;
      }
    }
    return { path: target, git, file, gitWarning };
  });

  // ------------------------------ publish an existing local folder to GitHub
  app.post("/api/github/publish", async (req, reply) => {
    const body = (req.body ?? {}) as { path?: string; name?: string; visibility?: string };
    const dir = body.path ? validateDirPath(body.path) : null;
    if (!dir) {
      reply.code(400);
      return { error: "That folder can't be published" };
    }
    const name = (body.name ?? "").trim();
    if (!isValidRepoComponent(name)) {
      reply.code(400);
      return { error: "Repo name may only use letters, numbers, dots, dashes, underscores (and cannot start with '-' or be '.' / '..')" };
    }
    if (body.visibility !== "public" && body.visibility !== "private") {
      reply.code(400);
      return { error: "Choose whether the repo is public or private" };
    }

    const run = (cmd: string, args: string[], timeout = 30_000) =>
      execFileAsync(cmd, args, { cwd: dir, timeout, windowsHide: true });

    try {
      // 1. Make sure it's a git repo.
      if (!fs.existsSync(path.join(dir, ".git"))) {
        await run("git", ["init", "-b", "main"]);
      }
      // 2. Make sure there's at least one commit (gh --push needs something to push).
      let hasCommit = true;
      try {
        await run("git", ["rev-parse", "HEAD"]);
      } catch {
        hasCommit = false;
      }
      if (!hasCommit) {
        const giPath = path.join(dir, ".gitignore");
        if (!fs.existsSync(giPath)) fs.writeFileSync(giPath, DEFAULT_GITIGNORE);
        const readme = path.join(dir, "README.md");
        if (!fs.existsSync(readme)) fs.writeFileSync(readme, `# ${name}\n`);

        const { stdout: candidateOut } = await run("git", [
          "ls-files",
          "-z",
          "--cached",
          "--others",
          "--exclude-standard",
        ]);
        const secrets = findSecretFiles(candidateOut.split("\0").filter(Boolean));
        if (secrets.length > 0) {
          reply.code(400);
          return {
            error: `Refusing to publish — these files look like secrets and would be committed: ${secrets.join(", ")}. Remove them or add them to .gitignore first.`,
          };
        }

        await run("git", ["add", "-A"]);
        await run("git", ["commit", "-m", "Initial commit"]);
      } else {
        const { stdout: trackedOut } = await run("git", ["ls-tree", "-r", "-z", "--name-only", "HEAD"]);
        const secrets = findSecretFiles(trackedOut.split("\0").filter(Boolean));
        if (secrets.length > 0) {
          reply.code(400);
          return {
            error: `Refusing to publish — these tracked files look like secrets and would be pushed: ${secrets.join(", ")}. Remove them from git history first.`,
          };
        }
      }
      // 3. Create the GitHub repo from this folder and push.
      const { stdout } = await run(
        "gh",
        [
          "repo",
          "create",
          name,
          body.visibility === "public" ? "--public" : "--private",
          "--source",
          ".",
          "--remote",
          "origin",
          "--push",
        ],
        120_000
      );
      const url = (stdout.match(/https?:\/\/\S+/) ?? [""])[0].trim();
      return { ok: true, url };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      reply.code(500);
      const stderr = (e.stderr ?? "").trim();
      if (e.code === "ENOENT") {
        return { error: "Need git and the GitHub CLI (gh) installed to publish." };
      }
      if (/already exists/i.test(stderr)) {
        return { error: `A repo named "${name}" already exists on your GitHub account.` };
      }
      if (/auth|not logged in/i.test(stderr)) {
        return { error: "GitHub CLI isn't signed in. Run 'gh auth login', then try again." };
      }
      if (/please tell me who you are|user\.email|user\.name/i.test(stderr)) {
        return {
          error:
            "git has no name/email configured for the commit. Set them with 'git config --global user.name' and 'user.email', then retry.",
        };
      }
      return { error: `Publish failed: ${stderr || e.message}` };
    }
  });

  // -------------------------------------------------- create a new GitHub repo
  app.post("/api/github/create", async (req, reply) => {
    const body = (req.body ?? {}) as {
      name?: string;
      visibility?: string;
      description?: string;
    };
    const name = (body.name ?? "").trim();
    if (!isValidRepoComponent(name)) {
      reply.code(400);
      return { error: "Repo name may only use letters, numbers, dots, dashes, underscores (and cannot start with '-' or be '.' / '..')" };
    }
    if (body.visibility !== "public" && body.visibility !== "private") {
      reply.code(400);
      return { error: "Choose whether the repo is public or private" };
    }
    const target = path.join(workspaceRoot, name);
    if (!staysInside(workspaceRoot, target)) {
      reply.code(400);
      return { error: "Repository path escapes the workspace folder" };
    }
    if (fs.existsSync(target)) {
      reply.code(409);
      return { error: `A folder named "${name}" already exists in your workspace` };
    }

    fs.mkdirSync(workspaceRoot, { recursive: true });
    const args = [
      "repo",
      "create",
      name,
      body.visibility === "public" ? "--public" : "--private",
      "--add-readme", // gives the repo a first commit so it's usable immediately
      "--clone",
    ];
    const description = (body.description ?? "").trim();
    if (description) args.push("--description", description);

    try {
      // --clone drops the repo into <cwd>/<name>, so run from the workspace root.
      await execFileAsync("gh", args, {
        cwd: workspaceRoot,
        timeout: 120_000,
        windowsHide: true,
      });
      return { path: target };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      reply.code(500);
      if (e.code === "ENOENT") {
        return { error: "GitHub CLI (gh) isn't installed. Install it from https://cli.github.com." };
      }
      const stderr = (e.stderr ?? "").trim();
      if (/already exists/i.test(stderr)) {
        return { error: `A repo named "${name}" already exists on your GitHub account.` };
      }
      if (/auth|not logged in/i.test(stderr)) {
        return { error: "GitHub CLI isn't signed in. Run 'gh auth login', then try again." };
      }
      return { error: `Couldn't create the repo: ${stderr || e.message}` };
    }
  });

  // -------------------------------------------------- reveal folder in Explorer
  app.post("/api/reveal", async (req, reply) => {
    const body = (req.body ?? {}) as { path?: string };
    const resolved = body.path ? validateDirPath(body.path) : null;
    if (!resolved) {
      reply.code(400);
      return { error: "Not a folder that can be opened" };
    }
    // explorer.exe returns exit code 1 even on success, so ignore the result.
    execFile("explorer.exe", [resolved], { windowsHide: true }, () => {});
    return { ok: true };
  });

  // ------------------------------------------------------------ github repos
  app.get("/api/github/repos", async (_req, reply) => {
    try {
      const { stdout } = await execFileAsync(
        "gh",
        ["repo", "list", "--json", "name,owner,updatedAt", "--limit", "50"],
        { timeout: 20_000, windowsHide: true }
      );
      const raw = JSON.parse(stdout) as {
        name: string;
        owner: { login: string };
        updatedAt: string;
      }[];
      const repos = await Promise.all(
        raw.map(async (r) => {
          const valid = isValidRepoComponent(r.owner.login) && isValidRepoComponent(r.name);
          const plan = valid ? await resolveCloneDestination(workspaceRoot, r.owner.login, r.name) : null;
          return {
            name: r.name,
            nameWithOwner: `${r.owner.login}/${r.name}`,
            updatedAt: r.updatedAt,
            cloned: !!plan && "existing" in plan && plan.existing,
          };
        })
      );
      return { repos };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      reply.code(400);
      if (e.code === "ENOENT") {
        return {
          error:
            "GitHub CLI (gh) isn't installed. Install it from https://cli.github.com, run 'gh auth login', then try again.",
        };
      }
      if (/auth\s*login|not logged in|authentication/i.test(e.stderr ?? "")) {
        return {
          error: "GitHub CLI isn't signed in. Run 'gh auth login' in any terminal, then try again.",
        };
      }
      return { error: `gh failed: ${(e.stderr ?? e.message ?? "unknown error").trim()}` };
    }
  });

  // ------------------------------------------------------------ github clone
  app.post("/api/github/clone", async (req, reply) => {
    const body = (req.body ?? {}) as { nameWithOwner?: string };
    const nameWithOwner = (body.nameWithOwner ?? "").trim();
    const parts = nameWithOwner.split("/");
    if (parts.length !== 2 || !isValidRepoComponent(parts[0]) || !isValidRepoComponent(parts[1])) {
      reply.code(400);
      return { error: "Invalid repository name" };
    }
    const [owner, repoName] = parts;
    const plan = await resolveCloneDestination(workspaceRoot, owner, repoName);
    if ("conflict" in plan) {
      reply.code(409);
      return { error: plan.conflict };
    }
    if (plan.existing) {
      return { path: plan.path, existing: true };
    }
    const target = plan.path;

    fs.mkdirSync(workspaceRoot, { recursive: true });
    try {
      await execFileAsync("gh", ["repo", "clone", nameWithOwner, target], {
        timeout: 300_000,
        windowsHide: true,
      });
      return { path: target, existing: false };
    } catch (err) {
      const e = err as NodeJS.ErrnoException & { stderr?: string };
      reply.code(500);
      if (e.code === "ENOENT") {
        return { error: "GitHub CLI (gh) isn't installed. Install it from https://cli.github.com." };
      }
      return { error: `Clone failed: ${(e.stderr ?? e.message ?? "unknown error").trim()}` };
    }
  });
}
