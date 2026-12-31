const MAX_TOASTS = 4;

type ToastEntry = { id: number; key?: string; tone?: string; durationMs?: number };

export function putToast<T extends ToastEntry>(items: readonly T[], item: T): T[] {
  const existing = item.key === undefined ? -1 : items.findIndex((entry) => entry.key === item.key);
  if (existing >= 0) return items.map((entry, index) => (index === existing ? item : entry));
  const next = [...items, item];
  if (next.length <= MAX_TOASTS) return next;
  const transient = next.findIndex((entry) => entry.tone !== "error" || entry.durationMs !== 0);
  const evict = Math.max(transient, 0);
  return next.filter((_, index) => index !== evict);
}

export function removeToast<T extends ToastEntry>(
  items: readonly T[],
  idOrKey: number | string,
): T[] {
  return items.filter((entry) =>
    typeof idOrKey === "number" ? entry.id !== idOrKey : entry.key !== idOrKey,
  );
}
