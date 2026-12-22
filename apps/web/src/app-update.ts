import { onReconnect } from "./connection.ts";

type AppUpdate = "none" | "available" | "dismissed";

const watchers = new Set<() => void>();
let update: AppUpdate = "none";

function setUpdate(next: AppUpdate) {
  update = next;
  for (const notify of [...watchers]) notify();
}

export function appUpdate(): AppUpdate {
  return update;
}

export function watchAppUpdate(listener: () => void) {
  watchers.add(listener);
  return () => {
    watchers.delete(listener);
  };
}

export function dismissAppUpdate() {
  setUpdate("dismissed");
}

export async function checkForUpdate(entry: string | null | undefined): Promise<void> {
  if (!entry || update !== "none") return;
  try {
    const response = await fetch("/", { cache: "no-store", headers: { accept: "text/html" } });
    if (response.ok && !(await response.text()).includes(entry)) setUpdate("available");
  } catch {}
}

export function watchForUpdates() {
  const entry = document.querySelector('script[type="module"][src]')?.getAttribute("src");
  const check = () => void checkForUpdate(entry);
  onReconnect(check);
  window.addEventListener("vite:preloadError", check);
}
