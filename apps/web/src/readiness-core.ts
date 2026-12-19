import type { ModelInfo, ReadinessIssue, ReadinessReport } from "@eevee/protocol";
import type { LocaleKey } from "./i18n-core.ts";

export type ReadinessNotice = {
  summary: LocaleKey;
  section?: "providers" | "models";
  provider?: string;
};

export type ReadinessAttention = ReadinessNotice & {
  extra: number;
  router?: ReadinessNotice;
};

function notice(issue: ReadinessIssue, available?: readonly ModelInfo[]): ReadinessNotice {
  switch (issue.area) {
    case "router_model":
    case "worker_model": {
      if (available?.length === 0)
        return { summary: "No models are available.", section: "providers" };
      const router = issue.area === "router_model";
      if (issue.code.endsWith("_model_unconfigured")) {
        return {
          summary: router ? "Choose a default Router model." : "Choose a default Worker model.",
          section: "models",
        };
      }
      return {
        summary: router
          ? "The Router model or provider is unavailable."
          : "The Worker model or provider is unavailable.",
        section: issue.code.endsWith("_provider_missing") ? "providers" : "models",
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
  const issues = report.issues.filter(({ code }) => code !== "recovery_pending");
  const first = issues[0];
  if (!first) return undefined;
  const router = issues.find(
    ({ area, role }) => area === "router_model" || (area === "auth" && role === "router"),
  );
  return {
    ...notice(first, available),
    extra: issues.length - 1,
    router: router && notice(router, available),
  };
}
