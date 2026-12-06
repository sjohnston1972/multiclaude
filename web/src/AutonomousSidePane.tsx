import { useEffect, useState } from "react";
import Markdown from "./Markdown";

/**
 * R4 side pane: live PROGRESS.md and read-only PLAN.md (current step highlighted).
 * A populated `## Blockers` section raises a prominent banner — the single most
 * important signal in the feature. Polls the files endpoint every 2s. Rendered
 * with a lightweight dependency-free markdown component.
 */

interface Files {
  plan: string | null;
  progress: string | null;
  blockersPresent: boolean;
}

/** The leading step number, e.g. "Step 3/10: …" → 3. */
function stepNumber(currentStep: string | null): number | null {
  const m = currentStep?.match(/Step\s+(\d+)/i);
  return m ? Number(m[1]) : null;
}

export default function AutonomousSidePane({
  tabId,
  currentStep,
  stopped = false,
}: {
  tabId: string;
  currentStep: string | null;
  stopped?: boolean;
}) {
  const [files, setFiles] = useState<Files | null>(null);
  const [view, setView] = useState<"progress" | "plan">("progress");
  const [gone, setGone] = useState(false);

  useEffect(() => {
    setGone(false);
  }, [tabId]);

  useEffect(() => {
    if (stopped || gone) return;
    let alive = true;
    let t: ReturnType<typeof setInterval> | null = null;
    const load = async () => {
      try {
        const res = await fetch(`/api/autonomous/${encodeURIComponent(tabId)}/files`);
        if (res.status === 404) {
          if (t) clearInterval(t);
          if (alive) setGone(true);
          return;
        }
        if (res.ok && alive) setFiles(await res.json());
      } catch {
        /* server briefly unreachable — next poll retries */
      }
    };
    void load();
    t = setInterval(load, 2000);
    return () => {
      alive = false;
      if (t) clearInterval(t);
    };
  }, [tabId, stopped, gone]);

  const n = stepNumber(currentStep);

  return (
    <div className="flex w-96 shrink-0 flex-col border-l border-neutral-800 bg-neutral-900 text-xs">
      {(stopped || gone) && (
        <div className="border-b border-neutral-800 bg-neutral-800/60 px-3 py-1.5 text-neutral-400">
          This run is no longer active — file polling stopped.
        </div>
      )}
      {files?.blockersPresent && (
        <button
          onClick={() => setView("progress")}
          className="border-b border-amber-500 bg-amber-500/20 px-3 py-2 text-left font-semibold text-amber-300"
        >
          ⚠️ Blockers — this run stopped on an ambiguity. See PROGRESS.md.
        </button>
      )}
      <div className="flex border-b border-neutral-800">
        {(["progress", "plan"] as const).map((v) => (
          <button
            key={v}
            onClick={() => setView(v)}
            className={`px-3 py-1.5 ${view === v ? "bg-neutral-800 text-neutral-100" : "text-neutral-400 hover:text-neutral-200"}`}
          >
            {v === "progress" ? "PROGRESS.md" : "PLAN.md"}
          </button>
        ))}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {view === "progress" ? (
          files?.progress == null ? (
            <div className="text-neutral-500">No PROGRESS.md found.</div>
          ) : (
            <Markdown text={files.progress} />
          )
        ) : files?.plan == null ? (
          <div className="text-neutral-500">No PLAN.md found.</div>
        ) : (
          <Markdown text={files.plan} highlightNum={n} />
        )}
      </div>
    </div>
  );
}
