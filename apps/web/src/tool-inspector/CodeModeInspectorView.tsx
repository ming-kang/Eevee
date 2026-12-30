import type { ProjectId } from "@eevee/protocol";
import { ArrowRight, ChevronLeft, CircleAlert, CircleCheck, CircleDashed } from "lucide-react";
import {
  type KeyboardEvent,
  type ReactNode,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { useLocale } from "../i18n.ts";
import { ImageGallery } from "../render/ImageGallery.tsx";
import { messageAttachments } from "../surfaces/chat/messages.ts";
import type { ToolRecord } from "../surfaces/history/lookup.ts";
import { Button, ErrorBanner } from "../ui/index.ts";
import { ToolLine } from "../ui/ToolLine.tsx";
import { codeModeChildPresentation, codeModeScriptDetails } from "./codemode-detail.ts";
import {
  type CodeModeChild,
  type CodeModeInspectorTab,
  type CodeModeStepInput,
  codeModeModel,
  filterCodeModeChildren,
  initialCodeModeTab,
} from "./codemode-model.ts";
import {
  childToolLineState,
  codeModeScriptStatusLabel,
  codeModeTarget,
} from "./codemode-summary.ts";
import { CopyButton, TextSection } from "./InspectorSections.tsx";
import { useInspectorLabels } from "./labels.ts";
import type { ToolInspectorRequest } from "./ToolInspectorDialog.tsx";

const TAB_ORDER: readonly CodeModeInspectorTab[] = ["children", "code", "output"];

function childStatusClass(status: CodeModeChild["status"]): string {
  if (status === "error") return "ti-cm-state-error";
  if (status === "ok") return "ti-cm-state-ok";
  return "ti-cm-state-muted";
}

export function CodeModeInspectorView({
  projectId,
  request,
  record,
  terms,
  footerExtra,
  onClose,
  onOpenOriginal,
}: {
  projectId: ProjectId;
  request: ToolInspectorRequest;
  record: ToolRecord;
  terms: readonly string[];
  footerExtra?: ReactNode;
  onClose: () => void;
  onOpenOriginal: () => void;
}) {
  const locale = useLocale();
  const t = useInspectorLabels();
  const { result } = record;
  const message = result?.message;
  const stepInput = useMemo<CodeModeStepInput>(
    () => ({
      callId: record.tool.id,
      status: result ? (result.message.isError ? "failed" : "done") : "unpaired",
      args: record.tool.arguments,
      output: message?.content,
      details: message?.details,
      diagnostics: result?.diagnostics,
      resultId: result?.entryId,
      durationMs: message?.durationMs,
    }),
    [
      record.tool.id,
      record.tool.arguments,
      result,
      message?.content,
      message?.details,
      message?.durationMs,
    ],
  );
  const model = useMemo(() => codeModeModel(stepInput), [stepInput]);
  const scriptDetails = useMemo(() => codeModeScriptDetails(stepInput), [stepInput]);

  const [initialTab] = useState(() =>
    initialCodeModeTab(model, request.childId, Boolean(scriptDetails.scriptOutput)),
  );
  const [tab, setTab] = useState<CodeModeInspectorTab>(initialTab);
  const [selectedChildId, setSelectedChildId] = useState<string | undefined>(() =>
    request.childId && model.children.some((child) => child.childId === request.childId)
      ? request.childId
      : undefined,
  );
  const [onlyIssues, setOnlyIssues] = useState(false);
  const tabRefs = useRef<Partial<Record<CodeModeInspectorTab, HTMLButtonElement | null>>>({});
  const focusedOnce = useRef(false);
  const baseId = useId();

  useEffect(() => {
    if (focusedOnce.current) return;
    focusedOnce.current = true;
    tabRefs.current[initialTab]?.focus({ preventScroll: true });
  }, [initialTab]);

  function focusTab(next: CodeModeInspectorTab) {
    setTab(next);
    tabRefs.current[next]?.focus({ preventScroll: true });
  }

  function onTabsKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const current = TAB_ORDER.indexOf(tab);
    let next: CodeModeInspectorTab | undefined;
    if (event.key === "ArrowRight") next = TAB_ORDER[(current + 1) % TAB_ORDER.length];
    else if (event.key === "ArrowLeft")
      next = TAB_ORDER[(current - 1 + TAB_ORDER.length) % TAB_ORDER.length];
    else if (event.key === "Home") next = TAB_ORDER[0];
    else if (event.key === "End") next = TAB_ORDER[TAB_ORDER.length - 1];
    if (!next) return;
    event.preventDefault();
    focusTab(next);
  }

  const selectedChild = selectedChildId
    ? model.children.find((child) => child.childId === selectedChildId)
    : undefined;
  const [childNotFound] = useState(
    () =>
      Boolean(request.childId) &&
      model.childrenKnown &&
      !model.children.some((child) => child.childId === request.childId),
  );

  const issueTotal = model.errors + model.cancelled + model.unfinished;
  const listedChildren = filterCodeModeChildren(model, onlyIssues && issueTotal > 0);
  const images = messageAttachments(projectId, undefined, message?.content, t.output).images;
  const scriptStatus = !result ? t.noResultStatus : codeModeScriptStatusLabel(model, locale);
  const statusIcon =
    model.scriptState === "done" ? (
      <CircleCheck size={14} aria-hidden="true" />
    ) : model.scriptState === "failed" ? (
      <CircleAlert size={14} aria-hidden="true" />
    ) : (
      <CircleDashed size={14} aria-hidden="true" />
    );

  function childDetail(child: CodeModeChild) {
    const p = codeModeChildPresentation(child, locale);
    return (
      <section
        className="ti-cm-detail"
        data-child-id={child.childId}
        data-child-status={child.status}
        aria-label={`${child.type} ${p.statusLabel}`}
      >
        <div className="ti-cm-detail-bar">
          <Button size="sm" variant="ghost" onClick={() => setSelectedChildId(undefined)}>
            <ChevronLeft size={14} aria-hidden="true" />
            <span>{t.backToChildren}</span>
          </Button>
        </div>
        <div className="ti-cm-detail-head">
          <span className="ti-cm-pos">#{child.index + 1}</span>
          <strong className="ti-cm-type" title={child.rawName}>
            {child.type}
          </strong>
          <span
            className={`ti-cm-state ${childStatusClass(child.status)}`}
            data-child-state={child.status}
          >
            {p.statusLabel}
          </span>
          {child.durationMs !== undefined && child.durationMs >= 0 ? (
            <span className="ti-meta">{Math.round(child.durationMs)} ms</span>
          ) : null}
        </div>
        {child.target ? (
          <div className="ti-cm-field">
            <div className="ti-cm-field-head">
              <h4>{t.targetLabel}</h4>
              <CopyButton text={child.target} label={t.copyFailed} />
            </div>
            <pre className="ti-cm-pre">{child.target}</pre>
          </div>
        ) : null}

        <div className="ti-cm-field">
          <div className="ti-cm-field-head">
            <h4>{t.paramsLabel}</h4>
            {p.argsPreview ? <CopyButton text={p.argsPreview} label={t.copyFailed} /> : null}
          </div>
          {p.argsPreview ? (
            <pre className="ti-cm-pre" data-child-args="true">
              {p.argsPreview}
            </pre>
          ) : null}
          {p.argsNote ? <p className="ti-cm-note">{p.argsNote}</p> : null}
        </div>

        {p.errorText ? (
          <div className="ti-cm-field">
            <div className="ti-cm-field-head">
              <h4>{t.errorLabel}</h4>
              <CopyButton text={p.errorText} label={t.copyFailed} />
            </div>
            <pre className="ti-cm-pre ti-cm-error-text" data-child-error="true">
              {p.errorText}
            </pre>
          </div>
        ) : null}

        <div className="ti-cm-field">
          <div className="ti-cm-field-head">
            <h4>{t.resultLabel}</h4>
          </div>
          <p className="ti-cm-note" data-child-result-note="true">
            {p.resultNote}
          </p>
        </div>
      </section>
    );
  }

  return (
    <div
      className="ti-body ti-cm-body"
      data-ti-state={model.scriptState === "failed" ? "failed" : result ? "done" : "pending"}
      data-tool-call-id={record.tool.id}
      data-codemode="true"
    >
      <div className="ti-summary">
        <div className="ti-name" title={record.tool.name}>
          <span>{t.codeModeLabel}</span>
        </div>
        <div className="ti-status">
          <span
            className={
              result && model.scriptState === "failed"
                ? "ti-failed"
                : result && model.scriptState === "done"
                  ? "ti-ok"
                  : ""
            }
            data-ti-status={!result ? "no-result" : model.scriptState}
          >
            {!result ? <CircleDashed size={14} aria-hidden="true" /> : statusIcon}
            {scriptStatus}
          </span>
          <span className="ti-meta">
            {model.childrenKnown ? t.childCountText(model.totalCount) : t.childrenNotRecorded}
          </span>
          {message?.durationMs !== undefined && message.durationMs >= 0 ? (
            <span className="ti-meta">{Math.round(message.durationMs)} ms</span>
          ) : null}
        </div>
        <div className="ti-source">
          <span>
            {t.source} ·{" "}
            {request.owner.kind === "worker"
              ? `${t.workerSource} ${request.owner.workerId} · ${request.owner.ticketId}`
              : t.routerSource}
          </span>
          <code>
            {t.callEntry} m-{record.entryId}
          </code>
          {result ? (
            <code>
              {t.resultEntry} m-{result.entryId}
            </code>
          ) : null}
        </div>
      </div>

      {scriptDetails.scriptErrorFirstLine && model.scriptState !== "done" ? (
        <p className="ti-cm-script-error">{scriptDetails.scriptErrorFirstLine}</p>
      ) : null}
      {record.error ? <ErrorBanner error={record.error} /> : null}

      <div className="ti-cm-tabs" role="tablist" aria-label={t.title} onKeyDown={onTabsKeyDown}>
        {TAB_ORDER.map((id) => {
          const label =
            id === "children"
              ? model.childrenKnown
                ? `${t.childrenTab} ${model.totalCount}`
                : t.childrenTab
              : id === "code"
                ? t.codeTab
                : t.outputTab;
          return (
            <button
              key={id}
              ref={(el) => {
                tabRefs.current[id] = el;
              }}
              type="button"
              role="tab"
              id={`${baseId}-tab-${id}`}
              aria-selected={tab === id}
              aria-controls={`${baseId}-panel-${id}`}
              tabIndex={tab === id ? 0 : -1}
              className="ti-cm-tab"
              data-cm-tab={id}
              onClick={() => setTab(id)}
            >
              {label}
            </button>
          );
        })}
      </div>

      <div
        role="tabpanel"
        id={`${baseId}-panel-${tab}`}
        aria-labelledby={`${baseId}-tab-${tab}`}
        className="ti-cm-panel"
        data-cm-panel={tab}
      >
        {tab === "children" ? (
          !model.childrenKnown ? (
            <div className="ti-cm-empty">
              <p className="ti-empty" data-children-missing="true">
                {t.childrenNotRecorded}
              </p>
            </div>
          ) : model.totalCount === 0 ? (
            <p className="ti-empty" data-children-empty="true">
              {t.zeroChildren}
            </p>
          ) : selectedChild ? (
            childDetail(selectedChild)
          ) : (
            <div className="ti-cm-list-view">
              {childNotFound ? (
                <p className="ti-cm-note" data-child-not-found="true">
                  {t.notFoundChild}
                </p>
              ) : null}
              {issueTotal > 0 ? (
                <div className="ti-cm-filter">
                  <button
                    type="button"
                    className="ti-cm-filter-btn"
                    aria-pressed={!onlyIssues}
                    data-cm-filter="all"
                    onClick={() => setOnlyIssues(false)}
                  >
                    {t.allCount(model.totalCount)}
                  </button>
                  <button
                    type="button"
                    className="ti-cm-filter-btn"
                    aria-pressed={onlyIssues}
                    data-cm-filter="issues"
                    onClick={() => setOnlyIssues(true)}
                  >
                    {t.issueCount(issueTotal)}
                  </button>
                </div>
              ) : null}
              <ul className="ti-cm-child-list">
                {listedChildren.map((child) => (
                  <li
                    key={child.childId}
                    data-child-row={child.childId}
                    data-child-status={child.status}
                  >
                    <ToolLine
                      state={childToolLineState(child.status)}
                      type={child.type}
                      content={codeModeTarget(child, locale)}
                      onClick={() => setSelectedChildId(child.childId)}
                      mono
                    />
                  </li>
                ))}
              </ul>
            </div>
          )
        ) : null}

        {tab === "code" ? (
          model.codeKnown ? (
            <TextSection
              part="code"
              heading={t.codeTab}
              text={model.code}
              terms={terms}
              origin={record}
              record={record}
            />
          ) : (
            <p className="ti-empty">{t.noCode}</p>
          )
        ) : null}

        {tab === "output" ? (
          <div className="ti-cm-output">
            {result && scriptDetails.scriptOutput ? (
              <TextSection
                part="output"
                heading={t.outputTab}
                text={scriptDetails.scriptOutput}
                terms={terms}
                origin={result}
                record={record}
              />
            ) : (
              <p className="ti-empty">{t.noScriptOutput}</p>
            )}
            {result && images.length > 0 ? <ImageGallery images={images} /> : null}
            {scriptDetails.fullOutputPath ? (
              <p className="ti-note">
                {t.fullPath} · <code>{scriptDetails.fullOutputPath}</code>{" "}
                <CopyButton text={scriptDetails.fullOutputPath} label={t.copyFailed} />
              </p>
            ) : null}
            {scriptDetails.scriptDiagnostics.length > 0 ? (
              <section className="ti-cm-diag">
                <h3>{t.diagnosticsLabel}</h3>
                <ul>
                  {Array.from(new Set(scriptDetails.scriptDiagnostics)).map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              </section>
            ) : null}
          </div>
        ) : null}
      </div>

      {footerExtra}
      <div className="ti-footer">
        <Button size="sm" variant="outline" onClick={onClose}>
          {t.close}
        </Button>
        <Button size="sm" variant="solid" onClick={onOpenOriginal} data-ti-open-source="">
          <span>{t.openSource}</span>
          <ArrowRight size={14} aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}
