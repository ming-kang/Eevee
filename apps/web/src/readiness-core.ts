import type { ProjectSummary, ReadinessIssue, ReadinessReport } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type ReadinessTarget =
  | { kind: "settings"; section: "providers" | "models" }
  | { kind: "project"; projectId?: string };

export type ReadinessAttention = {
  summary: LocaleKey;
  detail: string;
  extra: number;
  blocksRouter: boolean;
  target: ReadinessTarget;
};

export function summarizeIssue(issue: ReadinessIssue): LocaleKey {
  if (issue.code === "dreamer_model_unconfigured") return "Choose a default Dreamer model.";
  switch (issue.area) {
    case "router_model":
      return issue.code === "router_model_unconfigured"
        ? "Choose a default Router model."
        : "The Router model or provider is unavailable.";
    case "worker_model":
      return issue.code === "worker_model_unconfigured"
        ? "Choose a default Worker model."
        : "The Worker model or provider is unavailable.";
    case "auth":
      return "The model provider needs authentication.";
    case "workspace":
      return "A project workspace is unavailable.";
    case "engine":
      return "The engine could not recover a project.";
  }
}

export function readinessAttention(
  report: ReadinessReport | undefined,
  projects: readonly ProjectSummary[],
): ReadinessAttention | undefined {
  if (!report || report.ready) return undefined;
  const issues = report.issues.filter(({ code }) => code !== "recovery_pending");
  const issue = issues[0];
  if (!issue) return undefined;
  const target: ReadinessTarget =
    issue.area === "workspace"
      ? {
          kind: "project",
          projectId: projects.find(({ id }) => issue.message.startsWith(`Project "${id}": `))?.id,
        }
      : {
          kind: "settings",
          section: issue.code.endsWith("_model_unconfigured") ? "models" : "providers",
        };
  return {
    summary: summarizeIssue(issue),
    detail: issues.map(({ message }) => message).join("\n"),
    extra: issues.length - 1,
    blocksRouter: issues.some(({ area }) => area === "router_model" || area === "auth"),
    target,
  };
}
