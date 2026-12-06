import path from "node:path";

/**
 * Per-checkout async mutex so concurrent autonomous git operations (WIP salvage,
 * turn-boundary log reconciliation, rollback preview/reset) never collide on
 * `.git/index.lock` or race each other in the same repository.
 */
const chains = new Map<string, Promise<unknown>>();

export function withCheckoutLock<T>(dir: string, fn: () => Promise<T> | T): Promise<T> {
  const key = path.resolve(dir).toLowerCase();
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(() => fn());
  const cleanup = next.then(
    () => {
      if (chains.get(key) === cleanup) chains.delete(key);
    },
    () => {
      if (chains.get(key) === cleanup) chains.delete(key);
    },
  );
  chains.set(key, cleanup);
  return next;
}
