import type { ProjectId } from "@eevee/protocol";
import { readStorageJson, removeStorage, writeStorage } from "../storage.ts";
import type { BlockChanges } from "./block-state.ts";

export const SAVED_STATE_KEY = "eevee:genui-state";
const LIMITS = { blocks: 100, slots: 32, blockChars: 4_000, totalChars: 256_000 };
const SAVE_DELAY_MS = 250;

type SessionStorage = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export const blockId = (projectId: ProjectId, messageKey: string, index: number) =>
  JSON.stringify([projectId, messageKey, index]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function survivesJson(value: unknown): boolean {
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "object" && value !== null) return Object.values(value).every(survivesJson);
  return value === null || typeof value === "string" || typeof value === "boolean";
}

export function createSavedStates(
  storage: () => SessionStorage | undefined,
  limits: Pick<typeof LIMITS, "blocks" | "totalChars"> = LIMITS,
) {
  let blocks: Map<string, BlockChanges> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function load() {
    const loaded = new Map<string, BlockChanges>();
    const target = storage();
    const rows = target && readStorageJson(SAVED_STATE_KEY, target);
    if (!Array.isArray(rows)) return loaded;
    for (const row of rows.slice(-limits.blocks))
      if (Array.isArray(row) && typeof row[0] === "string" && isRecord(row[1]))
        loaded.set(row[0], { values: row[1], typed: new Set() });
    return loaded;
  }
  const all = () => {
    blocks ??= load();
    return blocks;
  };

  function flush() {
    clearTimeout(timer);
    timer = undefined;
    const target = storage();
    if (!target) return;
    const rows: string[] = [];
    let size = 2;
    for (const [id, { values, typed }] of [...all()].reverse()) {
      const kept = Object.entries(values)
        .filter(([name, value]) => !typed.has(name) && survivesJson(value))
        .slice(0, LIMITS.slots);
      if (!kept.length) continue;
      const row = JSON.stringify([id, Object.fromEntries(kept)]);
      if (row.length > LIMITS.blockChars) continue;
      size += row.length + 1;
      if (size > limits.totalChars) break;
      rows.push(row);
    }
    if (rows.length) writeStorage(SAVED_STATE_KEY, `[${rows.reverse().join(",")}]`, target);
    else removeStorage(SAVED_STATE_KEY, target);
  }

  return {
    read: (id: string) => all().get(id),
    write(id: string, changes: BlockChanges) {
      const held = all();
      if (!held.delete(id) && !Object.keys(changes.values).length) return;
      if (Object.keys(changes.values).length) held.set(id, changes);
      for (const oldest of held.keys()) {
        if (held.size <= limits.blocks) break;
        held.delete(oldest);
      }
      timer ??= setTimeout(flush, SAVE_DELAY_MS);
    },
    forgetProject(projectId: ProjectId) {
      const prefix = `[${JSON.stringify(projectId)},`;
      const held = all();
      for (const id of [...held.keys()]) if (id.startsWith(prefix)) held.delete(id);
      flush();
    },
    flush,
  };
}

function sessionStore() {
  try {
    return window.sessionStorage;
  } catch {
    return undefined;
  }
}

export const savedStates = createSavedStates(sessionStore);

if (typeof window !== "undefined") window.addEventListener("pagehide", savedStates.flush);
