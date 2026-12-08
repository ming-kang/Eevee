import type { DailyUsageBucket, ProjectSummary } from "@eevee/protocol";
import { useCallback, useMemo, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Select } from "./select.tsx";
import { lastUsageDays, summarizeUsage } from "./settings-usage-core.ts";
import { Empty, ErrorLine } from "./ui.tsx";

const roles = [
  ["router", "Router"],
  ["worker", "Worker"],
  ["dreamer", "Dreamer"],
  ["compaction", "Compaction"],
] as const;

function DailyUsageChart({ daily }: { daily: DailyUsageBucket[] }) {
  const { t, locale } = useI18n();
  const { number, currency, dateFormat } = useMemo(
    () => ({
      number: new Intl.NumberFormat(locale),
      currency: new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 4,
      }),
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
    <section className="settings-card grid gap-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h4>{t("Daily usage")}</h4>
        <span className="text-xs text-muted">{t("Last 14 days · UTC")}</span>
      </div>
      <ol
        className="grid grid-cols-14 gap-1.5 border-b border-line pb-1"
        aria-label={t("Daily usage")}
      >
        {days.map(({ date, tokens, cost }) => {
          const label = t("{date} · {tokens} tokens · {cost}", {
            date: dateLabel(date),
            tokens: number.format(tokens),
            cost: currency.format(cost),
          });
          return (
            <li
              className="group relative flex h-28 items-end justify-center rounded-sm bg-fill/50"
              key={date}
              aria-label={label}
            >
              <span
                className="w-full rounded-t bg-accent/70"
                style={{ height: `${(100 * tokens) / max}%`, minHeight: tokens > 0 ? 2 : 0 }}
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

function ProjectUsage({ projectId }: { projectId: string }) {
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
  const { number, currency } = useMemo(
    () => ({
      number: new Intl.NumberFormat(locale),
      currency: new Intl.NumberFormat(locale, {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 4,
      }),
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
          <dl className="grid grid-cols-2 gap-2 tabular-nums">
            <div className="settings-card">
              <dt className="text-sm text-muted">{t("Total tokens")}</dt>
              <dd className="mt-1 text-xl font-semibold">{number.format(totals.tokens)}</dd>
            </div>
            <div className="settings-card">
              <dt className="text-sm text-muted">{t("Estimated cost")}</dt>
              <dd className="mt-1 text-xl font-semibold">{currency.format(totals.cost)}</dd>
            </div>
          </dl>
          {summary.data?.byRole && (
            <section className="settings-card">
              <h4 className="mb-2">{t("By role")}</h4>
              <dl className="grid gap-1.5 text-sm tabular-nums">
                {roles.map(([role, label]) => {
                  const stats = summary.data?.byRole?.[role];
                  return (
                    <div
                      key={role}
                      className="grid grid-cols-[1fr_auto_minmax(4.5rem,auto)] gap-x-3"
                    >
                      <dt className="text-muted">{t(label)}</dt>
                      <dd>
                        {t("{count} tokens", { count: number.format(stats?.totalTokens ?? 0) })}
                      </dd>
                      <dd className="text-right">{currency.format(stats?.cost ?? 0)}</dd>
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
  activeProjectId?: string;
}) {
  const { t } = useI18n();
  const [selected, setSelected] = useState(activeProjectId ?? "");
  const projectId = projects.some(({ id }) => id === selected) ? selected : "";
  if (!projects.length) return <Empty>{t("No projects yet.")}</Empty>;
  return (
    <div className="grid gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-sm text-muted">{t("Project")}</span>
        <Select
          ariaLabel={t("Select project")}
          value={projectId}
          options={projects.map(({ id, title }) => ({ value: id, label: title }))}
          onChange={setSelected}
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
