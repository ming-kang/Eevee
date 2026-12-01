import {
  type ConversationUsageSummary,
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
  effectiveContextTokens,
  type ModelChoice,
} from "@eevee/protocol";
import { formatCost, formatTokens } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import { findModelInfo } from "../../lib/model-choice.ts";
import type { ContextUsage } from "../../lib/transcript.ts";
import { useEngineSettingsAndModels } from "../../lib/useEngineSettings.ts";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ComposerDockStats({
  mode,
  modelChoice,
  contextUsage,
  usage,
}: {
  readonly mode: "router" | "ticket";
  readonly modelChoice?: ModelChoice;
  readonly contextUsage?: ContextUsage;
  readonly usage?: ConversationUsageSummary;
}) {
  const { t } = useI18n();
  const { settings: globalSettings, availableModels } = useEngineSettingsAndModels(true);

  if (!contextUsage && !usage) return null;

  const isRouter = mode === "router";
  const resolvedChoice =
    modelChoice ??
    (isRouter
      ? globalSettings?.models?.router
      : (globalSettings?.models?.worker ?? globalSettings?.models?.router));
  const activeModelInfo = findModelInfo(availableModels, resolvedChoice);

  const targetContextTokens = isRouter
    ? (globalSettings?.routerContextTokens ?? DEFAULT_ROUTER_CONTEXT_TOKENS)
    : (globalSettings?.workerContextTokens ?? DEFAULT_WORKER_CONTEXT_TOKENS);
  const effectiveCap = effectiveContextTokens(activeModelInfo?.contextWindow, targetContextTokens);

  const keepRatio = isRouter
    ? 0
    : (globalSettings?.workerKeepRecentRatio ?? DEFAULT_WORKER_KEEP_RECENT_RATIO);
  const forestRatio = isRouter
    ? (globalSettings?.routerMemoryViewRatio ?? DEFAULT_ROUTER_MEMORY_VIEW_RATIO)
    : 0;
  const headroomRatio = Math.max(0, 1 - keepRatio - forestRatio);

  const forestTokens = Math.round(effectiveCap * forestRatio);
  const recentTokens = Math.round(effectiveCap * keepRatio);
  const headroomTokens = Math.max(0, effectiveCap - forestTokens - recentTokens);

  const ctxPct =
    contextUsage && effectiveCap > 0
      ? Math.min(100, Math.round((contextUsage.used / effectiveCap) * 100))
      : 0;
  const ctxTone = ctxPct >= 90 ? "danger" : ctxPct >= 75 ? "warning" : "normal";
  const dashOffset = RING_CIRCUMFERENCE * (1 - ctxPct / 100);

  const totalInputForCache = usage ? usage.input + usage.cacheRead : 0;
  const cacheHitPct =
    usage && totalInputForCache > 0
      ? Math.round((usage.cacheRead / totalInputForCache) * 100)
      : undefined;

  return (
    <div className="ev-dock-stats">
      <div className="ev-dock-stat-wrap">
        {contextUsage && (
          <>
            <button type="button" className="ev-dock-stat-trigger" data-tone={ctxTone}>
              <svg className="ev-ctx-ring" viewBox="0 0 16 16" aria-hidden="true">
                <circle
                  cx="8"
                  cy="8"
                  r={RING_RADIUS}
                  fill="none"
                  stroke="currentColor"
                  strokeOpacity="0.2"
                  strokeWidth="2"
                />
                <circle
                  className="ev-ctx-ring-fill"
                  cx="8"
                  cy="8"
                  r={RING_RADIUS}
                  fill="none"
                  strokeWidth="2"
                  strokeDasharray={RING_CIRCUMFERENCE}
                  strokeDashoffset={dashOffset}
                  transform="rotate(-90 8 8)"
                  strokeLinecap="round"
                />
              </svg>
              <span>
                {ctxPct}% · {formatTokens(contextUsage.used)} / {formatTokens(effectiveCap)}
              </span>
            </button>

            <div className="ev-dock-stat-popover" data-align="left">
              <div className="ev-dock-pop-title">
                <span>
                  {isRouter ? t("composer.dock.ctxTitleRouter") : t("composer.dock.ctxTitleTicket")}
                </span>
                <span className="ev-mono ev-num">{ctxPct}%</span>
              </div>
              <div className="ev-dock-pop-bar" aria-hidden="true">
                {forestRatio > 0 && (
                  <span
                    className="ev-dock-pop-seg"
                    data-part="forest"
                    style={{ width: `${Math.round(forestRatio * 100)}%` }}
                  />
                )}
                {keepRatio > 0 && (
                  <span
                    className="ev-dock-pop-seg"
                    data-part="recent"
                    style={{ width: `${Math.round(keepRatio * 100)}%` }}
                  />
                )}
              </div>
              <div className="ev-dock-pop-kv">
                <span>{t("composer.dock.used")}</span>
                <strong className="ev-mono ev-num">{formatTokens(contextUsage.used)}</strong>
              </div>
              <div className="ev-dock-pop-kv">
                <span>{t("composer.dock.effectiveCap")}</span>
                <strong className="ev-mono ev-num">{formatTokens(effectiveCap)}</strong>
              </div>
              {isRouter && (
                <div className="ev-dock-pop-kv">
                  <span>
                    {t("composer.dock.forestQuota", { pct: Math.round(forestRatio * 100) })}
                  </span>
                  <strong className="ev-mono ev-num">{formatTokens(forestTokens)}</strong>
                </div>
              )}
              {keepRatio > 0 && (
                <div className="ev-dock-pop-kv">
                  <span>
                    {t("composer.dock.recentQuota", { pct: Math.round(keepRatio * 100) })}
                  </span>
                  <strong className="ev-mono ev-num">{formatTokens(recentTokens)}</strong>
                </div>
              )}
              <div className="ev-dock-pop-kv">
                <span>
                  {t("composer.dock.headroomQuota", { pct: Math.round(headroomRatio * 100) })}
                </span>
                <strong className="ev-mono ev-num">{formatTokens(headroomTokens)}</strong>
              </div>
            </div>
          </>
        )}
      </div>

      <div className="ev-dock-stat-wrap">
        {usage && (
          <>
            <button type="button" className="ev-dock-stat-trigger">
              <span>{formatTokens(usage.totalTokens)} tokens</span>
              {usage.cost > 0 && (
                <>
                  <span>·</span>
                  <span>{formatCost(usage.cost)}</span>
                </>
              )}
            </button>

            <div className="ev-dock-stat-popover" data-align="right">
              <div className="ev-dock-pop-title">
                <span>{t("composer.dock.usageTitle")}</span>
                {usage.cost > 0 && <span className="ev-mono ev-num">{formatCost(usage.cost)}</span>}
              </div>
              <div className="ev-dock-pop-kv">
                <span>{t("composer.dock.inputTokens")}</span>
                <strong className="ev-mono ev-num">{formatTokens(usage.input)}</strong>
              </div>
              <div className="ev-dock-pop-kv">
                <span>{t("composer.dock.outputTokens")}</span>
                <strong className="ev-mono ev-num">{formatTokens(usage.output)}</strong>
              </div>
              {cacheHitPct !== undefined && (
                <div className="ev-dock-pop-kv">
                  <span>{t("composer.dock.cacheHit")}</span>
                  <strong className="ev-mono ev-num ev-plus">
                    {cacheHitPct}% ({formatTokens(usage.cacheRead)})
                  </strong>
                </div>
              )}
              {usage.cost > 0 && (
                <div className="ev-dock-pop-kv">
                  <span>{t("composer.dock.cost")}</span>
                  <strong className="ev-mono ev-num">{formatCost(usage.cost)}</strong>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
