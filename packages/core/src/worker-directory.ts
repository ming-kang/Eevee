import { resolve } from "node:path";
import { formatEeveeRef, projectFileRoots, workspaceRoot } from "@eevee/protocol";
import { ProjectError } from "./errors.ts";
import type { ProjectConfig } from "./project-config.ts";
import { directoryRef, PROJECT_BASE } from "./router-files.ts";
import { locateWorkspacePath, WorkspacePathError } from "./workspace-paths.ts";

export function workerBase(cwd = PROJECT_BASE) {
  const ref = directoryRef(cwd);
  if (!ref)
    throw new ProjectError(
      "invalid_request",
      "Use a directory in this project, such as eevee:work/ or eevee:ws-2/src/, without a view.",
    );
  return formatEeveeRef({ kind: "file", ...ref }) + (ref.path ? "/" : "");
}

export function configuredDirectory(config: ProjectConfig, base: string) {
  const ref = directoryRef(base);
  const root = ref && workspaceRoot(projectFileRoots(config), ref.workspace);
  return root ? resolve(root.path, ref.path) : null;
}

export async function workerDirectory(config: ProjectConfig, base: string) {
  if (base === PROJECT_BASE) return config.workDir;
  const ref = directoryRef(base);
  if (!ref) throw new ProjectError("invalid_request", `Invalid working directory: ${base}`);
  try {
    const location = await locateWorkspacePath(projectFileRoots(config), ref, {
      intent: "directory",
    });
    return location.nativePath;
  } catch (error) {
    if (!(error instanceof WorkspacePathError)) throw error;
    throw new ProjectError(
      "invalid_request",
      `Working directory ${base} unavailable. ${error.message}`,
    );
  }
}
