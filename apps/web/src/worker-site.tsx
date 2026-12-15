import type { ModelChoice, ModelProfilesDocument, Ticket, TicketWorker } from "@eevee/protocol";
import { ArrowLeft } from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { api } from "./api.ts";
import { type BoardSelection, TICKET_STATUS_LABELS } from "./board.ts";
import { Transcript, useConversation } from "./conversation.tsx";
import { useI18n } from "./i18n.tsx";
import { Markdown } from "./markdown.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import type { TimelineTarget } from "./project-events-core.ts";
import { AcceptedWork } from "./ticket-acceptance.tsx";
import { TicketComposer } from "./ticket-composer.tsx";
import { TicketResultDetails } from "./ticket-results.tsx";
import { earlierSpecVersion } from "./ticket-results-core.ts";
import { TicketTimeline } from "./ticket-timeline.tsx";
import { AssistantFooter } from "./transcript-work.tsx";
import { ErrorLine } from "./ui.tsx";
import {
  selectedTicketWorker,
  type TicketRecipient,
  ticketWorkerReport,
  workerSendBlock,
} from "./worker-targets.ts";
import { RunTasks } from "./worker-tasks.tsx";

type RunView = "report" | "run" | "timeline";
type ResultFocus = BoardSelection["resultFocus"];
type RunFocus = ResultFocus | TimelineTarget;
type PendingChange = (busy: boolean) => void;

const RUN_VIEW_LABELS = { report: "Report", run: "Run", timeline: "Timeline" } as const;

type OverviewResult = Ticket["report"] | Ticket["acceptance"];

function useRunView(report: OverviewResult, allowRun: boolean, focus?: RunFocus) {
  const [choice, setChoice] = useState<{ view: RunView; focus?: RunFocus }>();
  const navigation = choice?.focus === focus ? undefined : focus;
  const linkedResult = navigation && "run" in navigation ? navigation.run : undefined;
  const chosenView = navigation ? (linkedResult === undefined ? "run" : "timeline") : choice?.view;
  const fallback = report ? "report" : allowRun ? "run" : "timeline";
  const runView: RunView =
    chosenView === "report" && !report
      ? fallback
      : chosenView === "run" && !allowRun
        ? "timeline"
        : (chosenView ?? fallback);
  const setRunView = (view: RunView) => setChoice({ view, focus });
  return { linkedResult, runView, setRunView };
}

function RunViewTabs({
  report,
  allowRun,
  runView,
  setRunView,
  label,
}: {
  report?: OverviewResult;
  allowRun: boolean;
  runView: RunView;
  setRunView: (view: RunView) => void;
  label: string;
}) {
  const { t } = useI18n();
  const options = [
    ...(report ? (["report"] as const) : []),
    ...(allowRun ? (["run"] as const) : []),
    "timeline" as const,
  ];
  return (
    <nav className="worker-views" aria-label={label}>
      {options.map((option) => (
        <button
          key={option}
          type="button"
          className="tab"
          aria-pressed={runView === option}
          onClick={() => setRunView(option)}
        >
          {t(
            option === "report" && report && "runs" in report
              ? "Delivery"
              : RUN_VIEW_LABELS[option],
          )}
        </button>
      ))}
    </nav>
  );
}

function CurrentReport({
  ticket,
  report,
  quote,
}: {
  ticket: Ticket;
  report: NonNullable<Ticket["report"]>;
  quote: (text: string) => void;
}) {
  const { t } = useI18n();
  const earlier = earlierSpecVersion(report.specVersion, ticket.specVersion);
  const author =
    ticket.workers.length > 1
      ? ticket.workers.find((w) => w.conversationId === report.entryRef.conversationId)
      : undefined;
  return (
    <div className="worker-report scroll">
      {author && (
        <p className="mb-2 truncate text-xs text-subtle">
          {t("Run {run}", { run: author.n })} · {author.assignment}
        </p>
      )}
      {earlier !== undefined && (
        <p className="requirements-note">
          {t("Based on earlier requirements (v{version})", { version: earlier })}
        </p>
      )}
      <Markdown source={report.text} />
      <AssistantFooter text={report.text} quote={quote} />
    </div>
  );
}

function LinkedResult({
  projectId,
  ticketId,
  run,
  back,
  currentSpecVersion,
}: {
  projectId: string;
  ticketId: string;
  run: number;
  back: () => void;
  currentSpecVersion: number;
}) {
  const { t } = useI18n();
  return (
    <div className="ticket-timeline scroll" key={run}>
      <button type="button" className="transcript-action timeline-earlier" onClick={back}>
        <ArrowLeft /> {t("Back to timeline")}
      </button>
      <TicketResultDetails
        projectId={projectId}
        ticketId={ticketId}
        run={run}
        currentSpecVersion={currentSpecVersion}
      />
    </div>
  );
}

function WorkerTargetSelect({
  ticket,
  recipient,
  disabled,
  onChange,
}: {
  ticket: Ticket;
  recipient: TicketRecipient;
  disabled: boolean;
  onChange: (recipient: TicketRecipient) => void;
}) {
  const { t } = useI18n();
  const value = recipient.kind === "worker" ? `worker:${recipient.conversationId}` : recipient.kind;
  const selectedMissing =
    recipient.kind === "worker" && !selectedTicketWorker(ticket.workers, recipient);
  return (
    <label className="worker-target-picker">
      <span>{t("Send to")}</span>
      <select
        aria-label={t("Send to")}
        value={value}
        disabled={disabled}
        onChange={(event) => {
          const next = event.target.value;
          if (next === "router" || next === "new") onChange({ kind: next });
          else if (next.startsWith("worker:"))
            onChange({ kind: "worker", conversationId: Number(next.slice(7)) });
        }}
      >
        <option value="router">{t("Router (Ticket)")}</option>
        {ticket.workers.map((worker) => (
          <option key={worker.conversationId} value={`worker:${worker.conversationId}`}>
            {worker.assignment} · #{worker.conversationId} ·{" "}
            {t(TICKET_STATUS_LABELS[worker.status])}
          </option>
        ))}
        {selectedMissing && recipient.kind === "worker" && (
          <option value={`worker:${recipient.conversationId}`}>
            {t("Unavailable Worker")} · #{recipient.conversationId}
          </option>
        )}
        <option value="new" disabled={!!workerSendBlock(ticket, { kind: "new" })}>
          {t("New Worker")}
        </option>
      </select>
    </label>
  );
}

function WorkerSite({
  projectId,
  ticket,
  worker,
  profiles,
  defaultWorkerModel,
  resultFocus,
  quote,
  hidden,
  inactive,
  timelineFocus,
  onPendingChange,
  onOpenWorker,
}: {
  projectId: string;
  ticket: Ticket;
  worker: TicketWorker;
  profiles?: ModelProfilesDocument;
  defaultWorkerModel?: ModelChoice;
  resultFocus?: ResultFocus;
  quote: (text: string) => void;
  hidden: boolean;
  inactive: boolean;
  timelineFocus?: TimelineTarget;
  onPendingChange: PendingChange;
  onOpenWorker: (conversationId: number, target: TimelineTarget) => void;
}) {
  const { t } = useI18n();
  const report = ticketWorkerReport(ticket, worker.conversationId);
  const { linkedResult, runView, setRunView } = useRunView(
    report,
    true,
    resultFocus ?? timelineFocus,
  );
  const conversationId = worker.conversationId;
  const connect = useCallback(
    (signal: AbortSignal) => api.streamTicketRun(projectId, ticket.id, conversationId, { signal }),
    [projectId, ticket.id, conversationId],
  );
  const enabled = !hidden && !inactive;
  const { view, error } = useConversation(connect, enabled);
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listTicketRunEntries(projectId, ticket.id, conversationId, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse() };
    },
    [projectId, ticket.id, conversationId],
  );
  const owner = useMemo(
    () => ({ kind: "ticket" as const, ticketId: ticket.id, conversationId }),
    [ticket.id, conversationId],
  );
  const profile = profiles?.profiles.find(
    (item) => item.id.toLowerCase() === worker.profile?.toLowerCase(),
  );
  const openTimeline = (target: TimelineTarget) => onOpenWorker(target.conversationId, target);
  return (
    <section
      className="worker-site pane"
      aria-label={`${t("Worker")}: ${worker.assignment}`}
      hidden={hidden}
      inert={hidden}
    >
      <PanelBoundary resetKeys={[projectId, ticket.id, conversationId]}>
        <div className="pane worker-execution">
          <ErrorLine message={error || worker.failure?.detail || worker.failure?.reason} />
          <RunTasks
            projectId={projectId}
            owner={owner}
            focusTask={timelineFocus?.kind === "task" ? timelineFocus : undefined}
            enabled={enabled}
          />
          <RunViewTabs
            report={report}
            allowRun
            runView={runView}
            setRunView={setRunView}
            label={`${t("Run views")}: ${worker.assignment}`}
          />
          {runView === "report" && report ? (
            <CurrentReport ticket={ticket} report={report} quote={quote} />
          ) : linkedResult !== undefined ? (
            <LinkedResult
              projectId={projectId}
              ticketId={ticket.id}
              run={linkedResult}
              back={() => setRunView("timeline")}
              currentSpecVersion={ticket.specVersion}
            />
          ) : runView === "timeline" ? (
            <TicketTimeline
              key={`${projectId}:${ticket.id}`}
              projectId={projectId}
              ticket={ticket}
              open={openTimeline}
            />
          ) : (
            <Transcript
              key={view?.conversation.id ?? conversationId}
              projectId={projectId}
              view={view}
              hidden={hidden || inactive}
              quote={quote}
              empty={t("No run messages yet.")}
              loadEarlier={loadEarlier}
              onOpenTask={(taskId) => openTimeline({ kind: "task", taskId, conversationId })}
            />
          )}
        </div>
      </PanelBoundary>
      {!hidden && (
        <TicketComposer
          projectId={projectId}
          ticket={ticket}
          recipient={{ kind: "worker", conversationId }}
          view={view}
          inactive={inactive}
          fallbackModel={worker.model ?? profile?.model ?? defaultWorkerModel}
          onPendingChange={onPendingChange}
          onSent={() => setRunView("run")}
        />
      )}
    </section>
  );
}

function TicketOverview({
  projectId,
  ticket,
  resultFocus,
  quote,
  onOpenWorker,
}: {
  projectId: string;
  ticket: Ticket;
  resultFocus?: ResultFocus;
  quote: (text: string) => void;
  onOpenWorker: (conversationId: number, target: TimelineTarget) => void;
}) {
  const { t } = useI18n();
  const report = ticket.status === "done" ? ticket.acceptance : ticket.report;
  const { linkedResult, runView, setRunView } = useRunView(report, false, resultFocus);
  if (!ticket.workers.length && !report && linkedResult === undefined) return null;
  return (
    <div className="pane worker-execution">
      <RunViewTabs
        report={report}
        allowRun={false}
        runView={runView}
        setRunView={setRunView}
        label={t("Run views")}
      />
      {runView === "report" && report ? (
        "runs" in report ? (
          <div className="worker-report scroll">
            <AcceptedWork
              key={report.revision}
              projectId={projectId}
              ticket={ticket}
              record={report}
              overview
            />
          </div>
        ) : (
          <CurrentReport ticket={ticket} report={report} quote={quote} />
        )
      ) : linkedResult !== undefined ? (
        <LinkedResult
          projectId={projectId}
          ticketId={ticket.id}
          run={linkedResult}
          back={() => setRunView("timeline")}
          currentSpecVersion={ticket.specVersion}
        />
      ) : (
        <TicketTimeline
          key={`${projectId}:${ticket.id}`}
          projectId={projectId}
          ticket={ticket}
          open={(target) => onOpenWorker(target.conversationId, target)}
        />
      )}
    </div>
  );
}

export function TicketSession({
  projectId,
  ticket,
  recipient,
  onRecipientChange,
  profiles,
  defaultWorkerModel,
  defaultRouterModel,
  resultFocus,
  quote,
  inactive,
}: {
  projectId: string;
  ticket: Ticket;
  recipient: TicketRecipient;
  onRecipientChange: (recipient: TicketRecipient) => void;
  profiles?: ModelProfilesDocument;
  defaultWorkerModel?: ModelChoice;
  defaultRouterModel?: ModelChoice;
  resultFocus?: ResultFocus;
  quote: (text: string) => void;
  inactive: boolean;
}) {
  const [visited, setVisited] = useState<number[]>([]);
  const [operationsBusy, onPendingChange] = useState(false);
  const [timelineFocus, setTimelineFocus] = useState<TimelineTarget>();
  const recipientRef = useRef(recipient);
  recipientRef.current = recipient;
  const selectedWorker = selectedTicketWorker(ticket.workers, recipient);
  const openWorker = useCallback(
    (conversationId: number, target?: TimelineTarget) => {
      setVisited((current) =>
        current.includes(conversationId) ? current : [...current, conversationId],
      );
      setTimelineFocus(target);
      onRecipientChange({ kind: "worker", conversationId });
    },
    [onRecipientChange],
  );
  const selectRecipient = (next: TicketRecipient) => {
    if (operationsBusy) return;
    if (next.kind === "worker") openWorker(next.conversationId);
    else {
      setTimelineFocus(undefined);
      onRecipientChange(next);
    }
  };
  const newProfile = profiles?.profiles.find(
    (profile) => profile.id.toLowerCase() === ticket.profile?.toLowerCase(),
  );
  return (
    <>
      <WorkerTargetSelect
        ticket={ticket}
        recipient={recipient}
        disabled={operationsBusy}
        onChange={selectRecipient}
      />
      {visited.map((conversationId) => {
        const worker = ticket.workers.find((item) => item.conversationId === conversationId);
        if (!worker) return null;
        return (
          <WorkerSite
            key={conversationId}
            projectId={projectId}
            ticket={ticket}
            worker={worker}
            profiles={profiles}
            defaultWorkerModel={defaultWorkerModel}
            resultFocus={selectedWorker === worker ? resultFocus : undefined}
            quote={quote}
            hidden={recipient.kind !== "worker" || recipient.conversationId !== conversationId}
            inactive={inactive}
            timelineFocus={
              timelineFocus?.conversationId === conversationId ? timelineFocus : undefined
            }
            onPendingChange={onPendingChange}
            onOpenWorker={openWorker}
          />
        );
      })}
      {recipient.kind !== "worker" && (
        <TicketOverview
          projectId={projectId}
          ticket={ticket}
          resultFocus={resultFocus}
          quote={quote}
          onOpenWorker={openWorker}
        />
      )}
      {!selectedWorker && (
        <TicketComposer
          key={recipient.kind}
          projectId={projectId}
          ticket={ticket}
          recipient={recipient}
          inactive={inactive}
          fallbackModel={
            recipient.kind === "router"
              ? defaultRouterModel
              : (newProfile?.model ?? defaultWorkerModel)
          }
          onPendingChange={onPendingChange}
          onCreated={(conversationId) => {
            if (recipientRef.current.kind === "new") openWorker(conversationId);
          }}
        />
      )}
    </>
  );
}
