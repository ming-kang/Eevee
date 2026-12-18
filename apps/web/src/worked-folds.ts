import type { ProjectId } from "@eevee/protocol";
import { readStorageJson, writeStorage } from "./storage.ts";

const storageKey = "eevee:worked-folds";
const limit = 500;

export function rememberFold(folds: Map<string, boolean>, key: string, open: boolean, max = limit) {
  folds.delete(key);
  folds.set(key, open);
  for (const oldest of folds.keys()) {
    if (folds.size <= max) break;
    folds.delete(oldest);
  }
}

function readFolds(): Map<string, boolean> {
  const folds = new Map<string, boolean>();
  const stored = readStorageJson(storageKey);
  if (Array.isArray(stored)) {
    for (const pair of stored) {
      if (Array.isArray(pair) && typeof pair[0] === "string" && typeof pair[1] === "boolean") {
        rememberFold(folds, pair[0], pair[1]);
      }
    }
  }
  return folds;
}

let folds: Map<string, boolean> | undefined;

export function workedFold(key: string) {
  folds ??= readFolds();
  const choice = folds.get(key);
  if (choice !== undefined) rememberFold(folds, key, choice);
  return choice;
}

export function storeWorkedFold(key: string, open: boolean) {
  folds ??= readFolds();
  rememberFold(folds, key, open);
  writeStorage(storageKey, JSON.stringify([...folds]));
}

export function clearProjectWorkedFolds(projectId: ProjectId) {
  folds ??= readFolds();
  const prefix = `[${JSON.stringify(projectId)},`;
  const stale = [...folds.keys()].filter((key) => key.startsWith(prefix));
  if (stale.length === 0) return;
  for (const key of stale) folds.delete(key);
  writeStorage(storageKey, JSON.stringify([...folds]));
}
