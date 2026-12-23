import {
  type ModelChoice,
  type ModelInfo,
  ProjectId,
  TicketId,
  type TicketSummary,
  WorkerId,
} from "@eevee/protocol";
import { useState } from "react";
import { BoardList } from "./board-list.tsx";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import type { BuiltinProfileId } from "./model-profiles-core.ts";
import type { OnboardingStep } from "./onboarding-core.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { Message } from "./transcript-message.tsx";

const SAMPLE_WORK = {
  Quick: "Check every link in the docs",
  Balanced: "Draft the release notes",
  Precise: "Review the breaking changes",
} as const satisfies Record<BuiltinProfileId, LocaleKey>;

const SAMPLE_PROJECT = ProjectId.parse("p-00000000-0000-4000-8000-000000000000");
const nothing = () => {};
const noSource = () => undefined;

type PreviewProfile = { readonly id: string; readonly model: ModelChoice | null };

export function WelcomePreview({
  step,
  models,
  router,
  profiles,
  project,
  directory,
}: {
  step: OnboardingStep;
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
  const staffed = (Object.keys(SAMPLE_WORK) as BuiltinProfileId[]).flatMap<{
    id: BuiltinProfileId;
    model: ModelChoice | null;
  }>((id) => {
    if (!profiles) return id === "Precise" ? [] : [{ id, model: null }];
    const model = profiles.find((profile) => profile.id === id)?.model;
    return model ? [{ id, model }] : [];
  });
  const tickets = staffed.map(
    ({ id }, index): TicketSummary => ({
      specVersion: 1,
      id: TicketId.from(index + 1),
      title: t(SAMPLE_WORK[id]),
      status: "running",
      workerProgress: [{ workerId: WorkerId.from(index + 1), dispatchNo: 1, title: id }],
      todos: [],
      activeTasks: 0,
      failedTasks: 0,
      createdAt: now,
      updatedAt: now,
      revision: 1,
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
    <div className="welcome-preview" data-focus={step} aria-hidden="true" inert>
      <header>
        <ProjectAvatar icon="eevee" />
        <span>{project || t("Your project")}</span>
        {directory && <code>{directory}</code>}
      </header>
      <div className="welcome-preview-chat">
        <Message
          item={{ kind: "user", key: "ask", text: t("Get the next release ready.") }}
          mode="chat"
          match={false}
          source={noSource}
        />
        <Message
          item={{
            kind: "assistant",
            key: "reply",
            text: reply,
            ...(router && { model: modelName(router) }),
          }}
          mode="chat"
          match={false}
          source={noSource}
        />
      </div>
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
    </div>
  );
}
