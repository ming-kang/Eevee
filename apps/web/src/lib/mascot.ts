import { useCallback, useEffect, useState } from "react";

export const EEVEELUTIONS = [
  "eevee",
  "vaporeon",
  "jolteon",
  "flareon",
  "espeon",
  "umbreon",
  "leafeon",
  "glaceon",
  "sylveon",
] as const;

export type MascotId = (typeof EEVEELUTIONS)[number];

export const MASCOT_STORAGE_KEY = "eevee-mascot";
export const DEFAULT_MASCOT: MascotId = "eevee";

export function parseMascot(raw: string | null | undefined): MascotId {
  const trimmed = raw?.trim() ?? "";
  return (EEVEELUTIONS as readonly string[]).includes(trimmed)
    ? (trimmed as MascotId)
    : DEFAULT_MASCOT;
}

export function readStoredMascot(storage?: Pick<Storage, "getItem">): MascotId {
  const store = storage ?? (typeof window !== "undefined" ? window.localStorage : undefined);
  try {
    return parseMascot(store?.getItem(MASCOT_STORAGE_KEY));
  } catch {
    return DEFAULT_MASCOT;
  }
}

function hashString(value: string): number {
  let hash = 5381;
  for (let i = 0; i < value.length; i += 1) {
    hash = ((hash << 5) + hash + value.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export function workerMascot(workerId: string, mascot: MascotId): MascotId {
  const pool = EEVEELUTIONS.filter((id) => id !== mascot);
  return pool[hashString(workerId) % pool.length] ?? DEFAULT_MASCOT;
}

let currentMascot: MascotId = readStoredMascot();
const listeners = new Set<(next: MascotId) => void>();

function publishMascot(next: MascotId): void {
  if (next === currentMascot) return;
  currentMascot = next;
  for (const listener of listeners) listener(next);
}

export function handleMascotStorageEvent(event: Pick<StorageEvent, "key" | "newValue">): void {
  if (event.key !== MASCOT_STORAGE_KEY || event.newValue == null) return;
  publishMascot(parseMascot(event.newValue));
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", handleMascotStorageEvent);
}

export function setGlobalMascot(next: MascotId): void {
  if (next === currentMascot) return;
  publishMascot(next);
  try {
    window.localStorage.setItem(MASCOT_STORAGE_KEY, next);
  } catch {}
}

export function resetMascotState(): void {
  currentMascot = DEFAULT_MASCOT;
  listeners.clear();
}

export function getMascot(): MascotId {
  return currentMascot;
}

export function onMascotChange(listener: (next: MascotId) => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useMascot() {
  const [mascot, setMascotState] = useState<MascotId>(() => currentMascot);

  useEffect(() => onMascotChange(setMascotState), []);

  const setMascot = useCallback((next: MascotId) => {
    setGlobalMascot(next);
  }, []);

  return { mascot, setMascot };
}
