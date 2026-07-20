# Arming an autonomous run — design

**Date:** 2026-07-20
**Status:** approved for planning
**Area:** `server/autonomous/` (R6 pre-flight, R7 launch), `web/src/AutonomousNewDialog.tsx`

## 1. Problem

Between two autonomous runs on the same repo there is a mechanical step that
nothing in multiclaude performs: committing the handoff artifacts so the working
tree is clean again.

The sequence that produces it is normal and correct. Run 1 ends by archiving
`PLAN.md` and `PROGRESS.md` into `docs/runs/<date>-<name>/` and writing `DONE` at
the repo root, and commits that. Arming run 2 then means moving `DONE` into the
archive and writing a new `PLAN.md` — neither of which is committed by whoever
authored them.

Pre-flight's `clean-tree` check (`preflight.ts:57-73`) is a hard `fail`, so
Launch is disabled until someone commits. Nothing in the app can do it:
`prepareLaunch` commits only a seeded `PROGRESS.md` (`launch.ts:40-46`) and the
`.gitignore` entry (`launch.ts:52-64`). The result is that every run boundary
requires an interactive Claude session to run two git commands.

Observed on 2026-07-20 in `C:\cloudflare_projects\habit`:

```
R  DONE -> docs/runs/2026-07-20-foundation-auth-habit-library/DONE
?? PLAN.md
```

A second, related failure was observed the same day. Run `5c945dae` reached
`state: "done"`, and pressing **Resume** on its tab relaunched a supervisor for a
finished run. Under the run discipline a fresh turn that sees `DONE` at the repo
root stops immediately, so such a run can only burn a turn's tokens to no effect.
Pre-flight does not currently look for `DONE`.

## 2. Goals

- One click in the launch dialog turns an armable dirty tree into a commit, so
  pre-flight goes green without an interactive session.
- Never sweep unrelated work into that commit.
- Refuse to launch a run that would stop on turn one because `DONE` is present.

## 3. Non-goals

- **Authoring `PLAN.md`.** The human (or an interactive Claude via the existing
  `draft-plan` helper) still decides what the next run builds. Automatic plan
  generation stays out of scope, as it already is in `planAuthoring.ts`.
- **Archiving a finished run.** Moving `DONE` and the plan into `docs/runs/` is
  the ending run's job under the discipline block. Arming commits such a move if
  it is already staged; it does not perform one.
- A general-purpose "tidy this repo" action outside the launch flow.

## 4. Design

### 4.1 Two pre-flight changes

**New check `done-absent`.** Fails when `DONE` exists at the repo root:

> DONE present — the previous run hasn't been archived; a new run would read it
> and stop on turn one.

This is independent of arming. Arming cannot clear it by committing a `DONE`
that is still at the root; it clears only when the commit includes a staged
*move* of `DONE` into the archive, which is the common case.

**`clean-tree` gains a classification.** It still fails on a dirty tree, but now
also reports whether the dirt is armable, and `PreflightResult` carries
`armable: boolean` and `armableFiles: string[]`.

### 4.2 The allowlist

Arming is offered only when *every* dirty entry falls within:

```
PLAN.md
PROGRESS.md
DONE
docs/runs/**
```

`git status --porcelain` reports a rename as two paths
(`R  DONE -> docs/runs/.../DONE`). **Both** sides must be allowlisted for the
entry to qualify; otherwise a rename could move an arbitrary file into
`docs/runs/` and be committed.

If any entry falls outside, `armable` is false and `clean-tree`'s detail names
the offending files, capped at 10 so a large diff does not flood the dialog.
There is no partial commit and no per-file opt-in.

### 4.3 Flow

1. `git add` — the allowlisted paths, named explicitly. Never `git add -A`.
2. `git commit -m "chore: arm autonomous run (PLAN.md + run archive)"`,
   matching the existing style of `chore: seed PROGRESS.md for autonomous run`.
3. `git push` — best effort, plain `git push` with no arguments. It does not
   pass `-u` or name a remote, so a branch with no upstream fails cleanly and is
   reported rather than having an upstream chosen for it. On failure the git
   stderr is surfaced and the operation still reports success, consistent with
   the run discipline's rule that a failed push is noted and worked around, not
   treated as a blocker.
4. Re-run pre-flight and return the fresh result so the dialog updates in place.

Arming runs *before* `prepareLaunch` takes the rollback tag, so the armed commit
is part of the run's baseline. `git reset --hard <tag>` therefore rolls back the
run's work while keeping the plan that directed it.

## 5. Code surface

**New — `server/autonomous/arming.ts`:**

- `ARMABLE_PATHS` — the allowlist constant.
- `parsePorcelain(stdout)` — entries, yielding both paths for a rename.
- `classifyTree(projectDir)` → `{ dirty, armable, armablePaths, blockers }`.
- `armRun(projectDir)` → `{ committed, pushed, pushError? }`.

This stays out of `preflight.ts`, which is already 137 lines covering seven
unrelated checks. The porcelain parsing is the subtlest logic in the feature and
is worth testing without constructing a whole pre-flight.

**Edits:**

| File | Change |
|---|---|
| `preflight.ts` | `clean-tree` uses `classifyTree`; add `done-absent`; extend `PreflightResult` |
| `routes.ts` | `POST /api/autonomous/arm` |
| `AutonomousNewDialog.tsx` | Button + file list when `armable`; replace pre-flight state from the response |

## 6. Error handling

| Condition | Behaviour |
|---|---|
| Not armable but endpoint called (stale UI) | `409` with the blocker list; no commit |
| Tree became clean between check and click | No-op, return fresh pre-flight, report success |
| Commit fails (hook, GPG signing) | `500` carrying git's stderr verbatim |
| Push fails | `ok: true` with `pushError` rendered as a warning; launch stays enabled |
| `projectDir` missing or traversing | `400`, matching the `scaffold` route's validation |

Every message reaches the UI in plain English; none are console-only.

## 7. Testing

**New `scripts/arming-test.ts`**, following the house pattern of seeding
throwaway git repos under `os.tmpdir()` and running via `npx tsx`:

- A rename entry yields both paths and qualifies as armable.
- A stray edited source file makes the tree non-armable and is named in the
  blockers.
- Arming commits *only* allowlisted paths — asserted by inspecting the resulting
  commit's file list, not merely its exit code.
- A repo with no remote reports `pushError` and still reports success.

**`scripts/preflight-test.ts`** gains a `DONE`-at-root case asserting
`done-absent` is `fail` and `canLaunch` is false.

## 8. Compatibility

`done-absent` is a new hard `fail` and can block a repo that previously launched.
This is intended: such a launch would have ended on turn one. The existing
`seedRepo()` helper in `preflight-test.ts` does not create `DONE`, so current
tests stay green.

`PreflightResult` gains two fields rather than changing any, so existing
consumers are unaffected.
