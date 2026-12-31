import { mkdirSync, renameSync, rmdirSync, unlinkSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { inspectProjectSession } from "@eevee/core";
import {
  checkSession,
  type DataDirLayout,
  OWNER_FILE,
  PROJECT_DB_FILE,
  projectContents,
  projectDirectoryExists,
  projectPaths,
  verifyProjectDirectory,
} from "./data-dir.ts";
import type { EngineStore, ProjectDeletion } from "./store.ts";

async function verifyDeletionTarget(dir: string, { id, initialized }: ProjectDeletion) {
  verifyProjectDirectory(dir, id);
  projectContents(dir);
  if (!checkSession(dir, id, initialized)) return;
  const storage = await openNodeSqliteStorage(join(dir, PROJECT_DB_FILE));
  try {
    await inspectProjectSession(storage, id, !initialized);
  } finally {
    await storage.close(BACKGROUND_CONTEXT);
  }
}

export async function finishProjectDeletion(
  layout: DataDirLayout,
  store: EngineStore,
  deletion: ProjectDeletion,
): Promise<void> {
  const { id, deletingAt } = deletion;
  const source = projectPaths(layout, id).dir;
  const target = join(layout.trashDir, `${id}-${deletingAt}`);
  function remaining() {
    if (!Number.isSafeInteger(deletingAt) || deletingAt <= 0 || !store.isDeleting(deletion))
      throw new Error(`Stale deletion record: ${id}`);
    const active = projectDirectoryExists(layout.projectsDir) && projectDirectoryExists(source);
    const moved = projectDirectoryExists(layout.trashDir) && projectDirectoryExists(target);
    if (active && moved)
      throw new Error(`Conflicting project deletion paths: ${source}, ${target}`);
    return active ? source : moved ? target : undefined;
  }
  const dir = remaining();
  if (dir) {
    await verifyDeletionTarget(dir, deletion);
    if (remaining() !== dir) throw new Error(`Project path changed during deletion: ${id}`);
    verifyProjectDirectory(dir, id);
    if (dir === source) {
      if (!projectDirectoryExists(layout.trashDir)) mkdirSync(layout.trashDir);
      renameSync(source, target);
    }
    const workDir = join(target, "work");
    if (projectDirectoryExists(workDir)) rmdirSync(workDir);
    for (const name of projectContents(target)) {
      if (name === "work" || name === OWNER_FILE || name.startsWith(PROJECT_DB_FILE)) continue;
      await rm(join(target, name), { recursive: true, maxRetries: 10, retryDelay: 100 });
    }
    if (remaining() !== target) throw new Error(`Project path changed during cleanup: ${id}`);
    verifyProjectDirectory(target, id);
    const hasSession = checkSession(target, id, deletion.initialized);
    for (const name of projectContents(target)) {
      if (name.startsWith(`${PROJECT_DB_FILE}-`)) unlinkSync(join(target, name));
    }
    if (hasSession) unlinkSync(join(target, PROJECT_DB_FILE));
    unlinkSync(join(target, OWNER_FILE));
    rmdirSync(target);
  }
  if (remaining() || !store.finishProjectDeletion(deletion))
    throw new Error(`Incomplete project deletion: ${id}`);
}
