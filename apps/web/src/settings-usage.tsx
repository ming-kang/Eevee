import type { DailyUsageBucket, ProjectId, ProjectSummary } from "@eevee/protocol";
import { useCallback, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Select } from "./select.tsx";
import { lastUsageDays, summarizeUsage } from "./settings-usage-core.ts";
import { formatTokens, formatUsageCost } from "./ticket-usage-core.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const roles = [
  ["router", "Router"],
  ["worker", "Worker"],
  ["compaction", "Compaction"],
  ["dreamer", "Dreamer"],
] as const;

function DailyUsageChart({ daily }: { daily: DailyUsageBucket[] }) {
  const { t, locale } = useI18n();
  const { number, dateFormat } = useMemo(
    () => ({
      number: new Intl.NumberFormat(locale),
      dateFormat: new Intl.DateTimeFormat(locale, {
        month: "short",
        day: "numeric",
        timeZone: "UTC",
      }),
    }),
    [locale],
  );
  const days = lastUsageDays(daily);
  const first = days.at(0);
  const last = days.at(-1);
  if (!first || !last) return null;
  const max = Math.max(1, ...days.map(({ tokens }) => tokens));
  const dateLabel = (date: string) => dateFormat.format(new Date(date));
  return (
    <section className="settings-section">
      <h4 title={t("Last 14 days · UTC")}>{t("Daily usage")}</h4>
      <ol className="usage-days" aria-label={t("Daily usage")}>
        {days.map(({ date, tokens, cost }) => {
          const label = t("{date} · {tokens} tokens · {cost}", {
            date: dateLabel(date),
            tokens: number.format(tokens),
            cost: formatUsageCost(cost),
          });
          return (
            <li className="group usage-day" key={date} aria-label={label}>
              <span
                className="usage-bar"
                data-empty={tokens === 0 || undefined}
                style={{ height: `${(100 * tokens) / max}%` }}
                aria-hidden="true"
              />
              <span
                className={`pointer-events-none absolute bottom-full z-10 mb-1 hidden w-max rounded-md border border-line bg-canvas px-2 py-1 text-xs shadow-sm group-hover:block ${date === first.date ? "left-0" : date === last.date ? "right-0" : "right-1/2 translate-x-1/2"}`}
                aria-hidden="true"
              >
                {label}
              </span>
            </li>
          );
        })}
      </ol>
      <div className="flex justify-between text-xs text-muted" aria-hidden="true">
        <span>{dateLabel(first.date)}</span>
        <span>{dateLabel(last.date)}</span>
      </div>
    </section>
  );
}

function ProjectUsage({ projectId }: { projectId: ProjectId }) {
  const { t, locale } = useI18n();
  const loadSummary = useCallback(
    (signal: AbortSignal) => api.getProjectUsage(projectId, signal),
    [projectId],
  );
  const loadDaily = useCallback(
    (signal: AbortSignal) => api.getProjectDailyUsage(projectId, signal),
    [projectId],
  );
  const summary = useQuery(loadSummary);
  const daily = useQuery(loadDaily);
  const { number } = useMemo(
    () => ({
      number: new Intl.NumberFormat(locale),
    }),
    [locale],
  );
  const totals = summary.data && summarizeUsage(summary.data.usage);
  return (
    <>
      <ErrorLine message={summary.error} />
      {!totals && !summary.error && <Empty>{t("Loading…")}</Empty>}
      {totals && (
        <>
          <dl className="usage-totals">
            <div>
              <dt>{t("Total tokens")}</dt>
              <dd title={number.format(totals.tokens)}>{formatTokens(totals.tokens)}</dd>
            </div>
            <div>
              <dt>{t("Estimated cost")}</dt>
              <dd>{formatUsageCost(totals.cost)}</dd>
            </div>
          </dl>
          {summary.data?.byRole && (
            <section className="settings-section">
              <h4>{t("By role")}</h4>
              <dl className="usage-roles">
                {roles.map(([role, label]) => {
                  const tokens = summary.data?.byRole?.[role]?.totalTokens ?? 0;
                  return (
                    <div key={role}>
                      <dt>{t(label)}</dt>
                      <dd title={number.format(tokens)}>
                        {t("{count} tokens", { count: formatTokens(tokens) })}
                      </dd>
                      <dd>{formatUsageCost(summary.data?.byRole?.[role]?.cost ?? 0)}</dd>
                    </div>
                  );
                })}
              </dl>
            </section>
          )}
        </>
      )}
      <ErrorLine message={daily.error} />
      {daily.data && <DailyUsageChart daily={daily.data.daily} />}
    </>
  );
}

export function UsageTab({
  projects,
  activeProjectId,
}: {
  projects: ProjectSummary[];
  activeProjectId?: ProjectId;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(activeProjectId);
  const projectId = projects.find(({ id }) => id === selected)?.id ?? "";
  if (!projects.length) return <Empty>{t("No projects yet.")}</Empty>;
  return (
    <div className="grid gap-4">
      <div className="flex">
        <Select
          ariaLabel={t("Select project")}
          value={projectId}
          options={projects.map(({ id, title }) => ({ value: id, label: title }))}
          onChange={(value) => setSelected(projects.find(({ id }) => id === value)?.id)}
          placeholder={t("Select project")}
        />
      </div>
      {projectId ? (
        <ProjectUsage key={projectId} projectId={projectId} />
      ) : (
        <Empty>{t("Select project")}</Empty>
      )}
    </div>
  );
}
