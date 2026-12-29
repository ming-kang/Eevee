import { type ProjectId, plainText } from "@eevee/protocol";
import { ChevronRight, History, MessageCircleQuestionMark, PanelRight } from "lucide-react";
import { Composer } from "../../composer/Composer.tsx";
import { useLocale } from "../../i18n.ts";
import { runAction } from "../../lib/workbench-actions.ts";
import { navigate, useProjectRoute } from "../../router-store.ts";
import { useAgent } from "../../store/agent-store.ts";
import { useProject } from "../../store/projects-store.ts";
import { Button, IconButton } from "../../ui/index.ts";
import type { SurfaceProps } from "../contracts.ts";
import { AgentTranscript } from "./AgentTranscript.tsx";
import { labels } from "./labels.ts";
import "./chat.css";

const router = { kind: "router" } as const;

function PaperSpirit() {
  return (
    <svg
      className="ct-spirit"
      width="25"
      height="25"
      viewBox="0 0 28 28"
      fill="none"
      stroke="currentColor"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <g transform="rotate(-6 14 14)">
        <path
          d="M4 7.5A3.5 3.5 0 0 1 7.5 4H17l6 6v11.6c0 1.3-1.1 1.8-2 1.2l-2.9-1.9-3.8 2.3a1.7 1.7 0 0 1-1.7 0l-3.7-2.3L6 22.7c-.9.6-2 .1-2-1.1Z"
          strokeWidth={1.55}
          fill="var(--ct-face)"
        />
        <path d="M17 4v4.4c0 1 .7 1.6 1.7 1.6H23Z" fill="var(--ct-fold)" strokeWidth={1.4} />
        <g className="ct-eyes" fill="currentColor" stroke="none">
          <ellipse cx="9.6" cy="14.3" rx="1.2" ry="1.55" />
          <ellipse cx="16" cy="14.3" rx="1.2" ry="1.55" />
        </g>
      </g>
    </svg>
  );
}

function RouterHeader({ projectId, active }: SurfaceProps & { projectId: ProjectId }) {
  const t = labels[useLocale()];
  const { live, connection } = useAgent(projectId, router, { active });
  function status() {
    if (connection === "connecting") return t.connecting;
    if (connection !== "open") return t.offline;
    if (live?.compactions?.some((item) => item.blocking || item.trigger === "manual"))
      return t.compacting;
    if (live?.generation?.retry) return t.retrying;
    if (live?.tools?.some((slot) => slot.status !== "done")) return t.working;
    if (live?.run) return t.replying;
    return "";
  }
  const text = status();
  return (
    <header className="ct-header" data-busy={Boolean(live?.run)}>
      <PaperSpirit />
      <strong>Router</strong>
      <span className="ct-status" role="status" title={text}>
        {text}
      </span>
      <Button
        title={t.historyTitle}
        aria-label={t.historyTitle}
        className="ct-history"
        onClick={() => navigate({ projectId, view: "history" })}
      >
        <History size={16} aria-hidden="true" />
        <span>{t.history}</span>
      </Button>
      <IconButton aria-label={t.collapse} onClick={() => runAction("toggle-chat")}>
        <PanelRight size={16} aria-hidden="true" />
      </IconButton>
    </header>
  );
}

function PendingQuestion({ active }: SurfaceProps) {
  const route = useProjectRoute();
  const { questions } = useProject(route.projectId, { active });
  const t = labels[useLocale()];
  const pending = questions.filter((question) => question.status === "pending");
  const next = pending[0];
  if (!active || !next) return null;
  const summary = plainText(next.items[0]?.question ?? "");
  return (
    <Button
      className="ct-question"
      title={summary}
      onClick={() => navigate({ ...route, questionId: next.id })}
    >
      <MessageCircleQuestionMark size={17} aria-hidden="true" />
      <span>
        <strong>{t.pending(pending.length)}</strong>
        <span>{summary}</span>
      </span>
      <ChevronRight size={14} aria-hidden="true" />
    </Button>
  );
}

export function ChatPanel({ active }: SurfaceProps) {
  const { projectId } = useProjectRoute();
  return (
    <div className="ct-panel">
      <RouterHeader active={active} projectId={projectId} />
      <AgentTranscript projectId={projectId} owner={router} active={active} />
      <PendingQuestion active={active} />
      <Composer active={active} projectId={projectId} />
    </div>
  );
}
