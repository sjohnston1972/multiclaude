/**
 * Pure helpers for the supervisor loop (R8): usage-limit detection, reset-time
 * parsing, and Blockers detection. Kept separate from the manager so they're
 * unit-testable without spawning a process.
 */

const LIMIT_RE = /hit your (session|weekly) limit/i;

/** Does this turn's output indicate a usage-limit stop? */
export function isUsageLimit(text: string): boolean {
  return LIMIT_RE.test(text);
}

/**
 * Model downgrade chain, most capable first. When a turn fails and a cheaper
 * model is still available, the run switches down instead of stopping or
 * sleeping — an overnight run that dies is worse than one that finishes on a
 * lesser model.
 *
 * Only these three bare aliases participate. A pinned model id (`claude-fable-5`)
 * or anything unrecognised yields no next model, so the run keeps the operator's
 * exact choice and falls back to the old sleep/error behaviour rather than
 * silently substituting a model they didn't ask for.
 */
export const MODEL_CHAIN = ["fable", "opus", "sonnet"];

/** The next model down the chain, or null if `current` is last / not in the chain. */
export function nextModel(current: string): string | null {
  const i = MODEL_CHAIN.indexOf(current);
  if (i === -1 || i === MODEL_CHAIN.length - 1) return null;
  return MODEL_CHAIN[i + 1];
}

/** Last ~400 chars of a turn's output — enough to identify an unrecognised failure. */
export function tail(text: string, n = 400): string {
  const t = text.replace(/\s+/g, " ").trim();
  return t.length <= n ? t : "…" + t.slice(-n);
}

/** Conservative fallback if we can't parse a concrete reset time — wait an hour. */
export const RESET_FALLBACK_MS = 60 * 60 * 1000;

/**
 * Best-effort reset-time parse from a usage-limit message. When a usage-limit
 * phrase is present, slices from its last occurrence so earlier timestamps/times
 * can't mislead the parser. Prefers an explicit `resets ...` phrase before
 * falling back to a bare ISO 8601 timestamp or clock time ("3pm", "4:30pm");
 * otherwise falls back to now + 1h.
 */
export function parseResetTime(text: string, now: number): number {
  let scope = text;
  const limitGlobal = new RegExp(LIMIT_RE.source, "gi");
  let lastIdx = -1;
  let lm: RegExpExecArray | null;
  while ((lm = limitGlobal.exec(text)) !== null) lastIdx = lm.index;
  if (lastIdx !== -1) scope = text.slice(lastIdx, lastIdx + 300);

  const isoRe = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/;
  const resetsIso = scope.match(new RegExp(`resets?\\b[^.\\n]*?(${isoRe.source})`, "i"));
  const isoStr = resetsIso?.[1] ?? scope.match(isoRe)?.[0];
  if (isoStr) {
    const t = Date.parse(isoStr);
    if (!Number.isNaN(t) && t > now) return t;
  }

  const clockMatch =
    scope.match(/resets?\b[^.\n]*?\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i) ??
    scope.match(/\b(\d{1,2})(?::(\d{2}))?\s*(am|pm)\b/i);
  if (clockMatch) {
    let h = Number(clockMatch[1]) % 12;
    if (/pm/i.test(clockMatch[3])) h += 12;
    const m = clockMatch[2] ? Number(clockMatch[2]) : 0;
    const d = new Date(now);
    d.setHours(h, m, 0, 0);
    let t = d.getTime();
    if (t <= now) t += 24 * 60 * 60 * 1000; // next occurrence
    return t;
  }
  return now + RESET_FALLBACK_MS;
}

/**
 * True when PROGRESS.md carries a *populated* `## Blockers` section — i.e. Claude
 * wrote a real blocker, not just the empty template placeholder. This is the
 * single most important signal in the feature (R4), so it must not fire on the
 * seeded empty section.
 */
/** Placeholders Claude writes to mean "no blockers" — must NOT trip the banner. */
const NO_BLOCKERS = new Set([
  "none",
  "n a",
  "na",
  "no",
  "no blocker",
  "no blockers",
  "no blocker yet",
  "no blockers yet",
  "nothing",
  "nothing yet",
  "none yet",
  "none so far",
  "tbd",
]);

export function hasBlockers(progressText: string): boolean {
  const start = progressText.search(/^##\s+Blockers\b/m);
  if (start === -1) return false;
  const after = progressText.slice(start).replace(/^##\s+Blockers\b[^\n]*\n?/, "");
  const next = after.search(/^##\s/m); // end at the next heading, if any
  const section = next === -1 ? after : after.slice(0, next);
  const body = section.replace(/<!--[\s\S]*?-->/g, "").trim(); // drop HTML-comment guidance
  if (!body) return false;
  // "- (none)", "None.", "N/A", "no blockers yet" etc. are not real blockers.
  const norm = body.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
  return !NO_BLOCKERS.has(norm);
}
