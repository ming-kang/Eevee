import type { ProjectSummary, ReadinessIssue, ReadinessReport } from "@eevee/protocol";
import { CircleAlert, X } from "lucide-react";
import { useEffect, useState, useSyncExternalStore } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { showToast } from "./toast.tsx";

let revision = 0;
const listeners = new Set<() => void>();
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function refreshReadiness() {
  revision++;
  for (const listener of listeners) listener();
}

export function useReadiness() {
  const current = useSyncExternalStore(subscribe, () => revision);
  const { data, error } = useQuery(api.ready, current);
  useEffect(() => {
    if (error) showToast("Action failed: {message}", error);
  }, [error]);
  useEffect(() => {
    if (!data?.issues.some(({ code }) => code === "recovery_pending")) return;
    const timer = setTimeout(refreshReadiness, 1500);
    return () => clearTimeout(timer);
  }, [data]);
  return data;
}

function summarize(issue: ReadinessIssue | undefined): LocaleKey {
  if (!issue) return "Eevee isn’t ready yet.";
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
      return issue.code === "recovery_pending"
        ? "The engine is still starting."
        : "The engine could not recover a project.";
  }
}

export function ReadinessBanner({
  report,
  projects,
  editProject,
  openSettings,
}: {
  report?: ReadinessReport;
  projects: ProjectSummary[];
  editProject: (id?: string) => void;
  openSettings: (section: "providers" | "roles") => void;
}) {
  const { t } = useI18n();
  const [dismissed, setDismissed] = useState<string>();
  const fingerprint = report?.issues.map(({ code, message }) => [code, message]).join("\n");
  useEffect(() => {
    if (report?.ready) setDismissed(undefined);
  }, [report?.ready]);
  if (!report || report.ready || dismissed === fingerprint) return null;
  const issue = report.issues[0];
  const extra = report.issues.length - 1;
  const summary = t(summarize(issue));
  const workspace = issue?.area === "workspace";
  const affectedProject = workspace
    ? projects.find(({ id }) => issue.message.startsWith(`Project "${id}": `))
    : undefined;
  const section = issue?.code.endsWith("_model_unconfigured") ? "roles" : "providers";
  return (
    <section className="readiness-banner">
      <CircleAlert aria-hidden="true" />
      <span role="status" className="truncate" title={issue?.message}>
        {extra > 0 ? t("{summary} (+{count} more)", { summary, count: extra }) : summary}
      </span>
      <button
        type="button"
        className="button"
        onClick={() => (workspace ? editProject(affectedProject?.id) : openSettings(section))}
      >
        {t(workspace ? "Project settings" : section === "roles" ? "Roles" : "Models & Providers")}
      </button>
      <button
        type="button"
        className="icon"
        aria-label={t("Dismiss")}
        onClick={() => setDismissed(fingerprint)}
      >
        <X />
      </button>
    </section>
  );
}
