import type { ModelInfo, ProjectId, ReadinessIssue, ReadinessReport } from "@eevee/protocol";
import { describeApiProblem, type Problem } from "./error-messages.ts";
import type { LocaleKey } from "./i18n-core.ts";

export type ReadinessNotice = {
  summary: LocaleKey;
  section?: "providers" | "models";
  provider?: string;
};

export type ReadinessProblem = Omit<ReadinessNotice, "summary"> & {
  problem: Problem;
  projectId?: ProjectId;
  unset?: true;
};

export type ReadinessAttention = ReadinessNotice & {
  extra: number;
  problems: ReadinessProblem[];
  router?: ReadinessNotice;
};

function notice(issue: ReadinessIssue, available?: readonly ModelInfo[]): ReadinessNotice {
  switch (issue.area) {
    case "router_model":
    case "worker_model": {
      if (available?.length === 0)
        return { summary: "No models are available.", section: "providers" };
      const router = issue.area === "router_model";
      if (issue.code === "model_unconfigured") {
        return {
          summary: router
            ? "Choose a default Router model."
            : "Choose a model for at least one Worker profile.",
          section: "models",
        };
      }
      return {
        summary: router
          ? "The Router model or provider is unavailable."
          : "The Worker model or provider is unavailable.",
        section: issue.code === "model_provider_missing" ? "providers" : "models",
      };
    }
    case "auth":
      return {
        summary: "The model provider needs authentication.",
        section: "providers",
        provider: issue.provider,
      };
    case "workspace":
      return { summary: "A project workspace is unavailable." };
    case "engine":
      return { summary: "The engine could not recover a project." };
  }
}

export function readinessAttention(
  report?: ReadinessReport,
  available?: readonly ModelInfo[],
): ReadinessAttention | undefined {
  if (!report || report.ready) return undefined;
  const routerUnconfigured = report.issues.some(
    ({ area, code }) => area === "router_model" && code === "model_unconfigured",
  );
  const issues = report.issues.filter(({ area, code }) => {
    const followsRouter = area === "worker_model" && code === "model_unconfigured";
    return code !== "recovery_pending" && !(followsRouter && routerUnconfigured);
  });
  const first = issues[0];
  if (!first) return undefined;
  const router = issues.find(
    ({ area, role }) => area === "router_model" || (area === "auth" && role === "router"),
  );
  return {
    ...notice(first, available),
    extra: issues.length - 1,
    problems: issues.map((issue) => {
      const { summary, ...place } = notice(issue, available);
      if (issue.code === "model_unconfigured")
        return { ...place, problem: { text: summary }, unset: true };
      return {
        ...place,
        problem: describeApiProblem(issue),
        ...(issue.projectId && { projectId: issue.projectId }),
      };
    }),
    router: router && notice(router, available),
  };
}

export function problemsElsewhere(
  problems: readonly ReadinessProblem[],
  page: string,
  settingUp = false,
) {
  return problems.filter(({ unset, section }) => !(unset && (settingUp || section === page)));
}
