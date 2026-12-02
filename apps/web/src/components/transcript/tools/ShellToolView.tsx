import { OpenInNewIcon } from "@earendil-works/elanor-icons-react";
import { useEffect, useRef, useState } from "react";
import { stripAnsi } from "../../../lib/ansi.ts";
import { useI18n } from "../../../lib/i18n.ts";
import type { DisplayItem } from "../../../lib/transcript.ts";
import { AnsiText } from "../../AnsiText.tsx";
import { ToolBodyFrame, ToolCopyIconButton } from "./ToolBodyFrame.tsx";
import { ToolRow } from "./ToolRow.tsx";

const CMD_COLLAPSE_LINES = 3;

export function ShellToolView({
  item,
  wrapClass,
  setRootRef,
  onOpenTasks,
}: {
  readonly item: Extract<DisplayItem, { kind: "bash" }>;
  readonly wrapClass?: string;
  readonly setRootRef: (el: HTMLElement | null) => void;
  readonly onOpenTasks?: () => void;
}) {
  const { t } = useI18n();
  const [wrap, setWrap] = useState(true);
  const [cmdExpanded, setCmdExpanded] = useState(false);
  const outRef = useRef<HTMLPreElement | null>(null);

  const isLive = item.status === "run";
  const isError = item.status === "err";
  const cmdLines = item.command.replace(/\r\n/g, "\n").split("\n");
  const isMultilineCmd = cmdLines.length > CMD_COLLAPSE_LINES;
  const visibleCmd =
    isMultilineCmd && !cmdExpanded
      ? cmdLines.slice(0, CMD_COLLAPSE_LINES).join("\n")
      : item.command;
  const flatCmd = cmdLines[0]?.trim() ?? item.command;
  const hasMoreCmd = cmdLines.length > 1;
  const cleanOutput = item.output;

  useEffect(() => {
    void cleanOutput;
    if (!isLive || !outRef.current) return;
    outRef.current.scrollTop = outRef.current.scrollHeight;
  }, [isLive, cleanOutput]);

  const headline = {
    category: "shell" as const,
    verb: t(isLive ? "transcript.bash.running" : "transcript.bash.done"),
    target: hasMoreCmd ? `${flatCmd} …` : flatCmd,
    ...(item.command.length > 80 || hasMoreCmd ? { targetTooltip: item.command } : {}),
    ...(item.backgroundTaskId
      ? {
          meta: {
            text: t("transcript.tool.shell.background", { taskId: item.backgroundTaskId }),
            tone: "info" as const,
          },
        }
      : item.exitCode !== undefined && item.exitCode !== 0
        ? {
            meta: {
              text: t("transcript.tool.shell.exitCode", { code: item.exitCode }),
              tone: "danger" as const,
            },
          }
        : isError
          ? { meta: { text: t("transcript.failed"), tone: "danger" as const } }
          : {}),
  };

  const hasBody =
    cleanOutput.length > 0 ||
    hasMoreCmd ||
    item.command.length > 68 ||
    Boolean(item.backgroundTaskId) ||
    Boolean(item.diagnostics && item.diagnostics.length > 0);

  return (
    <ToolRow
      ref={setRootRef}
      itemKey={item.key}
      wrapClass={wrapClass}
      headline={headline}
      live={isLive}
      error={isError}
      forceOpen={isError}
      durationMs={item.durationMs}
    >
      {hasBody ? (
        <ToolBodyFrame
          headerLeft={
            <>
              <span className="ev-tool-shell-tag ev-mono">
                {item.shell === "powershell" ? "pwsh" : "bash"}
              </span>
              {item.exitCode !== undefined && item.exitCode !== 0 && (
                <span className="ev-tool-meta-pill ev-num" data-tone="danger">
                  exit {item.exitCode}
                </span>
              )}
              {item.backgroundTaskId && onOpenTasks && (
                <button type="button" className="ev-tool-inline-link" onClick={onOpenTasks}>
                  <OpenInNewIcon width={12} height={12} />
                  <span>{t("transcript.tool.openInTasks")}</span>
                </button>
              )}
            </>
          }
          copyText={cleanOutput ? stripAnsi(cleanOutput) : item.command}
          copyLabel={cleanOutput ? t("tasks.copyLog") : t("transcript.copyCode")}
          wrap={wrap}
          onToggleWrap={cleanOutput ? () => setWrap((prev) => !prev) : undefined}
          diagnostics={item.diagnostics}
        >
          <div className="ev-tool-shell-cmd-bar">
            <span className="ev-tool-shell-prompt ev-mono" aria-hidden="true">
              $
            </span>
            <pre className="ev-tool-shell-cmd ev-mono">{visibleCmd}</pre>
            <div className="ev-tool-shell-cmd-actions">
              {isMultilineCmd && (
                <button
                  type="button"
                  className="ev-tool-text-btn"
                  onClick={() => setCmdExpanded((prev) => !prev)}
                >
                  {cmdExpanded
                    ? t("transcript.collapseUser")
                    : t("transcript.tool.moreLines", {
                        count: cmdLines.length - CMD_COLLAPSE_LINES,
                      })}
                </button>
              )}
              <ToolCopyIconButton text={item.command} label={t("transcript.tool.copyCommand")} />
            </div>
          </div>

          {cleanOutput.length > 0 && (
            <pre ref={outRef} className="ev-tool-shell-out ev-mono" data-wrap={wrap || undefined}>
              <AnsiText text={cleanOutput} />
            </pre>
          )}
        </ToolBodyFrame>
      ) : undefined}
    </ToolRow>
  );
}
