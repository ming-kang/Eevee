import type { ProjectId, ProjectSummary, ProjectUsageResponse } from "@eevee/protocol";
import { type KeyboardEvent, useCallback, useMemo, useRef, useState } from "react";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Select } from "./select.tsx";
import { lastUsageDays, type UsageReport, usageReport } from "./settings-usage-core.ts";
import { formatTokens, formatUsageCost } from "./ticket-usage-core.ts";
import { Empty, ErrorLine, Loading } from "./ui.tsx";

const roles = [
  ["router", "Router"],
  ["worker", "Worker"],
  ["compaction", "Compaction"],
] as const;

const RANGES = [14, 30, 90] as const;

const DAY_KEYS: Record<string, (at: number, last: number) => number> = {
  ArrowLeft: (at) => at - 1,
  ArrowRight: (at) => at + 1,
  Home: () => 0,
  End: (_, last) => last,
};

function DailyUsage({ daily }: { daily: UsageReport["daily"] }) {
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
  const [range, setRange] = useState<(typeof RANGES)[number]>(RANGES[0]);
  const [picked, setPicked] = useState<string>();
  const chart = useRef<HTMLDivElement>(null);
  const days = lastUsageDays(daily, range);
  const last = days.length - 1;
  const at = Math.max(
    days.findIndex(({ date }) => date === picked),
    picked === undefined ? last : 0,
  );
  const max = Math.max(1, ...days.map(({ tokens }) => tokens));
  const describe = (label: string, { tokens, cost }: { tokens: number; cost: number }) =>
    t("{date} · {tokens} tokens · {cost}", {
      date: label,
      tokens: number.format(tokens),
      cost: formatUsageCost(cost),
    });
  const dateLabel = (date: string) => dateFormat.format(new Date(date));
  const total = days.reduce(
    (held, day) => ({ tokens: held.tokens + day.tokens, cost: held.cost + day.cost }),
    { tokens: 0, cost: 0 },
  );
  const shown = days[at];
  function move(event: KeyboardEvent) {
    const next = DAY_KEYS[event.key]?.(at, last);
    if (next === undefined) return;
    event.preventDefault();
    const to = Math.min(last, Math.max(0, next));
    setPicked(days[to]?.date);
    chart.current?.querySelectorAll("button")[to]?.focus();
  }
  return (
    <section className="settings-section">
      <div className="settings-section-head">
        <h4>{t("Daily usage")}</h4>
        <fieldset className="segments w-fit" aria-label={t("Time range")}>
          {RANGES.map((value) => (
            <button
              key={value}
              type="button"
              className="tab"
              aria-pressed={range === value}
              onClick={() => {
                setRange(value);
                setPicked(undefined);
              }}
            >
              {t("{count} days", { count: value })}
            </button>
          ))}
        </fieldset>
      </div>
      <p className="usage-note">
        {describe(t("Last {count} days, in UTC", { count: range }), total)}
      </p>
      <div
        ref={chart}
        className="usage-days"
        role="toolbar"
        aria-label={t("Daily usage")}
        onPointerLeave={() => setPicked(undefined)}
        onKeyDown={move}
      >
        {days.map((day, index) => (
          <button
            type="button"
            className="usage-day"
            key={day.date}
            tabIndex={index === at ? 0 : -1}
            aria-label={describe(dateLabel(day.date), day)}
            data-picked={(picked !== undefined && index === at) || undefined}
            onPointerEnter={() => setPicked(day.date)}
            onFocus={() => setPicked(day.date)}
            onClick={() => setPicked(day.date)}
          >
            <span
              className="usage-bar"
              data-empty={day.tokens === 0 || undefined}
              style={{ height: `${(100 * day.tokens) / max}%` }}
            />
          </button>
        ))}
      </div>
      <p className="usage-note" aria-hidden="true">
        {shown && describe(dateLabel(shown.date), shown)}
      </p>
    </section>
  );
}

function UsageTable({
  title,
  rows,
}: {
  title: string;
  rows: readonly { name: string; tokens: number; cost: number; unpriced?: boolean }[];
}) {
  const { t, locale } = useI18n();
  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  return (
    <section className="settings-section">
      <h4>{title}</h4>
      <dl className="usage-roles">
        {rows.map(({ name, tokens, cost, unpriced }) => (
          <div key={name}>
            <dt className="truncate" title={name}>
              {name}
            </dt>
            <dd title={number.format(tokens)}>
              {t("{count} tokens", { count: formatTokens(tokens) })}
            </dd>
            <dd>{unpriced ? t("No price") : formatUsageCost(cost)}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

function UsageDetails({ responses }: { responses: readonly ProjectUsageResponse[] }) {
  const { t, locale } = useI18n();
  const report = useMemo(() => usageReport(responses), [responses]);
  const cost = formatUsageCost(report.cost);
  if (!report.tokens) return <Empty>{t("Nothing used yet.")}</Empty>;
  return (
    <>
      <dl className="usage-totals">
        <div>
          <dt>{t("Total tokens, all time")}</dt>
          <dd title={new Intl.NumberFormat(locale).format(report.tokens)}>
            {formatTokens(report.tokens)}
          </dd>
        </div>
        <div>
          <dt>{t("Estimated cost, all time")}</dt>
          <dd>
            {!report.unpriced ? cost : report.cost ? t("At least {cost}", { cost }) : t("No price")}
          </dd>
        </div>
      </dl>
      {report.unpriced && (
        <p className="usage-note">
          {t(
            "Some models have no price, so their use isn’t in the cost. Add one in the model’s settings.",
          )}
        </p>
      )}
      <DailyUsage daily={report.daily} />
      <UsageTable title={t("By model, all time")} rows={report.models} />
      <UsageTable
        title={t("By role, all time")}
        rows={roles.map(([role, label]) => ({
          name: t(label),
          tokens: report.byRole[role].totalTokens,
          cost: report.byRole[role].cost,
        }))}
      />
    </>
  );
}

function ProjectUsage({ projectId }: { projectId: ProjectId }) {
  const load = useCallback(
    async (signal: AbortSignal) => [await api.getProjectUsage(projectId, signal)],
    [projectId],
  );
  const { data, error } = useQuery(load);
  if (error) return <ErrorLine message={error} />;
  return data ? <UsageDetails responses={data} /> : <Loading />;
}

function AllUsage({ projects }: { projects: readonly ProjectSummary[] }) {
  const { t } = useI18n();
  const [read, setRead] = useState(0);
  const ids = projects.map(({ id }) => id).join(" ");
  const load = useCallback(
    async (signal: AbortSignal) => {
      const responses: ProjectUsageResponse[] = [];
      const wanted = ids.split(" ") as ProjectId[];
      let unread = 0;
      for (const [index, id] of wanted.entries()) {
        try {
          responses.push(await api.getProjectUsage(id, signal));
        } catch (error) {
          signal.throwIfAborted();
          unread += 1;
          if (unread === wanted.length) throw error;
        }
        setRead(index + 1);
      }
      return { responses, unread };
    },
    [ids],
  );
  const { data, error } = useQuery(load);
  if (error) return <ErrorLine message={error} />;
  if (!data)
    return (
      <Loading>
        {t("Reading projects: {count} of {total}", { count: read, total: projects.length })}
      </Loading>
    );
  return (
    <>
      {data.unread > 0 && (
        <ErrorLine
          message={t("{count} projects couldn’t be read, so the totals leave them out.", {
            count: data.unread,
          })}
        />
      )}
      <UsageDetails responses={data.responses} />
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
  const [selected, setSelected] = useState<string>(activeProjectId ?? "");
  const project = projects.find(({ id }) => id === selected);
  if (!projects.length) return <Empty>{t("No projects yet.")}</Empty>;
  return (
    <div className="grid gap-4">
      <div className="flex">
        <Select
          ariaLabel={t("Select project")}
          value={project?.id ?? ""}
          options={[
            { value: "", label: t("All projects") },
            ...projects.map(({ id, title }) => ({ value: id, label: title })),
          ]}
          onChange={setSelected}
        />
      </div>
      {project ? (
        <ProjectUsage key={project.id} projectId={project.id} />
      ) : (
        <AllUsage projects={projects} />
      )}
    </div>
  );
}
