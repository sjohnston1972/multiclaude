// Ask a terminal pane to take keyboard focus, by session id. Used when the
// app jumps to a pane that is already on screen (so it gets no "became
// visible" event of its own).
const EVENT = "multiclaude:focus-session";

export function focusSession(sessionId: string): void {
  window.dispatchEvent(new CustomEvent<string>(EVENT, { detail: sessionId }));
}

export function onFocusSession(sessionId: string, focus: () => void): () => void {
  const handler = (e: Event) => {
    if ((e as CustomEvent<string>).detail === sessionId) focus();
  };
  window.addEventListener(EVENT, handler);
  return () => window.removeEventListener(EVENT, handler);
}
