import {
  BuildIcon,
  ChecklistIcon,
  CodeIcon,
  DescriptionIcon,
  EditIcon,
  ExtensionIcon,
  FolderOpenIcon,
  HubIcon,
  InboxIcon,
  MemoryIcon,
  SearchIcon,
  TaskAltIcon,
  TerminalIcon,
} from "@earendil-works/elanor-icons-react";
import type { ReactNode, Ref } from "react";
import { formatDurationMs } from "../../../lib/format.ts";
import type { ToolCategory, ToolHeadline } from "../../../lib/transcript.ts";
import { EvTooltip } from "../../EvTooltip.tsx";
import { DisclosureLine } from "../DisclosureLine.tsx";
import { useInsideWorked } from "../WorkedContext.ts";

export function ToolCategoryIcon({ category }: { readonly category: ToolCategory }) {
  switch (category) {
    case "read":
      return <DescriptionIcon width={13} height={13} />;
    case "search":
      return <SearchIcon width={13} height={13} />;
    case "list":
      return <FolderOpenIcon width={13} height={13} />;
    case "edit":
      return <EditIcon width={13} height={13} />;
    case "shell":
      return <TerminalIcon width={13} height={13} />;
    case "codemode":
      return <CodeIcon width={13} height={13} />;
    case "tasks":
      return <TaskAltIcon width={13} height={13} />;
    case "ticket":
      return <ChecklistIcon width={13} height={13} />;
    case "inbox":
      return <InboxIcon width={13} height={13} />;
    case "memory":
      return <MemoryIcon width={13} height={13} />;
    case "mcp":
      return <ExtensionIcon width={13} height={13} />;
    case "generic":
      return <BuildIcon width={13} height={13} />;
  }
}

export function RowDuration({ ms }: { readonly ms: number | undefined }) {
  if (ms === undefined || ms < 1000) return null;
  return <span className="ev-proc-duration ev-mono ev-num">{formatDurationMs(ms)}</span>;
}

export function ToolStatusGlyph({
  status,
}: {
  readonly status: "live" | "ok" | "error" | "waiting";
}) {
  if (status === "error") {
    return (
      <span className="ev-tool-status-glyph" data-tone="danger" aria-hidden="true">
        ✕
      </span>
    );
  }
  if (status === "waiting") {
    return (
      <span className="ev-tool-status-glyph" data-tone="muted" aria-hidden="true">
        ◌
      </span>
    );
  }
  return null;
}

export function ToolRow({
  ref,
  itemKey,
  wrapClass,
  headline,
  icon,
  live = false,
  error = false,
  waiting = false,
  forceOpen,
  durationMs,
  extraMeta,
  children,
}: {
  readonly ref?: Ref<HTMLDivElement>;
  readonly itemKey?: string;
  readonly wrapClass?: string;
  readonly headline: ToolHeadline;
  readonly icon?: ReactNode;
  readonly live?: boolean;
  readonly error?: boolean;
  readonly waiting?: boolean;
  readonly forceOpen?: boolean;
  readonly durationMs?: number;
  readonly extraMeta?: ReactNode;
  readonly children?: ReactNode;
}) {
  const insideWorked = useInsideWorked();
  const hasDetail = Boolean(children);

  const summaryNode = (
    <>
      {error && <ToolStatusGlyph status="error" />}
      {!error && waiting && <ToolStatusGlyph status="waiting" />}
      {headline.namespace && <span className="ev-tool-ns-tag ev-mono">{headline.namespace}</span>}
      <span className={`ev-tool-verb${live ? " ev-shiny" : ""}`}>{headline.verb}</span>
      {headline.target &&
        (headline.targetTooltip && headline.targetTooltip !== headline.target ? (
          <EvTooltip content={headline.targetTooltip} side="top">
            <span className="ev-tool-target ev-mono ev-truncate">{headline.target}</span>
          </EvTooltip>
        ) : (
          <span className="ev-tool-target ev-mono ev-truncate">{headline.target}</span>
        ))}
      {headline.secondary && (
        <span className="ev-tool-secondary ev-mono ev-truncate">{headline.secondary}</span>
      )}
    </>
  );

  const trailingNode =
    extraMeta || headline.meta || (durationMs !== undefined && durationMs >= 1000) ? (
      <>
        {extraMeta}
        {headline.meta && (
          <span className="ev-tool-meta-pill ev-num" data-tone={headline.meta.tone ?? "neutral"}>
            {headline.meta.text}
          </span>
        )}
        <RowDuration ms={durationMs} />
      </>
    ) : undefined;

  if (!hasDetail) {
    return (
      <div
        ref={ref}
        className={`ev-proc ev-tool-row-static${wrapClass ? ` ${wrapClass}` : ""}`}
        data-item-key={itemKey}
        data-nested={insideWorked || undefined}
        data-error={error || undefined}
      >
        <div
          className="ev-proc-trigger static"
          data-has-trailing={trailingNode ? "true" : undefined}
        >
          {!insideWorked && (
            <span className="ev-proc-icon-slot" aria-hidden="true">
              <span className="ev-proc-glyph">
                {icon ?? <ToolCategoryIcon category={headline.category} />}
              </span>
            </span>
          )}
          {summaryNode}
          {trailingNode && <span className="ev-proc-trailing">{trailingNode}</span>}
        </div>
      </div>
    );
  }

  return (
    <DisclosureLine
      ref={ref}
      itemKey={itemKey}
      wrapClass={wrapClass}
      live={live}
      forceOpen={forceOpen}
      icon={icon ?? <ToolCategoryIcon category={headline.category} />}
      summary={summaryNode}
      trailing={trailingNode}
    >
      {children}
    </DisclosureLine>
  );
}

export { HubIcon };
