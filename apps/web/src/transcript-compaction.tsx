import type { AgentRef, CompactionSummary, ProjectId, TicketId } from "@eevee/protocol";
import { useCallback, useState } from "react";
import { addressOf, ticketAddress } from "./address.ts";
import { api, useQuery } from "./api.ts";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { PlaceLink } from "./place-link.tsx";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { fileTarget } from "./step-target.ts";
import {
  compactionMatchFold,
  compactionSectionLabelKey,
  compactionSectionParts,
  orderedCompactionSections,
  showCompactionFiles,
} from "./transcript-compaction.ts";
import { ErrorLine, Loading } from "./ui.tsx";

function CompactionTicketRef({
  projectId,
  ticketId,
}: {
  projectId: ProjectId;
  ticketId: TicketId;
}) {
  const rich = useRichMarkdown();
  return (
    <div className="compaction-ticket-ref" data-find-skip>
      {rich ? (
        <PlaceLink
          href={ticketAddress(projectId, { id: ticketId })}
          open={() => rich.openBoardRef({ kind: "ticket", ticketId, selection: { id: ticketId } })}
        >
          {ticketId}
        </PlaceLink>
      ) : (
        <span>{ticketId}</span>
      )}
    </div>
  );
}

function CompactionPathGroup({
  title,
  paths,
  projectId,
}: {
  title: string;
  paths: readonly string[];
  projectId: ProjectId;
}) {
  const rich = useRichMarkdown();
  if (!paths.length) return null;
  return (
    <div className="compaction-file-group">
      <h4 className="compaction-file-heading">
        {title} <span className="tabular-nums">({paths.length})</span>
      </h4>
      <ul className="compaction-file-list">
        {paths.map((path) => {
          const target = fileTarget(path, rich?.workspaces ?? []);
          const ref = target?.kind === "file" ? target : undefined;
          return (
            <li key={path}>
              {ref && rich ? (
                <PlaceLink
                  className="compaction-file-link"
                  href={addressOf(ref, projectId)}
                  open={() => rich.openFileRef(ref)}
                >
                  <code>{path}</code>
                </PlaceLink>
              ) : (
                <code className="compaction-file-path">{path}</code>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function CompactionFilesFold({
  projectId,
  taskOwner,
  entryId,
  fileMeta,
}: {
  projectId: ProjectId;
  taskOwner: AgentRef;
  entryId: number;
  fileMeta: CompactionSummary["files"];
}) {
  const { t } = useI18n();
  const [opened, setOpened] = useState(false);
  const [retry, setRetry] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) => api.getCompactionFiles(projectId, taskOwner, entryId, signal),
    [projectId, taskOwner, entryId],
  );
  const { data, error } = useQuery(load, retry, opened);
  const count = data
    ? data.readFiles.length + data.modifiedFiles.length
    : fileMeta && fileMeta.read + fileMeta.modified;

  return (
    <details
      className="compaction-fold compaction-files-fold"
      onToggle={(event) => {
        if (event.currentTarget.open) setOpened(true);
      }}
    >
      <summary data-find-skip>
        {count === undefined ? t("Files") : t("{count} files", { count })}
      </summary>
      <div className="compaction-fold-content compaction-files-body" data-find-skip>
        {!data &&
          (error ? (
            <div className="compaction-file-error">
              <ErrorLine message={error} />
              <button
                type="button"
                className="button compaction-retry"
                onClick={() => setRetry((count) => count + 1)}
              >
                {t("Retry")}
              </button>
            </div>
          ) : (
            <Loading />
          ))}
        {count === 0 && <p className="compaction-note">{t("No files to show")}</p>}
        <CompactionPathGroup
          title={t("Modified files")}
          paths={data?.modifiedFiles ?? fileMeta?.paths ?? []}
          projectId={projectId}
        />
        {data && (
          <CompactionPathGroup
            title={t("Viewed files")}
            paths={data.readFiles}
            projectId={projectId}
          />
        )}
      </div>
    </details>
  );
}

export function CompactionRow({
  item,
  projectId,
  taskOwner,
  match,
  query = "",
}: {
  item: CompactionSummary & { key: string; entryId: number; delta?: number };
  projectId: ProjectId;
  taskOwner: AgentRef;
  match?: { occurrence: number };
  query?: string;
}) {
  const { t, locale } = useI18n();
  const showFiles = showCompactionFiles(taskOwner.kind, item.files);
  const openFold = match ? compactionMatchFold(item, match.occurrence, query, locale) : undefined;
  const sections = orderedCompactionSections(item.sections);

  return (
    <details
      className="compaction-row"
      data-transcript-key={item.key}
      open={match ? true : undefined}
    >
      <summary data-find-skip>
        {t("Context compacted")}
        {item.delta !== undefined && item.delta > 0 && (
          <span className="tabular-nums">
            {" "}
            · {t("{count} tokens saved", { count: item.delta })}
          </span>
        )}
      </summary>
      {item.text.trim() && <Markdown source={item.text} />}
      {(sections.length > 0 || showFiles) && (
        <div className="compaction-folds">
          {sections.map(({ id, section }, foldIndex) => {
            const parts = compactionSectionParts(section.kind, section.text, locale);
            return (
              <details
                key={id}
                className="compaction-fold"
                open={openFold === foldIndex || undefined}
              >
                <summary data-find-skip>{t(compactionSectionLabelKey(section.kind))}</summary>
                <div className="compaction-fold-content">
                  {section.kind === "ticket" && section.ticketId && (
                    <CompactionTicketRef projectId={projectId} ticketId={section.ticketId} />
                  )}
                  {parts.map((part, offset) => {
                    const key = `${part.kind}:${offset}`;
                    if (part.kind === "markdown") return <Markdown key={key} source={part.text} />;
                    if (part.kind === "note")
                      return (
                        <p key={key} className="compaction-note" data-find-skip>
                          {t(part.textKey)}
                        </p>
                      );
                    return (
                      <div key={key} className="compaction-source-meta" data-find-skip>
                        {t("Router")} {part.label}
                      </div>
                    );
                  })}
                </div>
              </details>
            );
          })}
          {showFiles && (
            <CompactionFilesFold
              projectId={projectId}
              taskOwner={taskOwner}
              entryId={item.entryId}
              fileMeta={item.files}
            />
          )}
        </div>
      )}
    </details>
  );
}
