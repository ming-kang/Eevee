import type { BoardViewPayload, ConversationRef } from "@eevee/protocol";
import { formatCost, formatTokens } from "../../lib/format.ts";
import { useI18n } from "../../lib/i18n.ts";
import {
  computeEffectiveContextTokens,
  DEFAULT_ROUTER_CONTEXT_TOKENS,
  DEFAULT_ROUTER_MEMORY_VIEW_RATIO,
  DEFAULT_WORKER_CONTEXT_TOKENS,
  DEFAULT_WORKER_KEEP_RECENT_RATIO,
} from "../../lib/memory-budget.ts";
import { findModelInfo } from "../../lib/model-choice.ts";
import type { ContextUsage, SessionUsageSummary } from "../../lib/transcript.ts";
import { useEngineSettingsAndModels } from "../../lib/useEngineSettings.ts";

const RING_RADIUS = 5.5;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

export function ComposerDockStats({
  activeRef,
  board,
  contextUsage,
  sessionUsage,
}: {
  readonly activeRef: ConversationRef;
  readonly board?: BoardViewPayload;
  readonly contextUsage?: ContextUsage;
  readonly sessionUsage?: SessionUsageSummary;
}) {
  const { t } = useI18n();
  const { settings: globalSettings, availableModels } = useEngineSettingsAndModels(true);

  if (!contextUsage && !sessionUsage) return null;

  const isRouter = activeRef === "router";
  const activeWorker = !isRouter ? board?.workers.find((w) => w.id === activeRef) : undefined;
  const activeModelChoice = isRouter
    ? globalSettings?.models?.router
    : (activeWorker?.model ?? globalSettings?.models?.worker ?? globalSettings?.models?.router);
  const activeModelInfo = findModelInfo(availableModels, activeModelChoice);

  const targetContextTokens = isRouter
    ? (globalSettings?.routerContextTokens ?? DEFAULT_ROUTER_CONTEXT_TOKENS)
    : (globalSettings?.workerContextTokens ?? DEFAULT_WORKER_CONTEXT_TOKENS);
  const effectiveCap = computeEffectiveContextTokens(
    activeModelInfo?.contextWindow,
    targetContextTokens,
  );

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

  const totalInputForCache = sessionUsage ? sessionUsage.input + sessionUsage.cacheRead : 0;
  const cacheHitPct =
    sessionUsage && totalInputForCache > 0
      ? Math.round((sessionUsage.cacheRead / totalInputForCache) * 100)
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
                  {isRouter ? t("composer.dock.ctxTitleRouter") : t("composer.dock.ctxTitleWorker")}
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
        {sessionUsage && (
          <>
            <button type="button" className="ev-dock-stat-trigger">
              <span>{formatTokens(sessionUsage.totalTokens)} tokens</span>
              {sessionUsage.cost > 0 && (
                <>
                  <span>·</span>
                  <span>{formatCost(sessionUsage.cost)}</span>
                </>
              )}
            </button>

            <div className="ev-dock-stat-popover" data-align="right">
              <div className="ev-dock-pop-title">
                <span>{t("composer.dock.usageTitle")}</span>
                {sessionUsage.cost > 0 && (
                  <span className="ev-mono ev-num">{formatCost(sessionUsage.cost)}</span>
                )}
              </div>
              <div className="ev-dock-pop-kv">
                <span>{t("composer.dock.inputTokens")}</span>
                <strong className="ev-mono ev-num">{formatTokens(sessionUsage.input)}</strong>
              </div>
              <div className="ev-dock-pop-kv">
                <span>{t("composer.dock.outputTokens")}</span>
                <strong className="ev-mono ev-num">{formatTokens(sessionUsage.output)}</strong>
              </div>
              {cacheHitPct !== undefined && (
                <div className="ev-dock-pop-kv">
                  <span>{t("composer.dock.cacheHit")}</span>
                  <strong className="ev-mono ev-num ev-plus">
                    {cacheHitPct}% ({formatTokens(sessionUsage.cacheRead)})
                  </strong>
                </div>
              )}
              {sessionUsage.cost > 0 && (
                <div className="ev-dock-pop-kv">
                  <span>{t("composer.dock.cost")}</span>
                  <strong className="ev-mono ev-num">{formatCost(sessionUsage.cost)}</strong>
                </div>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
