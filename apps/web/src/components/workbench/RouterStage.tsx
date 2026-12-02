import { PauseIcon, RefreshIcon } from "@earendil-works/elanor-icons-react";
import { Button } from "@earendil-works/elanor-react";
import type { MessageAttachment } from "@eevee/protocol";
import { useCallback, useMemo } from "react";
import { api } from "../../lib/api.ts";
import { useI18n } from "../../lib/i18n.ts";
import { useMascot } from "../../lib/mascot.ts";
import type { ConversationTarget } from "../../lib/useConversationStream.ts";
import { routerActivityStage } from "../../lib/workbench-state.ts";
import { Composer } from "../Composer.tsx";
import { RouterAvatar } from "../MascotAvatar.tsx";
import {
  buildSendMessageRequest,
  ConversationStageShell,
  useConversationStageController,
} from "./ConversationStage.tsx";
import { useWorkbench } from "./WorkbenchContext.tsx";

export function RouterStage() {
  const { t } = useI18n();
  const { mascot } = useMascot();
  const { project, projectState, inspector, inspectTicket, toggleInspector } = useWorkbench();

  const target = useMemo<ConversationTarget>(
    () => ({ kind: "router", projectId: project.id }),
    [project.id],
  );

  const onPause = useCallback(async () => {
    await api.pauseRouter(project.id);
  }, [project.id]);

  const onRetry = useCallback(async () => {
    await api.retryRouter(project.id);
  }, [project.id]);

  const onCompact = useCallback(
    async (instructions?: string) => {
      await api.compactRouter(project.id, instructions ? { instructions } : undefined);
    },
    [project.id],
  );

  const routerActivity = projectState?.router.activity;
  const controller = useConversationStageController({
    shortcutId: `router-stage:${project.id}`,
    target,
    canDoubleEscPause: (liveBusy) => routerActivity === "running" || liveBusy,
    onPause,
    onRetry,
    onCompact,
    exportTitle: `${project.title} — Router`,
    exportFilename: `${project.id}-router.md`,
  });

  const effectiveActivity = routerActivity ?? (controller.conv.live.busy ? "running" : "idle");
  const isRunning = effectiveActivity === "running" || controller.conv.live.busy;
  const isFailed = effectiveActivity === "failed";
  const routerFailure = projectState?.router.runFailure ?? controller.conv.runFailure;

  const handleSend = useCallback(
    async (text: string, attachments?: readonly MessageAttachment[]) => {
      await api.sendRouterMessage(project.id, buildSendMessageRequest(text, attachments));
    },
    [project.id],
  );

  const modelLabel =
    controller.conv.agent.modelLabel ??
    (projectState?.router.model
      ? `${projectState.router.model.provider}/${projectState.router.model.modelId}`
      : undefined);

  const isLanding =
    controller.conv.entries.length === 0 &&
    !isRunning &&
    !controller.conv.hasMoreOlder &&
    !isFailed &&
    !controller.conv.error;

  return (
    <ConversationStageShell
      headerQuiet={isLanding}
      headerLead={
        <>
          <RouterAvatar mascot={mascot} size={18} />
          <h1 className="ev-page-title">{t("nav.router")}</h1>
          {effectiveActivity !== "idle" && (
            <span className="ev-dot" data-stage={routerActivityStage(effectiveActivity)} />
          )}
        </>
      }
      headerActions={
        <>
          {isRunning && (
            <Button
              hierarchy="secondary"
              density="compact"
              iconStart={<PauseIcon width={14} height={14} />}
              disabled={controller.actionBusy}
              onClick={() => void controller.handlePause()}
            >
              {t("ticket.action.pause")}
            </Button>
          )}
          {isFailed && (
            <Button
              hierarchy="primary"
              density="compact"
              iconStart={<RefreshIcon width={14} height={14} />}
              disabled={controller.actionBusy}
              onClick={() => void controller.handleRetry()}
            >
              {t("common.retry")}
            </Button>
          )}
        </>
      }
      inspectorOpen={inspector.open}
      onToggleInspector={toggleInspector}
      controller={controller}
      target={target}
      showFailureBanner={isFailed}
      failure={routerFailure}
      canRetryFailure={isFailed}
      isLanding={isLanding}
      landingContent={
        <div className="ev-landing-hero">
          <RouterAvatar mascot={mascot} size={36} />
          <h2 className="ev-landing-title">{project.title}</h2>
        </div>
      }
      onInspectTicket={inspectTicket}
      footer={
        <Composer
          draftKey={`router:${project.id}`}
          projectId={project.id}
          tickets={projectState?.tickets}
          mode="router"
          busy={isRunning}
          canRetry={isFailed}
          modelLabel={modelLabel}
          queuedInputs={controller.conv.queuedInputs}
          contextUsage={controller.conv.contextUsage}
          usage={controller.conv.usage}
          onSend={handleSend}
          onPause={controller.handlePause}
          onRetry={controller.handleRetry}
          onCompact={controller.handleCompact}
        />
      }
    />
  );
}
