import { useEffect, useRef, useState } from "react";
import type { WorkspaceSummary } from "./api";
import { Button, Modal } from "./components";

/**
 * Saved workspaces: save the panes you have open now (folders, Claude
 * options, tab names and how they are split) under a name, and reopen the
 * whole set later with one click.
 */
export default function WorkspacesModal({
  workspaces,
  openPaneCount,
  onSave,
  onOpen,
  onDelete,
  onClose,
}: {
  workspaces: WorkspaceSummary[] | null;
  /** Terminal panes open right now — what "Save" would capture. */
  openPaneCount: number;
  onSave: (name: string) => Promise<string | null>;
  onOpen: (ws: WorkspaceSummary) => void;
  onDelete: (ws: WorkspaceSummary) => Promise<void>;
  onClose: () => void;
}) {
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (openPaneCount > 0) inputRef.current?.focus();
  }, [openPaneCount]);

  const nameTaken = workspaces?.some((w) => w.name.toLowerCase() === name.trim().toLowerCase());

  const save = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    setMessage(null);
    const error = await onSave(name.trim());
    setBusy(false);
    if (error) setMessage({ ok: false, text: error });
    else {
      setMessage({ ok: true, text: `Saved "${name.trim()}".` });
      setName("");
    }
  };

  return (
    <Modal title="Workspaces" onClose={onClose} wide>
      {/* Save current */}
      <div className="mb-4">
        <p className="mb-1 text-xs uppercase text-neutral-500">Save what's open now</p>
        {openPaneCount === 0 ? (
          <p className="text-sm text-neutral-500">Open some sessions first — there's nothing to save yet.</p>
        ) : (
          <>
            <div className="flex gap-2">
              <input
                ref={inputRef}
                value={name}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") void save();
                }}
                maxLength={60}
                placeholder="Workspace name, e.g. multiclaude dev"
                spellCheck={false}
                className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100 outline-none focus:border-blue-600"
              />
              <Button kind="primary" onClick={() => void save()} disabled={!name.trim() || busy}>
                {nameTaken ? "Replace" : "Save"}
              </Button>
            </div>
            <p className="mt-1 text-xs text-neutral-500">
              Saves your {openPaneCount} open pane{openPaneCount === 1 ? "" : "s"}: their folders, whether
              they start Claude (and with which options), tab names, and the split layout.
              {nameTaken && " A workspace with this name already exists — saving replaces it."}
            </p>
          </>
        )}
        {message && (
          <p
            className={`mt-2 rounded px-3 py-1.5 text-sm ${
              message.ok ? "bg-green-950 text-green-300" : "bg-red-950 text-red-300"
            }`}
          >
            {message.text}
          </p>
        )}
      </div>

      {/* Saved list */}
      <div className="border-t border-neutral-700 pt-3">
        <p className="mb-1 text-xs uppercase text-neutral-500">Saved workspaces</p>
        {workspaces === null ? (
          <p className="text-sm text-neutral-500">Loading…</p>
        ) : workspaces.length === 0 ? (
          <p className="text-sm text-neutral-500">None saved yet.</p>
        ) : (
          <>
            {openPaneCount > 0 && (
              <p className="mb-2 text-xs text-neutral-500">
                Opening one starts fresh sessions in its folders and switches to its layout. Your{" "}
                {openPaneCount} open pane{openPaneCount === 1 ? " stays" : "s stay"} open as extra tabs.
              </p>
            )}
            <div className="flex flex-col gap-1.5">
              {workspaces.map((w) => (
                <div
                  key={w.id}
                  className="flex items-center gap-3 rounded border border-neutral-800 bg-neutral-900/60 px-3 py-2"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-neutral-100">
                      {w.name}
                      <span className="ml-2 text-xs font-normal text-neutral-500">
                        {w.panes.length} pane{w.panes.length === 1 ? "" : "s"}
                      </span>
                    </p>
                    <p className="truncate text-xs text-neutral-500" title={w.panes.map((p) => p.cwd).join("\n")}>
                      {w.panes.map((p) => p.name).join(" · ")}
                    </p>
                  </div>
                  {confirmDelete === w.id ? (
                    <>
                      <span className="text-xs text-neutral-400">Delete it?</span>
                      <Button
                        kind="danger"
                        onClick={() => {
                          setConfirmDelete(null);
                          void onDelete(w);
                        }}
                      >
                        Delete
                      </Button>
                      <Button onClick={() => setConfirmDelete(null)}>Keep</Button>
                    </>
                  ) : (
                    <>
                      <button
                        onClick={() => setConfirmDelete(w.id)}
                        title="Delete this saved workspace (your sessions and folders aren't touched)"
                        className="text-xs text-neutral-500 hover:text-red-400"
                      >
                        Delete
                      </button>
                      <Button kind="primary" onClick={() => onOpen(w)}>
                        Open
                      </Button>
                    </>
                  )}
                </div>
              ))}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
