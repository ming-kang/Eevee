import type { ProjectId, ProjectUsageResponse } from "@eevee/protocol";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { useLocale } from "../../i18n.ts";
import { client } from "../../lib/client.ts";
import { toolName } from "../../lib/tool-name.ts";
import { useQuery } from "../../lib/use-query.ts";
import { navigate, useRoute } from "../../router-store.ts";
import { useProjects } from "../../store/projects-store.ts";
import { EmptyState, ErrorBanner, IconButton, SegmentedControl, Spinner } from "../../ui/index.ts";
import { useLabels } from "./labels.ts";
import { type Usage, usageIds, usageReport } from "./usage.ts";
import "./usage.css";

const labels = {
  "zh-CN": {
    title: "用量",
    current: "当前项目",
    all: "全部项目",
    missing: "项目不可用",
    range: "统计周期",
    recent: "近 ",
    name: "名称",
    detail: "累计明细",
    included: "上下文压缩已计入角色用量。",
    scope: "统计范围",
    none: "还没有项目",
    empty: "暂无用量记录",
    unavailable: "以下项目读取失败，未计入用量：",
    total: "累计用量",
    estimate: "预估费用",
    noPrice: "无定价",
    minimum: "至少 ",
    daily: "每日用量",
    previous: "前一天",
    next: "后一天",
    days: " 天",
    model: "按模型",
    tool: "按工具",
    role: "按角色",
    router: "Router",
    worker: "Worker",
    compaction: "上下文压缩",
  },
  en: {
    title: "Usage",
    current: "Current project",
    all: "All projects",
    missing: "Project unavailable",
    range: "Period",
    recent: "Last ",
    name: "Name",
    detail: "All-time breakdown",
    included: "Role totals include compaction.",
    scope: "Scope",
    none: "No projects yet",
    empty: "No usage yet",
    unavailable: "Could not read these projects. Totals exclude: ",
    total: "Total usage",
    estimate: "Estimated cost",
    noPrice: "No price",
    minimum: "At least ",
    daily: "Daily usage",
    previous: "Previous day",
    next: "Next day",
    days: " days",
    model: "By model",
    tool: "By tool",
    role: "By role",
    router: "Router",
    worker: "Worker",
    compaction: "Compaction",
  },
};

function Report({ responses, range }: { responses: ProjectUsageResponse[]; range: number }) {
  const locale = useLocale();
  const t = labels[locale];
  const { total, period, models, tools, daily, roles } = useMemo(
    () => usageReport(responses, range),
    [responses, range],
  );
  const [group, setGroup] = useState<"role" | "model" | "tool">("role");
  const [picked, setPicked] = useState<string>();
  const [hovered, setHovered] = useState<string>();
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
  const rows =
    group === "model"
      ? models
      : group === "tool"
        ? tools
        : (["router", "worker", "compaction"] as const)
            .map((role) => ({ name: t[role], ...roles[role] }))
            .filter((row) => row.tokens || row.cost);
  const last = daily.length - 1;
  const at = daily.findIndex((day) => day.date === picked);
  const selected = at === -1 ? last : at;
  const current = daily.find((day) => day.date === hovered) ?? daily[selected];
  const peak = Math.max(1, ...daily.map((row) => row.tokens));
  function describe(label: string, row: Usage) {
    return `${label} · ${numbers.format(row.tokens)} tokens · ${price(row)}`;
  }
  function move(event: KeyboardEvent<HTMLDivElement>) {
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
  if (!total.tokens && !total.cost && !period.tokens && !period.cost)
    return <EmptyState title={t.empty} />;
  return (
    <>
      <div className="st-usage-total">
        <div>
          Tokens
          <strong>{numbers.format(period.tokens)}</strong>
        </div>
        <div>
          {t.estimate}
          <strong>{price(period)}</strong>
        </div>
      </div>
      <div
        className="st-chart"
        role="toolbar"
        aria-label={t.daily}
        onKeyDown={move}
        onPointerLeave={() => setHovered(undefined)}
      >
        {daily.map((day, index) => (
          <button
            key={day.date}
            type="button"
            tabIndex={index === selected ? 0 : -1}
            aria-label={describe(day.date, day)}
            data-picked={day === current || undefined}
            onClick={() => setPicked(day.date)}
            onPointerEnter={(event) => {
              if (event.pointerType === "mouse") setHovered(day.date);
            }}
            onFocus={() => {
              setHovered(undefined);
              setPicked(day.date);
            }}
          >
            <span style={{ height: `${(100 * day.tokens) / peak}%` }} />
          </button>
        ))}
      </div>
      <div className="st-chart-dates st-note">
        <span>{daily[0]?.date}</span>
        <span>UTC</span>
        <span>{daily.at(-1)?.date}</span>
      </div>
      <div className="st-day-readout">
        <span>{current && describe(current.date, current)}</span>
        <div className="st-day-step">
          <IconButton
            aria-label={t.previous}
            disabled={selected === 0}
            onClick={() => setPicked(daily[selected - 1]?.date)}
          >
            <ChevronLeft size={15} />
          </IconButton>
          <IconButton
            aria-label={t.next}
            disabled={selected === last}
            onClick={() => setPicked(daily[selected + 1]?.date)}
          >
            <ChevronRight size={15} />
          </IconButton>
        </div>
      </div>
      <div className="st-usage-head">
        <h3>{t.detail}</h3>
        <SegmentedControl
          label={t.detail}
          value={group}
          onChange={setGroup}
          options={(["role", "model", "tool"] as const).map((value) => ({
            value,
            label: t[value],
          }))}
        />
      </div>
      <div className="st-note">{describe(t.total, total)}</div>
      {rows.length ? (
        <table className="st-usage-list">
          <thead>
            <tr>
              <th>{t.name}</th>
              <th>Tokens</th>
              <th>{t.estimate}</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.name}>
                <th scope="row" title={row.name}>
                  {group === "tool" ? toolName(row.name) : row.name}
                </th>
                <td>{numbers.format(row.tokens)}</td>
                <td>{price(row)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : (
        <p className="st-note">{t.empty}</p>
      )}
      {group === "role" && (roles.compaction.tokens > 0 || roles.compaction.cost > 0) && (
        <p className="st-note">{t.included}</p>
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

export function UsagePanel({
  active,
  projectId,
  ready,
}: {
  active: boolean;
  projectId: ProjectId;
  ready: boolean;
}) {
  const t = labels[useLocale()];
  const common = useLabels();
  const route = useRoute();
  const projects = useProjects();
  const target = route.entry === "usage";
  const wanted = target ? (route.q ?? projectId) : projectId;
  const ids = usageIds(projects.projects, wanted);
  const result = useQuery(`usage:${ids.join(":")}`, active && !!ids.length, (signal) =>
    readUsage(ids, signal),
  );
  const missing = [
    ...(wanted === "all" ? projects.unreadable : []),
    ...(result.data?.failed ?? []),
  ];
  const range = target && route.mode === "90" ? 90 : target && route.mode === "30" ? 30 : 14;
  const section = useRef<HTMLElement>(null);
  const located = useRef<string | undefined>(undefined);
  const locationKey = target ? `${route.q ?? ""}:${range}` : undefined;
  const loading = ids.length ? result.loading : projects.loading;
  useEffect(() => {
    if (!active || !locationKey) {
      located.current = undefined;
      return;
    }
    if (!ready || loading || located.current === locationKey) return;
    located.current = locationKey;
    section.current?.scrollIntoView({ block: "start" });
  }, [active, locationKey, ready, loading]);
  function select(q: string, mode: string) {
    located.current = `${q}:${mode}`;
    navigate({ ...route, entry: "usage", q, mode }, { replace: true });
  }
  return (
    <section className="st-project-section st-usage" ref={section}>
      <div className="st-usage-head">
        <h2>{t.title}</h2>
        <div className="st-usage-controls">
          <select
            aria-label={t.scope}
            className="st-field"
            value={wanted}
            onChange={(event) => select(event.currentTarget.value, String(range))}
          >
            {!ids.length && wanted !== "all" && (
              <option value={wanted} disabled>
                {t.missing}
              </option>
            )}
            {projects.projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.id === projectId ? `${t.current} · ` : ""}
                {project.title}
              </option>
            ))}
            <option value="all">{t.all}</option>
          </select>
          <select
            aria-label={t.range}
            className="st-field"
            value={range}
            onChange={(event) => select(wanted, event.currentTarget.value)}
          >
            {[14, 30, 90].map((n) => (
              <option key={n} value={n}>
                {t.recent}
                {n}
                {t.days}
              </option>
            ))}
          </select>
          <IconButton
            aria-label={common.refresh}
            loading={loading}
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
      {loading && !result.data && <Spinner />}
      {!ids.length && !loading && <EmptyState title={wanted === "all" ? t.none : t.missing} />}
      {result.data && <Report responses={result.data.responses} range={range} />}
    </section>
  );
}
