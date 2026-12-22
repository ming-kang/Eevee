import {
  type EeveeMessageRef,
  type ProjectId,
  type ProjectSummary,
  plainText,
  type ResolveProjectFileQuery,
  type ResolveProjectFileResponse,
  type TicketSummary,
} from "@eevee/protocol";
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
  Folder,
  Globe,
  ImageOff,
  PackageCheck,
} from "lucide-react";
import { createContext, memo, useContext, useState } from "react";
import { addressOf } from "./address.ts";
import { workerProgressSummary } from "./board.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import {
  type BoardRef,
  type EeveeFileRef,
  externalHost,
  formatFileLineBadge,
  formatFileRefLocation,
  type RichCardItem,
  type RichImageItem,
  splitDisplayPath,
  type WorkspaceImage,
} from "./eevee-links.ts";
import { useI18n } from "./i18n.tsx";
import { PlaceLink } from "./place-link.tsx";
import { mimeForFilename, previewKind } from "./preview.ts";

export type RichMarkdownEnv = {
  readonly projectId: ProjectId;
  readonly projects: readonly ProjectSummary[];
  readonly workspaces: readonly string[];
  readonly tickets: ReadonlyMap<string, TicketSummary>;
  readonly waitingTickets?: ReadonlySet<string>;
  readonly openBoardRef: (ref: BoardRef) => void;
  readonly openMessageRef: (ref: EeveeMessageRef) => void;
  readonly openFileRef: (ref: EeveeFileRef) => void;
  readonly resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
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
  folder,
  env,
}: {
  label: string;
  refData: EeveeFileRef;
  folder: boolean;
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  const { name, dir } = splitDisplayPath(refData.path);
  const lineBadge = formatFileLineBadge(refData);
  const subtitle = label.trim() === name ? dir : refData.path;
  return (
    <PlaceLink
      className="eevee-card eevee-card-file"
      href={addressOf(refData, env.projectId, env.workspaces)}
      title={formatFileRefLocation(refData)}
      open={() => env.openFileRef(refData)}
    >
      <span className="eevee-card-icon" data-kind={refData.diff ? "diff" : "file"}>
        {folder ? (
          <Folder aria-hidden="true" />
        ) : (
          <FileIcon path={refData.path} diff={refData.diff} />
        )}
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
        {t(refData.diff ? "Diff" : folder ? "Open" : "Preview")}
        <ChevronRight aria-hidden="true" />
      </span>
    </PlaceLink>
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
  refData: BoardRef;
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  const href = addressOf(refData, env.projectId);

  if (refData.kind === "worker") {
    return (
      <PlaceLink
        href={href}
        className="eevee-card eevee-card-report"
        open={() => env.openBoardRef(refData)}
      >
        <span className="eevee-card-icon" data-kind="report">
          <ClipboardCheck aria-hidden="true" />
        </span>
        <span className="eevee-card-body">
          <span className="eevee-card-title-row">
            <span className="eevee-card-title">{label}</span>
            <span className="eevee-card-badge tabular-nums">
              {refData.workerId}
              {refData.view && `/${refData.view}`}
            </span>
          </span>
        </span>
        <span className="eevee-card-action">
          <ChevronRight aria-hidden="true" />
        </span>
      </PlaceLink>
    );
  }

  const ticket =
    !refData.projectId || refData.projectId === env.projectId
      ? env.tickets.get(refData.ticketId)
      : undefined;
  if (refData.revision !== undefined) {
    return (
      <PlaceLink
        href={href}
        className="eevee-card eevee-card-delivery"
        open={() => env.openBoardRef(refData)}
      >
        <span className="eevee-card-icon" data-kind="delivery">
          <PackageCheck aria-hidden="true" />
        </span>
        <span className="eevee-card-body">
          <span className="eevee-card-title-row">
            <span className="eevee-card-title">{label}</span>
            {!refData.item && <span className="eevee-card-badge">{t("Delivery")}</span>}
          </span>
          {ticket && <span className="eevee-card-subtitle">{ticket.title}</span>}
        </span>
        <span className="eevee-card-action">
          <ChevronRight aria-hidden="true" />
        </span>
      </PlaceLink>
    );
  }

  const title = label.trim() === refData.ticketId && ticket ? ticket.title : label;
  const subtitle = ticketCardSubtitle(ticket);
  const waitingForUser = ticket !== undefined && env.waitingTickets?.has(ticket.id);
  return (
    <PlaceLink
      href={href}
      className="eevee-card eevee-card-ticket"
      data-status={waitingForUser ? "question" : ticket?.status}
      open={() => env.openBoardRef(refData)}
    >
      <span className="eevee-card-icon" data-kind="ticket">
        {ticket ? (
          <TicketStateIcon status={ticket.status} waitingForUser={waitingForUser} />
        ) : (
          <FileText aria-hidden="true" />
        )}
      </span>
      <span className="eevee-card-body">
        <span className="eevee-card-title-row">
          <span className="eevee-card-title">{title}</span>
          {ticket && <TicketStatus status={ticket.status} waitingForUser={waitingForUser} />}
        </span>
        {subtitle && <span className="eevee-card-subtitle">{subtitle}</span>}
      </span>
      <span className="eevee-card-action">
        <ChevronRight aria-hidden="true" />
      </span>
    </PlaceLink>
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
          <FileCard
            key={item.key}
            label={item.label}
            refData={item.ref}
            folder={/\/(?:[?#]|$)/.test(item.href)}
            env={env}
          />
        ) : (
          <TicketRefCard key={item.key} label={item.label} refData={item.ref} env={env} />
        );
      })}
    </div>
  );
});

const WorkspaceImageCard = memo(function WorkspaceImageCard({
  item,
  image,
  env,
}: {
  item: RichImageItem;
  image: WorkspaceImage | null | undefined;
  env: RichMarkdownEnv;
}) {
  const { t } = useI18n();
  const [failed, setFailed] = useState(false);
  const { name } = splitDisplayPath(item.ref.path);
  const caption = item.alt || name;

  if (image === null)
    return (
      <figure className="eevee-image-card" aria-busy="true">
        {caption} · {t("Loading…")}
      </figure>
    );
  if (failed || !image) {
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
        onClick={() => env.openFileRef(image.ref)}
      >
        <img src={image.url} alt={caption} loading="lazy" onError={() => setFailed(true)} />
      </button>
      <figcaption className="eevee-image-caption">
        <span className="eevee-image-caption-text">
          {item.alt && <span className="eevee-image-alt">{item.alt}</span>}
          <span className="eevee-image-path">{item.ref.path}</span>
        </span>
        <button
          type="button"
          className="eevee-image-open"
          onClick={() => env.openFileRef(image.ref)}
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
  sources,
}: {
  items: readonly RichImageItem[];
  sources: ReadonlyMap<string, WorkspaceImage | null | undefined>;
  env: RichMarkdownEnv;
}) {
  return (
    <div className="eevee-image-group" data-count={items.length > 1 ? "multi" : "single"}>
      {items.map((item) => (
        <WorkspaceImageCard
          key={JSON.stringify([item.key, sources.get(item.href)?.url])}
          image={sources.get(item.href)}
          item={item}
          env={env}
        />
      ))}
    </div>
  );
});
