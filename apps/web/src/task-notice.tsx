import type { BackgroundTaskId, TaskNotification } from "@eevee/protocol";
import { ArrowUpRight, Check, ChevronRight, CircleAlert } from "lucide-react";
import { useState } from "react";
import { useI18n } from "./i18n.tsx";
import { ProblemDetails } from "./problem-details.tsx";
import { type TaskResultItem, taskResultLabel, taskResultState } from "./worker-task-notices.ts";
import { isFailedTask } from "./worker-tasks-core.ts";

type OpenTask = (id: BackgroundTaskId) => void;

function RestartWarning() {
  const { t } = useI18n();
  return (
    <p className="task-result-warning">
      {t("Eevee restarted, so this command may still be running or be half done.")}
    </p>
  );
}

function ResultRow({
  task,
  open,
  entryKey,
  match,
  reveal,
}: {
  task: TaskNotification;
  open?: OpenTask;
  entryKey?: string;
  match?: boolean;
  reveal?: boolean;
}) {
  const { t, locale } = useI18n();
  const { taskId, status, command } = task;
  const Icon = status === "completed" ? Check : CircleAlert;
  const state = taskResultState(task, locale);
  const label = taskResultLabel(command) || taskId;
  const content = (
    <>
      <Icon aria-hidden="true" />
      <span className="task-result-body">
        <code title={command}>{match ? command : label}</code>
        <span className="task-result-meta">
          {entryKey && <span className="task-result-id">{taskId}</span>}
          <span className="task-notice-state">{state}</span>
        </span>
      </span>
    </>
  );
  const attrs = {
    className: "task-notice",
    "data-transcript-key": entryKey,
    "data-match": match || undefined,
    "data-flash": reveal || undefined,
    "data-status": status,
  };
  return open ? (
    <button
      {...attrs}
      type="button"
      onClick={() => open(taskId)}
      title={t("Show task")}
      aria-label={`${t("Show task")}: ${label} · ${taskId} · ${state}`}
    >
      {content}
      <ArrowUpRight aria-hidden="true" />
    </button>
  ) : (
    <div {...attrs}>{content}</div>
  );
}

export function TaskNotice({
  task,
  open,
}: {
  task: TaskNotification;
  open?: (id: BackgroundTaskId) => void;
}) {
  return (
    <>
      <ResultRow task={task} open={open} />
      {task.status === "interrupted" && <RestartWarning />}
      {task.status === "failed" && <ProblemDetails detail={task.error} />}
    </>
  );
}

export function TaskResultGroup({
  items,
  openTask,
  embedded,
  matchKey,
  reveal,
}: {
  items: readonly TaskResultItem[];
  openTask?: OpenTask;
  embedded?: boolean;
  matchKey?: string;
  reveal?: { key: string };
}) {
  const { t, locale } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [dismissed, dismiss] = useState<typeof reveal>();
  const first = items[0];
  if (!first) return null;
  const revealKey = reveal !== dismissed ? reveal?.key : undefined;
  const target = matchKey ?? revealKey;
  const open = expanded || (target !== undefined && items.some(({ key }) => key === target));
  const failures = items.filter(isFailedTask);
  const problem = failures[0] ?? items.find(({ status }) => status === "cancelled");
  const Icon = problem ? CircleAlert : Check;
  const summary = t(problem ? "{count} tasks finished" : "{count} tasks completed", {
    count: items.length,
  });
  function row(item: TaskResultItem) {
    return (
      <ResultRow
        task={item}
        entryKey={item.key}
        open={openTask}
        match={item.key === matchKey}
        reveal={item.key === revealKey}
      />
    );
  }
  return (
    <div className="task-result-group" data-embedded={embedded || undefined}>
      {!embedded && items.length === 1 ? (
        row(first)
      ) : (
        <>
          <button
            type="button"
            className="task-result-toggle"
            data-status={problem?.status ?? "completed"}
            data-transcript-key={!embedded && !open ? first.key : undefined}
            data-find-skip
            aria-expanded={open}
            onClick={() => {
              dismiss(reveal);
              setExpanded(!open);
            }}
          >
            <Icon aria-hidden="true" />
            <span className="task-result-body">
              <span>
                {summary}
                {failures.length > 0 && ` · ${t("{count} failed", { count: failures.length })}`}
              </span>
              {problem && (
                <span className="task-result-problem">
                  <code title={problem.command}>
                    {taskResultLabel(problem.command) || problem.taskId}
                  </code>
                  <span className="task-notice-state">{taskResultState(problem, locale)}</span>
                </span>
              )}
            </span>
            <ChevronRight aria-hidden="true" />
          </button>
          {open && (
            <ul aria-label={t("Tasks")}>
              {items.map((item) => (
                <li key={item.key}>{row(item)}</li>
              ))}
            </ul>
          )}
        </>
      )}
      {items.some(({ status }) => status === "interrupted") && <RestartWarning />}
    </div>
  );
}
