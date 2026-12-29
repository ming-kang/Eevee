const memory = new Map<string, string>();

export function recall(key: string) {
  if (memory.has(key)) return memory.get(key);
  try {
    return globalThis.window?.localStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}

export function forget(key: string) {
  memory.delete(key);
  try {
    globalThis.window?.localStorage.removeItem(key);
  } catch {}
}

export function remember(key: string, value: string) {
  try {
    if (globalThis.window) {
      window.localStorage.setItem(key, value);
      memory.delete(key);
      return;
    }
  } catch {}
  memory.set(key, value);
}
