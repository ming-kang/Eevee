import type {
  EeveeMessageRef,
  ProjectId,
  ProjectSummary,
  ResolveProjectFileQuery,
  ResolveProjectFileResponse,
  TicketId,
  TicketSummary,
  Workspace,
} from "@eevee/protocol";
import { ArrowUpRight, ChevronRight, FileText, Folder, Globe, ImageOff } from "lucide-react";
import { createContext, memo, useContext, useState } from "react";
import { addressOf } from "./address.ts";
import { ticketState } from "./board.ts";
import { TicketStateIcon, TicketStatus } from "./board-shared.tsx";
import {
  type BoardRef,
  type EeveeFileRef,
  type EeveeRef,
  externalHost,
  formatFileLineBadge,
  formatFileRefLocation,
  imageLocation,
  type RichCardItem,
  type RichImageItem,
  splitDisplayPath,
  type WorkspaceImage,
} from "./eevee-links.ts";
import { FileIcon } from "./file-icon.tsx";
import type { Fill, Refusal } from "./genui/fill-draft.ts";
import { useI18n } from "./i18n.tsx";
import { PlaceLink } from "./place-link.tsx";
import { failureSummary } from "./run-feedback.ts";

export type RichMarkdownEnv = {
  readonly projectId: ProjectId;
  readonly projects: readonly ProjectSummary[];
  readonly workspaces: readonly Workspace[];
  readonly tickets: ReadonlyMap<string, TicketSummary>;
  readonly waitingTickets?: ReadonlySet<string>;
  readonly openBoardRef: (ref: BoardRef) => void;
  readonly openMessageRef: (ref: EeveeMessageRef) => void;
  readonly openFileRef: (ref: EeveeFileRef) => void;
  readonly resolveFile: (ref: ResolveProjectFileQuery) => Promise<ResolveProjectFileResponse>;
  /** Unknown until the settings have loaded. */
  readonly genui: boolean | undefined;
  readonly watchTicket: (id: TicketId, changed: () => void) => () => void;
  readonly isTicketGone: (id: TicketId) => boolean;
  readonly fillDraft: (text: string, previous?: string) => Fill | Refusal;
};

const RichMarkdownContext = createContext<RichMarkdownEnv | undefined>(undefined);
export const RichMarkdownProvider = RichMarkdownContext.Provider;
export const useRichMarkdown = () => useContext(RichMarkdownContext);

export function openEeveeRef(env: RichMarkdownEnv, ref: EeveeRef) {
  if (ref.kind === "message") {
    if (ref.workerId) env.openBoardRef({ ...ref, workerId: ref.workerId });
    else env.openMessageRef(ref);
  } else if (ref.kind === "file") env.openFileRef(ref);
  else env.openBoardRef(ref);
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
      href={addressOf(refData, env.projectId, undefined, env.workspaces)}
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
        <ChevronRight aria-hidden="true" />
      </span>
    </PlaceLink>
  );
}

function ticketCardSubtitle(ticket: TicketSummary | undefined): string | undefined {
  return ticket?.preview;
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

  if (refData.kind !== "ticket") {
    return (
      <PlaceLink href={href} className="eevee-card" open={() => env.openBoardRef(refData)}>
        <span className="eevee-card-icon" data-kind="worker">
          <FileText aria-hidden="true" />
        </span>
        <span className="eevee-card-body">
          <span className="eevee-card-title-row">
            <span className="eevee-card-title">{label}</span>
            <span className="eevee-card-badge tabular-nums">
              {refData.kind === "message"
                ? `${refData.workerId}/m-${refData.entryId}`
                : refData.workerId}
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

  const title = label.trim() === refData.ticketId && ticket ? ticket.title : label;
  const subtitle = ticketCardSubtitle(ticket);
  const state = ticket && ticketState(ticket, env.waitingTickets?.has(ticket.id));
  const failure = ticket && ticket.closedAt === undefined ? ticket.lastWorker?.failure : undefined;
  return (
    <PlaceLink
      href={href}
      className="eevee-card eevee-card-ticket"
      data-status={state}
      open={() => env.openBoardRef(refData)}
    >
      <span className="eevee-card-icon" data-kind="ticket">
        {state ? <TicketStateIcon state={state} /> : <FileText aria-hidden="true" />}
      </span>
      <span className="eevee-card-body">
        <span className="eevee-card-title-row">
          <span className="eevee-card-title">{title}</span>
          {state && <TicketStatus state={state} />}
          {failure && (
            <span className="eevee-card-badge" data-failure title={failureSummary(failure, t)}>
              {t("Failed")}
            </span>
          )}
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
  const path = image ? imageLocation(image.ref, env.workspaces) : item.ref.path;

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
              {t("Image unavailable")} · {path}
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
        {item.alt && <span className="eevee-image-alt">{item.alt}</span>}
        <span className="eevee-image-path">{path}</span>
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
