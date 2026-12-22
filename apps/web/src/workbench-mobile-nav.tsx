import { FileText, FolderKanban, KanbanSquare, MessageSquare } from "lucide-react";
import type { ReactNode } from "react";
import { useI18n } from "./i18n.tsx";
import type { MobileView } from "./place.ts";
import type { OtherProjectsAttention } from "./project-activity.ts";
import { useUnreadReply } from "./router-conversation.tsx";

const views = [
  ["conversation", "Conversation", MessageSquare],
  ["board", "Board", KanbanSquare],
  ["document", "Documents", FileText],
  ["projects", "Projects", FolderKanban],
] as const;

export function MobileNav({
  view,
  open,
  pendingQuestions,
  routerRunning,
  runningTickets,
  otherProjects,
}: {
  view: MobileView;
  open: (view: MobileView) => void;
  pendingQuestions: number;
  routerRunning: boolean;
  runningTickets: number;
  otherProjects?: OtherProjectsAttention;
}) {
  const { t } = useI18n();
  const unread = useUnreadReply(view === "conversation");
  const waiting = (label: string, tone: OtherProjectsAttention["tone"], count?: number) => (
    <>
      <span className="mobile-nav-mark" data-tone={tone} aria-hidden="true">
        {count}
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
  const running = (label: string) => (
    <>
      <span className="mobile-nav-mark" aria-hidden="true" />
      <span className="sr-only">{label}</span>
    </>
  );
  const marks: Record<MobileView, ReactNode> = {
    conversation: pendingQuestions
      ? waiting(
          pendingQuestions === 1
            ? t("1 pending question")
            : t("{count} pending questions", { count: pendingQuestions }),
          "question",
          pendingQuestions,
        )
      : unread
        ? running(t("New reply"))
        : routerRunning && running(t("Running")),
    board: runningTickets > 0 && running(t("{count} tickets running", { count: runningTickets })),
    document: null,
    projects:
      otherProjects &&
      waiting(otherProjects.labels.map((label) => t(label)).join(" · "), otherProjects.tone),
  };
  return (
    <nav className="mobile-nav" aria-label={t("Workbench columns")}>
      {views.map(([id, label, Icon]) => (
        <button
          type="button"
          key={id}
          aria-current={view === id || undefined}
          onClick={() => open(id)}
        >
          <Icon aria-hidden="true" />
          <span>{t(label)}</span>
          {marks[id]}
        </button>
      ))}
    </nav>
  );
}
