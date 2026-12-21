import { constants } from "node:fs";
import { access, opendir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { errorCode, errorMessage, expandHome } from "@eevee/agent";
import { type AssertReadyFn, ProjectError } from "@eevee/core";
import type {
  AgentRole,
  ModelChoice,
  ReadinessArea,
  ReadinessIssue,
  ReadinessReport,
} from "@eevee/protocol";
import type { EngineKnobs } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import type { EngineStore } from "./store.ts";

export type EngineRecoveryState =
  | { readonly status: "ready" }
  | { readonly status: "pending" }
  | { readonly status: "failed"; readonly message: string };

async function checkWorkspaceDir(dirPath: string): Promise<ReadinessIssue | undefined> {
  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(dirPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return {
        code: "workspace_missing",
        message: `Workspace directory does not exist: ${dirPath}`,
        area: "workspace",
      };
    }
    if (code === "EACCES" || code === "EPERM") {
      return {
        code: "workspace_unreadable",
        message: `Workspace directory is not readable: ${dirPath}`,
        area: "workspace",
      };
    }
    const detail = errorMessage(error);
    return {
      code: "workspace_unreadable",
      message: `Workspace directory is inaccessible (${dirPath}): ${detail}`,
      area: "workspace",
    };
  }

  if (!info.isDirectory()) {
    return {
      code: "workspace_not_directory",
      message: `Workspace path is not a directory: ${dirPath}`,
      area: "workspace",
    };
  }

  try {
    await access(dirPath, constants.R_OK);
    const dir = await opendir(dirPath);
    await dir.close();
  } catch {
    return {
      code: "workspace_unreadable",
      message: `Workspace directory is not readable: ${dirPath}`,
      area: "workspace",
    };
  }

  return undefined;
}

export async function assertWorkspacesReady(workspaces: readonly string[]): Promise<string[]> {
  const normalized = workspaces.map((path) => {
    const trimmed = path.trim();
    if (!trimmed) throw new EngineError(400, "invalid_request", "Workspace path cannot be empty");
    return resolve(expandHome(trimmed));
  });
  const checked = await Promise.all(normalized.map(checkWorkspaceDir));
  const issues = checked.filter((issue): issue is ReadinessIssue => issue !== undefined);
  if (issues.length > 0) {
    throw new EngineError(412, "not_ready", issues.map((issue) => issue.message).join("; "));
  }
  return normalized;
}

async function checkModelSlotReady(
  models: Models,
  choice: ModelChoice | undefined,
  role: AgentRole,
): Promise<ReadinessIssue | undefined> {
  const area: ReadinessArea = role === "router" ? "router_model" : "worker_model";
  const label = role === "router" ? "Router" : "Worker";
  if (choice === undefined) {
    return {
      code: `${role}_model_unconfigured`,
      message: `${label} model is not configured.`,
      area,
    };
  }
  if (models.getProvider(choice.provider) === undefined) {
    return {
      code: `${role}_provider_missing`,
      message: `${label} model provider "${choice.provider}" is not registered.`,
      area,
    };
  }
  if (models.getModel(choice.provider, choice.modelId) === undefined) {
    return {
      code: `${role}_model_missing`,
      message: `${label} model "${choice.provider}/${choice.modelId}" is not available.`,
      area,
    };
  }
  if ((await models.checkAuth(choice.provider)) === undefined) {
    return {
      code: "provider_unauthenticated",
      message: `Provider "${choice.provider}" (required by ${label} model "${choice.modelId}") is not authenticated.`,
      area: "auth",
      role,
      provider: choice.provider,
    };
  }
  return undefined;
}

type ProjectAssertReadyDeps = {
  readonly models: () => Models;
  readonly knobs: EngineKnobs;
};

export function createProjectAssertReady(deps: ProjectAssertReadyDeps): AssertReadyFn {
  return async (target, options) => {
    const models = deps.models();
    const slots = deps.knobs.current().modelSlots;
    if (target === "router") {
      const issue = await checkModelSlotReady(models, slots.router, "router");
      if (issue !== undefined) {
        throw new ProjectError("not_ready", issue.message, { detail: issue.code });
      }
      return;
    }
    if (options?.cwd !== undefined) {
      const workspaceIssue = await checkWorkspaceDir(options.cwd);
      if (workspaceIssue !== undefined) {
        throw new ProjectError("not_ready", workspaceIssue.message, {
          detail: workspaceIssue.code,
        });
      }
    }
    const choice = options?.model ?? slots.worker;
    const modelIssue = await checkModelSlotReady(models, choice, "worker");
    if (modelIssue !== undefined) {
      throw new ProjectError("not_ready", modelIssue.message, { detail: modelIssue.code });
    }
  };
}

type ReadinessReportDeps = {
  readonly recovery: EngineRecoveryState;
  readonly models: () => Models;
  readonly knobs: EngineKnobs;
  readonly store: EngineStore;
};

export async function computeReadinessReport(deps: ReadinessReportDeps): Promise<ReadinessReport> {
  const issues: ReadinessIssue[] = [];

  if (deps.recovery.status === "pending") {
    issues.push({
      code: "recovery_pending",
      message: "Engine project recovery is still in progress.",
      area: "engine",
    });
  } else if (deps.recovery.status === "failed") {
    issues.push({
      code: "recovery_failed",
      message: `Engine project recovery failed: ${deps.recovery.message}`,
      area: "engine",
    });
  }

  const models = deps.models();
  const slots = deps.knobs.current().modelSlots;
  const projects = deps.store.listProjects();

  const workspaceChecks = new Map<string, Promise<ReadinessIssue | undefined>>();
  const checkWorkspaceOnce = (dir: string) => {
    let pending = workspaceChecks.get(dir);
    if (pending === undefined) {
      pending = checkWorkspaceDir(dir);
      workspaceChecks.set(dir, pending);
    }
    return pending;
  };
  for (const project of projects) {
    for (const dir of project.workspaces) {
      checkWorkspaceOnce(dir);
    }
  }

  const workerInheritsRouter = slots.worker === undefined && slots.router !== undefined;
  const [routerIssue, workerIssue] = await Promise.all([
    checkModelSlotReady(models, slots.router, "router"),
    workerInheritsRouter ? undefined : checkModelSlotReady(models, slots.worker, "worker"),
  ]);
  if (routerIssue) issues.push(routerIssue);
  if (workerIssue) issues.push(workerIssue);

  for (const project of projects) {
    for (const dir of project.workspaces) {
      const issue = await checkWorkspaceOnce(dir);
      if (issue !== undefined) {
        issues.push({
          ...issue,
          message: `Project "${project.id}": ${issue.message}`,
        });
      }
    }
  }

  return {
    ready: issues.length === 0,
    issues,
  };
}
