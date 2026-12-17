import type { TicketSummary, WorkspaceFile } from "@eevee/protocol";
import {
  ArrowUpRight,
  ChevronRight,
  ClipboardCheck,
  File,
  FileCode,
  FileDiff,
  FileImage,
  FileSpreadsheet,
  FileText,
  Globe,
  ImageOff,
  PackageCheck,
} from "lucide-react";
import { createContext, memo, useCallback, useContext, useEffect, useState } from "react";
import { type BoardSelection, workerProgressSummary } from "./board.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import {
  type EeveeFileRef,
  type EeveeTicketRef,
  eeveeFileToQuoteAnchor,
  externalHost,
  fastWorkspaceImageUrl,
  formatFileLineBadge,
  formatFileRefLocation,
  type RichCardItem,
  type RichImageItem,
  splitDisplayPath,
} from "./eevee-links.ts";
import { useI18n } from "./i18n.tsx";
import { plainText } from "./markdown-text.ts";
import { mimeForFilename, previewKind, workspaceUrl } from "./preview.ts";

export type RichMarkdownEnv = {
  readonly projectId: string;
  readonly workspaces: readonly string[];
  readonly tickets: ReadonlyMap<string, TicketSummary>;
  readonly openBoardItem: (selection: BoardSelection) => void;
  readonly openFileRef: (ref: EeveeFileRef) => void;
  readonly resolveFile: (ref: { path: string; workspace?: string }) => Promise<WorkspaceFile>;
};

const RichMarkdownContext = createContext<RichMarkdownEnv | undefined>(undefined);
export const RichMarkdownProvider = RichMarkdownContext.Provider;
export const useRichMarkdown = () => useContext(RichMarkdownContext);

function FileIcon({ path, diff }: { path: string; diff?: true }) {
  if (diff) return <FileDiff aria-hidden="true" />;
  const kind = previewKind(mimeForFilename(path));
  switch (kind) {
    case "image":
      return <FileImage aria-hidden="true" />;
    case "table":
    case "spreadsheet":
      return <FileSpreadsheet aria-hidden="true" />;
    case "pdf":
    case "markdown":
      return <FileText aria-hidden="true" />;
    case "text":
    case "html":
      return <FileCode aria-hidden="true" />;
    default:
      return <File aria-hidden="true" />;
  }
}

function FileCard({
  label,
  refData,
  env,
}: {
  label: string;
  refData: EeveeFileRef;
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  const { name, dir } = splitDisplayPath(refData.path);
  const lineBadge = formatFileLineBadge(refData);
  const subtitle = label.trim() === name ? dir : refData.path;
  return (
    <button
      type="button"
      className="eevee-card eevee-card-file"
      title={formatFileRefLocation(refData)}
      onClick={() => env.openFileRef(refData)}
    >
      <span className="eevee-card-icon" data-kind={refData.diff ? "diff" : "file"}>
        <FileIcon path={refData.path} diff={refData.diff} />
      </span>
      <span className="eevee-card-body">
        <span className="eevee-card-title-row">
          <span className="eevee-card-title">{label}</span>
          {lineBadge && <span className="eevee-card-badge tabular-nums">{lineBadge}</span>}
          {refData.diff && <span className="eevee-card-badge">{t("Diff")}</span>}
        </span>
        {subtitle && <span className="eevee-card-subtitle">{subtitle}</span>}
      </span>
      <span className="eevee-card-action">
        {t(refData.diff ? "Diff" : "Preview")}
        <ChevronRight aria-hidden="true" />
      </span>
    </button>
  );
}

function ticketCardSubtitle(ticket: TicketSummary | undefined): string | undefined {
  if (!ticket) return undefined;
  if (ticket.status === "running" || ticket.status === "stopping") {
    return workerProgressSummary(ticket.workerProgress);
  }
  if (ticket.status === "done" && ticket.acceptance) {
    const conclusion = plainText(ticket.acceptance.conclusion ?? "");
    if (conclusion) return conclusion;
    if (ticket.acceptance.artifacts?.length) {
      return ticket.acceptance.artifacts.map((item) => item.title).join(" · ");
    }
  }
  return undefined;
}

function TicketRefCard({
  label,
  refData,
  env,
}: {
  label: string;
  refData: EeveeTicketRef;
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  const ticket = env.tickets.get(refData.ticketId);

  if (refData.reportId) {
    return (
      <button
        type="button"
        className="eevee-card eevee-card-report"
        onClick={() => env.openBoardItem(refData.selection)}
      >
        <span className="eevee-card-icon" data-kind="report">
          <ClipboardCheck aria-hidden="true" />
        </span>
        <span className="eevee-card-body">
          <span className="eevee-card-title-row">
            <span className="eevee-card-title">{label}</span>
            <span className="eevee-card-badge tabular-nums">{refData.reportId}</span>
          </span>
          {ticket && <span className="eevee-card-subtitle">{ticket.title}</span>}
        </span>
        <span className="eevee-card-action">
          <ChevronRight aria-hidden="true" />
        </span>
      </button>
    );
  }

  if (refData.revision !== undefined) {
    return (
      <button
        type="button"
        className="eevee-card eevee-card-delivery"
        onClick={() => env.openBoardItem(refData.selection)}
      >
        <span className="eevee-card-icon" data-kind="delivery">
          <PackageCheck aria-hidden="true" />
        </span>
        <span className="eevee-card-body">
          <span className="eevee-card-title-row">
            <span className="eevee-card-title">{label}</span>
            {!refData.artifactId && <span className="eevee-card-badge">{t("Delivery")}</span>}
          </span>
          {ticket && <span className="eevee-card-subtitle">{ticket.title}</span>}
        </span>
        <span className="eevee-card-action">
          <ChevronRight aria-hidden="true" />
        </span>
      </button>
    );
  }

  const title = label.trim() === refData.ticketId && ticket ? ticket.title : label;
  const subtitle = ticketCardSubtitle(ticket);
  return (
    <button
      type="button"
      className="eevee-card eevee-card-ticket"
      data-status={ticket?.status}
      onClick={() => env.openBoardItem(refData.selection)}
    >
      <span className="eevee-card-icon" data-kind="ticket">
        {ticket ? <TicketStateIcon status={ticket.status} /> : <FileText aria-hidden="true" />}
      </span>
      <span className="eevee-card-body">
        <span className="eevee-card-title-row">
          <span className="eevee-card-title">{title}</span>
          {ticket && <TicketStatus status={ticket.status} />}
        </span>
        {subtitle && <span className="eevee-card-subtitle">{subtitle}</span>}
      </span>
      <span className="eevee-card-action">
        <ChevronRight aria-hidden="true" />
      </span>
    </button>
  );
}

export const EeveeCardGroup = memo(function EeveeCardGroup({
  items,
  env,
}: {
  items: readonly RichCardItem[];
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  return (
    <div className="eevee-card-group">
      {items.map((item) => {
        if (item.kind === "external") {
          return (
            <a
              key={item.key}
              className="eevee-card eevee-card-external"
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
            >
              <span className="eevee-card-icon" data-kind="external">
                <Globe aria-hidden="true" />
              </span>
              <span className="eevee-card-body">
                <span className="eevee-card-title-row">
                  <span className="eevee-card-title">{item.label}</span>
                </span>
                <span className="eevee-card-subtitle">{externalHost(item.href)}</span>
              </span>
              <span className="eevee-card-action">
                {t("Open")}
                <ArrowUpRight aria-hidden="true" />
              </span>
            </a>
          );
        }
        return item.ref.kind === "file" ? (
          <FileCard key={item.key} label={item.label} refData={item.ref} env={env} />
        ) : (
          <TicketRefCard key={item.key} label={item.label} refData={item.ref} env={env} />
        );
      })}
    </div>
  );
});

const WorkspaceImageCard = memo(function WorkspaceImageCard({
  item,
  env,
}: {
  item: RichImageItem;
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  const fast = fastWorkspaceImageUrl(env.projectId, env.workspaces, item.ref);
  const fastUrl = fast?.url;
  const fastExact = fast?.exact ?? false;
  const [src, setSrc] = useState<string | undefined>(fastUrl);
  const [resolvedTried, setResolvedTried] = useState(false);
  const [failed, setFailed] = useState(!fastUrl);

  useEffect(() => {
    setSrc(fastUrl);
    setResolvedTried(false);
    setFailed(!fastUrl);
  }, [fastUrl]);

  const tryResolve = useCallback(() => {
    if (resolvedTried) {
      setFailed(true);
      return;
    }
    setResolvedTried(true);
    const anchor = eeveeFileToQuoteAnchor(item.ref, env.workspaces);
    void env
      .resolveFile({ path: anchor.path, ...(anchor.workspace && { workspace: anchor.workspace }) })
      .then((file) => {
        const nextUrl = workspaceUrl(env.projectId, file);
        if (nextUrl === src) setFailed(true);
        else {
          setSrc(nextUrl);
          setFailed(false);
        }
      })
      .catch(() => setFailed(true));
  }, [resolvedTried, item.ref, env, src]);

  useEffect(() => {
    if (!fastUrl && !resolvedTried) tryResolve();
  }, [fastUrl, resolvedTried, tryResolve]);

  const { name } = splitDisplayPath(item.ref.path);
  const caption = item.alt || name;

  if (failed || !src) {
    return (
      <figure className="eevee-image-card eevee-image-unavailable">
        <div className="eevee-image-missing">
          <ImageOff aria-hidden="true" />
          <div className="eevee-image-missing-text">
            <span>{caption}</span>
            <small>
              {t("Image unavailable")} · {item.ref.path}
            </small>
          </div>
        </div>
      </figure>
    );
  }

  return (
    <figure className="eevee-image-card">
      <button
        type="button"
        className="eevee-image-preview"
        aria-label={caption}
        onClick={() => env.openFileRef(item.ref)}
      >
        <img
          src={src}
          alt={caption}
          loading="lazy"
          onError={() => {
            if (!fastExact && !resolvedTried) tryResolve();
            else setFailed(true);
          }}
        />
      </button>
      <figcaption className="eevee-image-caption">
        <span className="eevee-image-caption-text">
          {item.alt && <span className="eevee-image-alt">{item.alt}</span>}
          <span className="eevee-image-path">{item.ref.path}</span>
        </span>
        <button
          type="button"
          className="eevee-image-open"
          onClick={() => env.openFileRef(item.ref)}
        >
          {t("Preview")}
          <ChevronRight aria-hidden="true" />
        </button>
      </figcaption>
    </figure>
  );
});

export const WorkspaceImageGroup = memo(function WorkspaceImageGroup({
  items,
  env,
}: {
  items: readonly RichImageItem[];
  env: RichMarkdownEnv;
}) {
  return (
    <div className="eevee-image-group" data-count={items.length > 1 ? "multi" : "single"}>
      {items.map((item) => (
        <WorkspaceImageCard key={item.key} item={item} env={env} />
      ))}
    </div>
  );
});
