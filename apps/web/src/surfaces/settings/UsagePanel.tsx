import type { ProjectId, ProjectUsageResponse } from "@eevee/protocol";
import { RefreshCw } from "lucide-react";
import { type KeyboardEvent, useMemo, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { toolName } from "../../lib/tool-name.ts";
import { useQuery } from "../../lib/use-query.ts";
import { navigate, useRoute } from "../../router-store.ts";
import { useProjects } from "../../store/projects-store.ts";
import { EmptyState, ErrorBanner, IconButton, SegmentedControl, Spinner } from "../../ui/index.ts";
import { useLabels } from "./labels.ts";
import { type Usage, usageReport } from "./usage.ts";
import "./usage.css";

const labels = {
  "zh-CN": {
    scope: "统计范围",
    none: "还没有项目",
    empty: "暂无用量记录",
    unavailable: "以下项目读取失败，未计入用量：",
    total: "累计用量",
    estimate: "预估费用",
    noPrice: "无定价",
    minimum: "至少 ",
    daily: "每日用量",
    days: " 天",
    model: "按模型",
    tool: "按工具",
    role: "按角色",
    router: "Router",
    worker: "Worker",
    compaction: "上下文压缩",
  },
  en: {
    scope: "Scope",
    none: "No projects yet",
    empty: "No usage yet",
    unavailable: "Could not read these projects. Totals exclude: ",
    total: "Total usage",
    estimate: "Estimated cost",
    noPrice: "No price",
    minimum: "At least ",
    daily: "Daily usage",
    days: " days",
    model: "By model",
    tool: "By tool",
    role: "By role",
    router: "Router",
    worker: "Worker",
    compaction: "Compaction",
  },
};

function Report({
  responses,
  range,
  changeRange,
}: {
  responses: ProjectUsageResponse[];
  range: number;
  changeRange: (range: string) => void;
}) {
  const locale = useLocale();
  const t = labels[locale];
  const { total, period, models, tools, daily, roles } = useMemo(
    () => usageReport(responses, range),
    [responses, range],
  );
  const [picked, setPicked] = useState<string>();
  const numbers = new Intl.NumberFormat(locale);
  const usd = new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    currencyDisplay: "narrowSymbol",
    maximumFractionDigits: 4,
  });
  function price(row: Usage) {
    if (!row.cost && row.unpriced) return t.noPrice;
    return `${row.unpriced ? t.minimum : ""}${row.cost > 0 && row.cost < 0.0001 ? `< ${usd.format(0.0001)}` : usd.format(row.cost)}`;
  }
  function table(
    title: string,
    rows: (Usage & { name: string })[],
    displayName: (name: string) => string = (name) => name,
  ) {
    if (!rows.length) return null;
    return (
      <>
        <h2 className="st-heading">{title}</h2>
        <dl className="st-usage-list">
          {rows.map((row) => (
            <div key={row.name}>
              <dt title={row.name}>{displayName(row.name)}</dt>
              <dd>{numbers.format(row.tokens)} tokens</dd>
              <dd>{price(row)}</dd>
            </div>
          ))}
        </dl>
      </>
    );
  }
  const last = daily.length - 1;
  const at = daily.findIndex((day) => day.date === picked);
  const current = daily[at];
  const peak = Math.max(1, ...daily.map((row) => row.tokens));
  function describe(label: string, row: Usage) {
    return `${label} · ${numbers.format(row.tokens)} tokens · ${price(row)}`;
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
    const selected = at === -1 ? last : at;
    const next = (
      { ArrowLeft: selected - 1, ArrowRight: selected + 1, Home: 0, End: last } as Record<
        string,
        number
      >
    )[event.key];
    if (next === undefined || event.altKey || event.metaKey || event.ctrlKey) return;
    event.preventDefault();
    event.currentTarget.querySelectorAll("button")[Math.max(0, Math.min(last, next))]?.focus();
  }
  if (!total.tokens && !total.cost) return <EmptyState title={t.empty} />;
  return (
    <>
      <div className="st-usage-total">
        <div>
          {t.total}
          <strong>
            {numbers.format(total.tokens)} <small>tokens</small>
          </strong>
        </div>
        <div>
          {t.estimate}
          <strong>{price(total)}</strong>
        </div>
      </div>
      <div className="st-row">
        <div className="st-label">{t.daily}</div>
        <SegmentedControl
          label={t.daily}
          value={String(range)}
          onChange={changeRange}
          options={[14, 30, 90].map((n) => ({ value: String(n), label: n + t.days }))}
        />
      </div>
      <div className="st-note">
        {current
          ? describe(`${current.date} UTC`, current)
          : describe(`${range}${t.days} UTC`, period)}
      </div>
      <div
        className="st-chart"
        role="toolbar"
        aria-label={t.daily}
        onKeyDown={move}
        onPointerLeave={() => setPicked(undefined)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) setPicked(undefined);
        }}
      >
        {daily.map((day, index) => (
          <button
            key={day.date}
            type="button"
            tabIndex={index === (at === -1 ? last : at) ? 0 : -1}
            aria-label={describe(day.date, day)}
            data-picked={at === index || undefined}
            onClick={() => setPicked(day.date)}
            onPointerEnter={() => setPicked(day.date)}
            onFocus={() => setPicked(day.date)}
          >
            <span style={{ height: `${(100 * day.tokens) / peak}%` }} />
          </button>
        ))}
      </div>
      <div className="st-chart-dates st-note">
        <span>{daily[0]?.date}</span>
        <span>{daily.at(-1)?.date}</span>
      </div>
      {table(t.model, models)}
      {table(t.tool, tools, toolName)}
      {table(
        t.role,
        (["router", "worker", "compaction"] as const)
          .map((role) => ({ name: t[role], ...roles[role] }))
          .filter((row) => row.tokens || row.cost),
      )}
    </>
  );
}

async function readUsage(ids: ProjectId[], signal: AbortSignal) {
  const responses: ProjectUsageResponse[] = [];
  const failed: ProjectId[] = [];
  for (const id of ids) {
    signal.throwIfAborted();
    try {
      responses.push(await client.getProjectUsage(id, signal));
    } catch (error) {
      signal.throwIfAborted();
      failed.push(id);
      if (failed.length === ids.length) throw error;
    }
  }
  return { responses, failed };
}

export function UsagePanel({ active }: { active: boolean }) {
  const t = labels[useLocale()];
  const common = useLabels();
  const route = useRoute();
  const projects = useProjects();
  const { unreadable } = projects;
  const wanted = route.q ?? route.projectId;
  const selected = projects.projects.find((project) => project.id === wanted);
  const ids = selected ? [selected.id] : projects.projects.map((project) => project.id);
  const result = useQuery(`usage:${ids.join(":")}`, active && !!ids.length, (signal) =>
    readUsage(ids, signal),
  );
  const missing = [...(selected ? [] : unreadable), ...(result.data?.failed ?? [])];
  const range = route.mode === "90" ? 90 : route.mode === "30" ? 30 : 14;
  return (
    <>
      <div className="st-row">
        <label className="st-label" htmlFor="st-scope">
          {t.scope}
        </label>
        <div className="st-inline st-scope">
          <select
            className="st-field"
            id="st-scope"
            value={selected?.id ?? "all"}
            onChange={(event) => navigate({ ...route, q: event.target.value })}
          >
            <option value="all">{common.global}</option>
            {projects.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.title}
              </option>
            ))}
          </select>
          <IconButton
            aria-label={common.refresh}
            loading={result.loading}
            onClick={() => {
              void projects.refresh();
              result.refresh();
            }}
          >
            <RefreshCw size={15} />
          </IconButton>
        </div>
      </div>
      {projects.error != null && <ErrorBanner error={projects.error} onRetry={projects.refresh} />}
      {result.error != null && <ErrorBanner error={result.error} onRetry={result.refresh} />}
      {!!missing.length && (
        <p className="st-warning" role="status">
          {t.unavailable}
          {missing.join(" · ")}
        </p>
      )}
      {!ids.length && (projects.loading ? <Spinner /> : <EmptyState title={t.none} />)}
      {result.data && (
        <Report
          responses={result.data.responses}
          range={range}
          changeRange={(mode) => navigate({ ...route, mode }, { replace: true })}
        />
      )}
    </>
  );
}
