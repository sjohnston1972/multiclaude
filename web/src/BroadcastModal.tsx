import { useEffect, useRef, useState } from "react";
import { api, SessionInfo } from "./api";
import { Button, Modal } from "./components";

/**
 * Type one command and send it (with Enter) to several live sessions at once —
 * all of them, or only the ones you tick — e.g. tell every Claude the same
 * thing, or run `/clear` everywhere. Presets
 * cover the most common Claude slash commands, shell commands, and controls.
 */

interface Preset {
  label: string;
  command: string;
  enter?: boolean; // false = send raw with no trailing Enter (control sequences)
  title?: string;
}

const CLAUDE_PRESETS: Preset[] = [
  { label: "/clear", command: "/clear", title: "Clear each Claude conversation" },
  { label: "/compact", command: "/compact", title: "Compact each conversation" },
  { label: "/cost", command: "/cost", title: "Show token cost in each session" },
  { label: "/status", command: "/status", title: "Show status in each session" },
  { label: "/model", command: "/model", title: "Open the model picker in each session" },
  { label: "/exit", command: "/exit", title: "Exit Claude in every session" },
];

const SHELL_PRESETS: Preset[] = [
  { label: "cls", command: "cls", title: "Clear the terminal screen" },
  { label: "git status", command: "git status" },
  { label: "git pull", command: "git pull" },
  { label: "git fetch --all", command: "git fetch --all" },
];

// Control sequences are sent raw (no trailing Enter). fromCharCode keeps the
// literal control bytes out of the source file.
const CTRL_C = String.fromCharCode(3); // ETX
const ESC = String.fromCharCode(27);
const CONTROL_PRESETS: Preset[] = [
  { label: "Enter ⏎", command: "", enter: true, title: "Send a bare Enter to every session" },
  {
    label: "Interrupt (Ctrl-C)",
    command: CTRL_C,
    enter: false,
    title: "Send Ctrl-C to interrupt every session",
  },
  { label: "Esc", command: ESC, enter: false, title: "Send Escape to every session" },
];

export default function BroadcastModal({
  onClose,
  attentionIds,
  names,
}: {
  onClose: () => void;
  /** Sessions currently wanting attention (green dot) — for "Waiting" quick-select. */
  attentionIds: Set<string>;
  /** Tab names by session id, so the list matches what you see on the tabs. */
  names: Record<string, string>;
}) {
  const [command, setCommand] = useState("");
  const [sent, setSent] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sessions, setSessions] = useState<SessionInfo[] | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
    api<SessionInfo[]>("/api/sessions")
      .then((list) => {
        setSessions(list);
        setSelected(new Set(list.map((s) => s.id))); // everything ticked by default
      })
      .catch(() => setSessions(null));
  }, []);

  const waitingIds = (sessions ?? []).filter((s) => attentionIds.has(s.id)).map((s) => s.id);
  const allSelected = sessions !== null && sessions.every((s) => selected.has(s.id));

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const send = async (cmd: string, enter = true, label?: string) => {
    setError(null);
    setSent(null);
    if (sessions !== null && selected.size === 0) {
      setError("Pick at least one session to send to.");
      return;
    }
    try {
      // If the session list couldn't load, or everything is ticked, send to
      // all — that also covers a session started while this window was open.
      const ids = sessions === null || allSelected ? undefined : [...selected];
      const r = await api<{ sent: number }>("/api/broadcast", {
        method: "POST",
        body: { command: cmd, enter, ids },
      });
      setSent(`Sent ${label ? `"${label}" ` : ""}to ${r.sent} session${r.sent === 1 ? "" : "s"}.`);
      inputRef.current?.focus();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const quick = (label: string, ids: string[], title: string) => (
    <button
      onClick={() => setSelected(new Set(ids))}
      title={title}
      className="rounded border border-neutral-700 px-2 py-0.5 text-xs text-neutral-300 hover:bg-neutral-700 hover:text-white"
    >
      {label}
    </button>
  );

  const presetRow = (heading: string, presets: Preset[]) => (
    <div className="mb-2">
      <p className="mb-1 text-xs uppercase text-neutral-500">{heading}</p>
      <div className="flex flex-wrap gap-1.5">
        {presets.map((p) => (
          <button
            key={p.label}
            title={p.title ?? `Send "${p.command}" to the ticked sessions`}
            onClick={() => void send(p.command, p.enter ?? true, p.label)}
            className="rounded border border-neutral-700 bg-neutral-800 px-2.5 py-1 text-sm text-neutral-200 hover:border-blue-600 hover:bg-neutral-700"
          >
            {p.label}
          </button>
        ))}
      </div>
    </div>
  );

  return (
    <Modal title="Broadcast" onClose={onClose} wide>
      {sessions === null ? (
        <p className="mb-3 text-neutral-400">
          Couldn't load the session list — this will send to every live session.
        </p>
      ) : (
        <div className="mb-3">
          <div className="mb-1.5 flex items-center gap-1.5">
            <span className="mr-1 text-xs uppercase text-neutral-500">Send to</span>
            {quick("All", sessions.map((s) => s.id), "Tick every session")}
            {quick("None", [], "Untick every session")}
            {quick(
              `Waiting (${waitingIds.length})`,
              waitingIds,
              "Tick only the sessions with a green dot — the ones waiting for you"
            )}
            <span className="ml-auto text-xs text-neutral-400">
              {selected.size} of {sessions.length} ticked
            </span>
          </div>
          <div className="max-h-48 overflow-y-auto rounded border border-neutral-800">
            {sessions.length === 0 && (
              <p className="px-3 py-2 text-sm text-neutral-500">No live sessions.</p>
            )}
            {sessions.map((s) => (
              <label
                key={s.id}
                className="flex cursor-pointer items-center gap-2 px-3 py-1 text-sm hover:bg-neutral-800"
              >
                <input
                  type="checkbox"
                  checked={selected.has(s.id)}
                  onChange={() => toggle(s.id)}
                  className="accent-blue-600"
                />
                <span
                  className={
                    "inline-block h-2 w-2 shrink-0 rounded-full " +
                    (attentionIds.has(s.id) ? "bg-emerald-400" : "bg-transparent")
                  }
                  title={attentionIds.has(s.id) ? "Waiting for you" : undefined}
                />
                <span className="shrink-0 text-neutral-100">{names[s.id] ?? s.title}</span>
                <span className="truncate text-xs text-neutral-500">{s.cwd}</span>
              </label>
            ))}
          </div>
        </div>
      )}
      {error && <p className="mb-2 rounded bg-red-950 px-3 py-1.5 text-red-300">{error}</p>}
      {sent && !error && <p className="mb-2 rounded bg-green-950 px-3 py-1.5 text-green-300">{sent}</p>}

      <div className="mb-3 flex gap-2">
        <input
          ref={inputRef}
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void send(command, true, command);
          }}
          placeholder="Command to run in the ticked sessions…"
          spellCheck={false}
          className="min-w-0 flex-1 rounded border border-neutral-700 bg-neutral-800 px-3 py-1.5 text-sm text-neutral-100 outline-none focus:border-blue-600"
        />
        <Button kind="primary" onClick={() => void send(command, true, command)}>
          Send
        </Button>
      </div>

      <div className="border-t border-neutral-700 pt-3">
        {presetRow("Claude slash commands", CLAUDE_PRESETS)}
        {presetRow("Shell", SHELL_PRESETS)}
        {presetRow("Controls", CONTROL_PRESETS)}
      </div>
    </Modal>
  );
}
