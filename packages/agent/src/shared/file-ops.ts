import { isRecord } from "./guards.ts";

export type FileOperation = { name: "read" | "write" | "edit"; path: string };

export function isFileTool(name: unknown): name is FileOperation["name"] {
  return name === "read" || name === "write" || name === "edit";
}

export function recordedFileOps(details: unknown): readonly FileOperation[] {
  if (!isRecord(details) || !Array.isArray(details.fileOps)) return [];
  return details.fileOps.flatMap((op) =>
    isRecord(op) && isFileTool(op.name) && typeof op.path === "string" && op.path
      ? [{ name: op.name, path: op.path }]
      : [],
  );
}
