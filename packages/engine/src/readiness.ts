import { constants } from "node:fs";
import { access, opendir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import { errorCode, errorMessage, expandHome } from "@eevee/agent";
import { type AssertReadyFn, ProjectError } from "@eevee/core";
import type { AgentRole, ModelChoice, ReadinessIssue, ReadinessReport } from "@eevee/protocol";
import type { EngineKnobs } from "./engine-config.ts";
import { EngineError } from "./engine-error.ts";
import type { EngineStore } from "./store.ts";

export type EngineRecoveryState =
  | { readonly status: "ready" }
  | { readonly status: "pending" }
  | { readonly status: "failed"; readonly message: string };

type WorkspaceProblem = "workspace_missing" | "workspace_not_directory" | "workspace_unreadable";

async function checkWorkspaceDir(
  dirPath: string,
  path: string = dirPath,
): Promise<ProjectError<WorkspaceProblem> | undefined> {
  const problem = (code: WorkspaceProblem, message: string, detail?: string) =>
    new ProjectError(code, message, { params: { path }, ...(detail && { detail }) });

  let info: Awaited<ReturnType<typeof stat>>;
  try {
    info = await stat(dirPath);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT" || code === "ENOTDIR") {
      return problem("workspace_missing", `Workspace directory does not exist: ${dirPath}`);
    }
    if (code === "EACCES" || code === "EPERM") {
      return problem("workspace_unreadable", `Workspace directory is not readable: ${dirPath}`);
    }
    const detail = errorMessage(error);
    return problem(
      "workspace_unreadable",
      `Workspace directory is inaccessible (${dirPath}): ${detail}`,
      detail,
    );
  }

  if (!info.isDirectory()) {
    return problem("workspace_not_directory", `Workspace path is not a directory: ${dirPath}`);
  }

  try {
    await access(dirPath, constants.R_OK);
    const dir = await opendir(dirPath);
    await dir.close();
  } catch (error) {
    return problem(
      "workspace_unreadable",
      `Workspace directory is not readable: ${dirPath}`,
      errorMessage(error),
    );
  }

  return undefined;
}

export async function assertWorkspacesReady(workspaces: readonly string[]): Promise<string[]> {
  const inputs = workspaces.map((path) => {
    const trimmed = path.trim();
    if (!trimmed) throw new EngineError("invalid_request", "Workspace path cannot be empty");
    return { path, dir: resolve(expandHome(trimmed)) };
  });
  const checked = await Promise.all(
    inputs.map(async ({ path, dir }) => ({ path, issue: await checkWorkspaceDir(dir, path) })),
  );
  const [first, ...rest] = checked.flatMap(({ path, issue }) => (issue ? [{ path, issue }] : []));
  if (first !== undefined) {
    const { path, issue } = first;
    throw new EngineError(
      issue.code,
      [first, ...rest].map(({ issue }) => issue.message).join("; "),
      {
        params: { path },
        ...(issue.detail && { detail: issue.detail }),
        others: rest.map(({ issue }) => issue),
      },
    );
  }
  return inputs.map(({ dir }) => dir);
}

async function checkModelSlotReady(
  models: Models,
  choice: ModelChoice | undefined,
  role: AgentRole,
): Promise<ProjectError | undefined> {
  const label = role === "router" ? "Router" : "Worker";
  if (choice === undefined) {
    return new ProjectError("model_unconfigured", `${label} model is not configured.`, {
      params: { role: label },
    });
  }
  const { provider, modelId: model } = choice;
  if (models.getProvider(provider) === undefined) {
    return new ProjectError(
      "model_provider_missing",
      `${label} model provider "${provider}" is not registered.`,
      { params: { role: label, provider } },
    );
  }
  if (models.getModel(provider, model) === undefined) {
    return new ProjectError(
      "model_unavailable",
      `${label} model "${provider}/${model}" is not available.`,
      { params: { role: label, provider, model } },
    );
  }
  if ((await models.checkAuth(provider)) === undefined) {
    return new ProjectError(
      "provider_unauthenticated",
      `Provider "${provider}" (required by ${label} model "${model}") is not authenticated.`,
      { params: { role: label, provider, model } },
    );
  }
  return undefined;
}

function modelIssue(
  error: ProjectError,
  role: AgentRole,
  provider: string | undefined,
): ReadinessIssue {
  if (error.code === "provider_unauthenticated") {
    return { ...error.toProblem(), area: "auth", role, ...(provider && { provider }) };
  }
  return { ...error.toProblem(), area: role === "router" ? "router_model" : "worker_model" };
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
      if (issue !== undefined) throw issue;
      return;
    }
    if (options?.cwd !== undefined) {
      const workspaceIssue = await checkWorkspaceDir(options.cwd);
      if (workspaceIssue !== undefined) throw workspaceIssue;
    }
    const choice = options?.model ?? slots.worker;
    const issue = await checkModelSlotReady(models, choice, "worker");
    if (issue !== undefined) throw issue;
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

  const workspaceChecks = new Map<string, Promise<ProjectError | undefined>>();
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
  if (routerIssue) issues.push(modelIssue(routerIssue, "router", slots.router?.provider));
  if (workerIssue) issues.push(modelIssue(workerIssue, "worker", slots.worker?.provider));

  for (const project of projects) {
    for (const dir of project.workspaces) {
      const issue = await checkWorkspaceOnce(dir);
      if (issue !== undefined) {
        issues.push({
          ...issue.toProblem(),
          area: "workspace",
          projectId: project.id,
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
