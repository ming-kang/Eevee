import {
  type ModelChoice,
  type ModelInfo,
  ProjectId,
  TicketId,
  type TicketSummary,
  WORKER_PROFILES,
  WorkerId,
  type WorkerProfile,
} from "@eevee/protocol";
import { useState } from "react";
import { BoardList } from "./board-list.tsx";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { Message } from "./transcript-message.tsx";

const SAMPLE_WORK = {
  Quick: "Check every link in the docs",
  Balanced: "Draft the release notes",
  Precise: "Review the breaking changes",
} as const satisfies Record<WorkerProfile, LocaleKey>;

const SAMPLE_PROJECT = ProjectId.parse("p-00000000-0000-4000-8000-000000000000");
const nothing = () => {};
const noSource = () => undefined;

type PreviewProfile = { readonly id: WorkerProfile; readonly model: ModelChoice | null };

export function WelcomePreview({
  models,
  router,
  profiles,
  project,
  directory,
}: {
  models: readonly ModelInfo[];
  router?: ModelChoice | null;
  profiles?: readonly PreviewProfile[];
  project?: string;
  directory?: string;
}) {
  const { t } = useI18n();
  const [now] = useState(Date.now);
  const modelName = (choice: ModelChoice) =>
    models.find(({ provider, id }) => provider === choice.provider && id === choice.modelId)
      ?.name ?? choice.modelId;
  const staffed = WORKER_PROFILES.flatMap<{
    id: WorkerProfile;
    model: ModelChoice | null;
  }>((id) => {
    if (!profiles) return [];
    const model = profiles.find((profile) => profile.id === id)?.model;
    return model ? [{ id, model }] : [];
  });
  const tickets = staffed.map(
    ({ id }, index): TicketSummary => ({
      id: TicketId.from(index + 1),
      title: t(SAMPLE_WORK[id]),
      revision: 1,
      contentUpdatedAt: now,
      activity: "running",
      todoProgress: { total: 0, completed: 0 },
      lastWorker: { workerId: WorkerId.from(index + 1), title: id },
      activeTasks: 0,
      failedTasks: 0,
      createdAt: now,
      updatedAt: now,
    }),
  );
  const reply = [
    t(staffed.length ? "I’ve handed this to Workers:" : "I’ll take a look at the project first."),
    staffed
      .map(({ id, model }) =>
        [
          `- **${id}**`,
          model && `\`${[modelName(model), model.thinkingLevel].filter(Boolean).join(" · ")}\``,
          t(SAMPLE_WORK[id]),
        ]
          .filter(Boolean)
          .join(" · "),
      )
      .join("\n"),
  ].join("\n\n");

  return (
    <div className="welcome-preview" aria-hidden="true" inert>
      <header>
        <ProjectAvatar icon="eevee" />
        <span>{project || t("Your project")}</span>
        {directory && <code>{directory}</code>}
      </header>
      <div className="welcome-preview-chat">
        <Message
          kind="user"
          messageKey="ask"
          text={t("Get the next release ready.")}
          mode="chat"
          match={false}
          source={noSource}
        />
        <Message
          kind="assistant"
          messageKey="reply"
          text={reply}
          mode="chat"
          match={false}
          source={noSource}
        />
        {router && (
          <span className="welcome-preview-model">
            {t("Router")} · {modelName(router)}
          </span>
        )}
      </div>
      {tickets.length > 0 && (
        <div className="welcome-preview-board">
          <BoardList
            projectId={SAMPLE_PROJECT}
            tickets={tickets}
            total={tickets.length}
            questions={[]}
            open={nothing}
            openQuestion={nothing}
            askAbout={nothing}
            visitDraft={nothing}
          />
        </div>
      )}
    </div>
  );
}
