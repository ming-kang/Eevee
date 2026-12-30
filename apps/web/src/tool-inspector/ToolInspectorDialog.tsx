import { type AgentRef, extractContentText, type ProjectId } from "@eevee/protocol";
import { ArrowRight, CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import { useState } from "react";
import { client } from "../lib/client.ts";
import { toolName } from "../lib/tool-name.ts";
import { useQuery } from "../lib/use-query.ts";
import { ImageGallery } from "../render/ImageGallery.tsx";
import type { ProjectRoute } from "../route.ts";
import { getRoute, navigate } from "../router-store.ts";
import { messageAttachments } from "../surfaces/chat/messages.ts";
import {
  readToolRequest,
  resultInfo,
  stripThinkingBlocks,
  type ToolRecord,
} from "../surfaces/history/lookup.ts";
import { Button, Dialog, ErrorBanner, Spinner } from "../ui/index.ts";
import { CodeModeInspectorView } from "./CodeModeInspectorView.tsx";
import { CopyButton, TextSection } from "./InspectorSections.tsx";
import { useInspectorLabels } from "./labels.ts";
import { sourceJumpRoute } from "./route.ts";
import "./tool-inspector.css";

export type ToolInspectorRequest = {
  owner: AgentRef;
  conversationId: number;
  toolCallId: string;
  callEntryId?: number;
  resultEntryId?: number;
  toolName?: string;
  childId?: string;
};

export type ToolInspectorDialogProps = {
  open: boolean;
  onClose: () => void;
  projectId: ProjectId;
  request?: ToolInspectorRequest;
  terms?: readonly string[];
};

const EMPTY_TERMS: readonly string[] = [];

function RawEvidence({ record, terms }: { record: ToolRecord; terms: readonly string[] }) {
  const t = useInspectorLabels();
  const [open, setOpen] = useState(false);
  const { result } = record;
  return (
    <details
      className="ti-raw"
      open={open}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>{t.details}</summary>
      {open && (
        <div className="ti-raw-body">
          <TextSection
            part="call"
            heading={t.call}
            text={JSON.stringify(stripThinkingBlocks(record.rawCall ?? record.tool), null, 2)}
            terms={terms}
            origin={record}
            record={record}
          />
          {result && (
            <TextSection
              part="result"
              heading={t.result}
              text={JSON.stringify(
                stripThinkingBlocks({ message: result.message, diagnostics: result.diagnostics }),
                null,
                2,
              )}
              terms={terms}
              origin={result}
              record={record}
            />
          )}
        </div>
      )}
    </details>
  );
}

function ownerLabel(owner: AgentRef, routerLabel: string, workerLabel: string) {
  return owner.kind === "router"
    ? routerLabel
    : `${workerLabel} ${owner.workerId} · ${owner.ticketId}`;
}

function InspectorBody({
  projectId,
  request,
  terms,
  active,
  onClose,
}: {
  projectId: ProjectId;
  request: ToolInspectorRequest;
  terms: readonly string[];
  active: boolean;
  onClose: () => void;
}) {
  const t = useInspectorLabels();
  const [previous, setPrevious] = useState<ToolRecord>();
  const ownerKey =
    request.owner.kind === "worker"
      ? `worker:${request.owner.ticketId}:${request.owner.workerId}`
      : "router";
  const { data, error, refresh, loading } = useQuery(
    JSON.stringify([
      projectId,
      ownerKey,
      request.conversationId,
      request.toolCallId,
      request.callEntryId ?? null,
      request.resultEntryId ?? null,
      previous?.next ?? null,
    ]),
    active,
    async (signal) => ({
      record: await readToolRequest(
        (options) => client.listAgentEntries(projectId, request.owner, options),
        request,
        signal,
        previous,
      ),
    }),
  );
  const record = data ? data.record : previous;
  const { result } = record ?? {};

  function openOriginal() {
    if (!record) return;
    const current = getRoute();
    const base: ProjectRoute =
      "projectId" in current && current.projectId === projectId
        ? current
        : { projectId, view: "board" };
    const entryId = request.owner.kind === "router" && result ? result.entryId : record.entryId;
    const target = sourceJumpRoute(base, { owner: request.owner, entryId });
    onClose();
    navigate(target);
  }

  if (!record) {
    return (
      <div
        className="ti-body"
        data-ti-state={error !== undefined ? "error" : data ? "missing" : "loading"}
      >
        {error !== undefined ? (
          <ErrorBanner error={error} onRetry={refresh} />
        ) : data ? (
          <div className="ti-summary" role="status">
            <div className="ti-status">
              <span className="ti-failed-text">
                <CircleAlert size={14} aria-hidden="true" />
                {t.noResultStatus}
              </span>
            </div>
            <p className="ti-empty">{t.unavailable}</p>
            <div className="ti-source">
              {ownerLabel(request.owner, t.routerSource, t.workerSource)}
            </div>
          </div>
        ) : (
          <Spinner />
        )}
        <div className="ti-footer">
          {data && error === undefined && (
            <Button size="sm" variant="outline" onClick={refresh}>
              {t.reload}
            </Button>
          )}
          <Button size="sm" variant="outline" onClick={onClose}>
            {t.close}
          </Button>
        </div>
      </div>
    );
  }

  if (record.tool.name === "codemode" || request.toolName === "codemode") {
    return (
      <CodeModeInspectorView
        projectId={projectId}
        request={request}
        record={record}
        terms={terms}
        onClose={onClose}
        onOpenOriginal={openOriginal}
        footerExtra={
          error !== undefined ? (
            <ErrorBanner error={error} onRetry={refresh} />
          ) : loading ? (
            <Spinner />
          ) : record.next ? (
            <div>
              <Button size="sm" variant="outline" onClick={() => setPrevious(record)}>
                {t.moreOutput}
              </Button>
            </div>
          ) : !result ? (
            <p className="ti-note" data-cm-no-result="">
              {record.error ? t.callErrorNoResult : t.noResult}{" "}
              <Button
                size="sm"
                variant="outline"
                onClick={() => (previous ? setPrevious(undefined) : refresh())}
              >
                {t.reload}
              </Button>
            </p>
          ) : null
        }
      />
    );
  }

  const message = result?.message;
  const output = extractContentText(message?.content);
  const { images } = messageAttachments(projectId, undefined, message?.content, t.output);
  const { path, partial, exitCode } = resultInfo(result);
  const duration = message?.durationMs;
  const failed = Boolean(record.error || message?.isError);
  const stateLabel = failed ? t.failed : result ? t.done : t.noResultStatus;
  const meta = [
    duration !== undefined && duration >= 0 ? `${Math.round(duration)} ms` : "",
    exitCode !== undefined ? `${t.exit} ${exitCode}` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <div
      className="ti-body"
      data-ti-state={failed ? "failed" : result ? "done" : "pending"}
      data-tool-call-id={record.tool.id}
    >
      <div className="ti-summary">
        <div className="ti-name" title={record.tool.name || undefined}>
          <span>
            {record.tool.name || request.toolName
              ? toolName(record.tool.name || request.toolName || "")
              : request.toolCallId}
          </span>
        </div>
        <div className="ti-status">
          <span
            className={failed ? "ti-failed" : result ? "ti-ok" : ""}
            data-ti-status={failed ? "failed" : result ? "done" : "pending"}
          >
            {failed ? (
              <CircleAlert size={14} aria-hidden="true" />
            ) : result ? (
              <CircleCheck size={14} aria-hidden="true" />
            ) : (
              <CircleDashed size={14} aria-hidden="true" />
            )}
            {stateLabel}
          </span>
          {meta && <span className="ti-meta">{meta}</span>}
          {partial && (
            <span className="ti-partial" data-ti-partial="true">
              {t.partial}
            </span>
          )}
        </div>
        <div className="ti-source">
          <span>
            {t.source} · {ownerLabel(request.owner, t.routerSource, t.workerSource)}
          </span>
          <code>
            {t.callEntry} m-{record.entryId}
          </code>
          {result && (
            <code>
              {t.resultEntry} m-{result.entryId}
            </code>
          )}
        </div>
      </div>

      {record.error && <ErrorBanner error={record.error} />}
      <TextSection
        part="arguments"
        heading={t.arguments}
        text={JSON.stringify(record.tool.arguments, null, 2)}
        terms={terms}
        origin={record}
        record={record}
      />
      {result && output && (
        <TextSection
          part="output"
          heading={t.output}
          text={output}
          terms={terms}
          origin={result}
          record={record}
        />
      )}
      {result && !output && !images.length && <p className="ti-empty">{t.emptyOutput}</p>}
      {result && <ImageGallery images={images} />}
      {path && (
        <p className="ti-note">
          {t.fullPath} · <code>{path}</code> <CopyButton text={path} label={t.copyFailed} />
        </p>
      )}
      <RawEvidence record={record} terms={terms} />
      {error !== undefined ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : loading ? (
        <Spinner />
      ) : record.next ? (
        <div>
          <Button size="sm" variant="outline" onClick={() => setPrevious(record)}>
            {t.moreOutput}
          </Button>
        </div>
      ) : (
        !result && (
          <p className="ti-note">
            {record.error ? t.callErrorNoResult : t.noResult}{" "}
            <Button
              size="sm"
              variant="outline"
              onClick={() => (previous ? setPrevious(undefined) : refresh())}
            >
              {t.reload}
            </Button>
          </p>
        )
      )}
      <div className="ti-footer">
        <Button size="sm" variant="outline" onClick={onClose}>
          {t.close}
        </Button>
        <Button size="sm" variant="solid" onClick={openOriginal} data-ti-open-source="">
          <span>{t.openSource}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function ToolInspectorDialog({
  open,
  onClose,
  projectId,
  request,
  terms,
}: ToolInspectorDialogProps) {
  const t = useInspectorLabels();
  const key = request
    ? [
        projectId,
        request.owner.kind === "worker"
          ? `${request.owner.ticketId}:${request.owner.workerId}`
          : "router",
        request.conversationId,
        request.toolCallId,
        request.callEntryId ?? "",
        request.resultEntryId ?? "",
        request.childId ?? "",
      ].join(":")
    : "closed";
  return (
    <Dialog open={open} onClose={onClose} title={t.title} width="lg" className="ti-dialog">
      {open && request ? (
        <InspectorBody
          key={key}
          projectId={projectId}
          request={request}
          terms={terms ?? EMPTY_TERMS}
          active={open}
          onClose={onClose}
        />
      ) : null}
    </Dialog>
  );
}
