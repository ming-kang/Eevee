import {
  type ConversationViewPayload,
  type InboxItem,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type ModelChoice,
  type ProjectSummary,
  parseConversationView,
  type QueuedConversationInput,
  type RestoreRouterInputsResponse,
  type TicketSummary as Ticket,
} from "@eevee/protocol";
import {
  ArrowRight,
  ArrowUp,
  ChevronRight,
  Clock,
  File,
  FileText,
  Paperclip,
  Pencil,
  Reply,
  Square,
  Ticket as TicketIcon,
  X,
} from "lucide-react";
import {
  memo,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, compactRouter, invalidateQueryCache, useAction, useQuery } from "./api.ts";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { type BoardSelection, ticketNoticeSelection } from "./board.ts";
import {
  readSendShortcut,
  resolveEnterAction,
  type SendMoment,
  sendGate,
  TOO_LONG_CHARS,
} from "./composer-gates.ts";
import { insertMention, mentionGroups, type Suggestion } from "./composer-mentions.ts";
import {
  joinedRestoredText,
  pendingUserInputs,
  queuedRowText,
  restoreQueuedText,
} from "./composer-queue.ts";
import {
  compactInvocation,
  filterSlashCommands,
  type SlashCommand,
  slashQuery,
} from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import { contextMeterState } from "./context-meter.ts";
import { type TicketNoticeResolver, Transcript, useConversation } from "./conversation.tsx";
import { type Draft, hasDraft, isLongPaste, routerDraftKey, routerDraftMessage } from "./drafts.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { InboxQuestionDock } from "./inbox.tsx";
import { ModelCascader } from "./model-picker.tsx";
import { PanelBoundary } from "./panel-boundary.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { workspaceUrl } from "./preview.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { parseQuoteAnchor, type QuoteAnchor } from "./quote.ts";
import { refreshReadiness } from "./readiness.tsx";
import { RouterTaskStrip } from "./router-tasks.tsx";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { showToast } from "./toast.tsx";
import { asRecord } from "./transcript.ts";
import { useStableLivePhase } from "./transcript-awareness.tsx";
import { ErrorLine } from "./ui.tsx";
import { getDraftStore, useDraft } from "./use-draft.ts";

type Reference = { start: number; end: number; query: string };

function referenceAt(text: string, end: number): Reference | undefined {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, end));
  const query = match?.[1];
  return query === undefined ? undefined : { start: end - query.length - 1, end, query };
}

function encodeFile(file: File): Promise<MessageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(reader.error);
    reader.onload = () => {
      const data = String(reader.result).split(",")[1];
      if (!data) reject(new Error(`${file.name} is empty.`));
      else
        resolve({
          kind: "inline",
          name: file.name,
          mimeType: file.type || "application/octet-stream",
          data,
        });
    };
    reader.readAsDataURL(file);
  });
}

const tokens = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 1 });
const compactTokens = (value: number) => tokens.format(value).toLowerCase();
const utf8Encoder = new TextEncoder();

type ContextUsageProps = {
  provider?: string;
  modelId?: string;
  entries?: ConversationViewPayload["entries"];
  compacting: boolean;
  compactionPolicy?: unknown;
  openMemory: () => void;
};

const ContextUsageMeter = memo(function ContextUsageMeter({
  provider,
  modelId,
  entries,
  compacting,
  compactionPolicy,
  openMemory,
}: ContextUsageProps) {
  const { t } = useI18n();
  const load = useCallback(
    (signal: AbortSignal) =>
      provider ? api.listModels({ provider, signal }) : Promise.resolve({ models: [] }),
    [provider],
  );
  const { data } = useQuery(load, 0, Boolean(provider), {
    cacheKey: provider ? `models:provider:${provider}` : undefined,
    staleTimeMs: 60_000,
  });
  const contextWindow = useMemo(
    () =>
      data?.models.find((item) => item.provider === provider && item.id === modelId)?.contextWindow,
    [data, provider, modelId],
  );
  const used = useMemo(() => {
    if (!entries || !provider || !modelId) return undefined;
    for (let i = entries.length - 1; i >= 0; i--) {
      const models = entries[i]?.model;
      if (!models) continue;
      for (let j = models.length - 1; j >= 0; j--) {
        const message = models[j];
        if (
          message &&
          message.role === "assistant" &&
          message.stopReason !== "error" &&
          message.stopReason !== "aborted" &&
          asRecord(message).provider === provider &&
          asRecord(message).model === modelId
        ) {
          return message.usage?.totalTokens;
        }
      }
    }
    return undefined;
  }, [entries, provider, modelId]);
  if (!provider || !modelId || !contextWindow || used === undefined || used <= 0)
    return compacting ? (
      <span className="context-meter" data-warm="true">
        {t("Compacting")}
      </span>
    ) : null;
  const policy = asRecord(compactionPolicy);
  const state = contextMeterState({
    used,
    contextWindow,
    provider,
    modelId,
    compacting,
    compactionPolicy: {
      ...policy,
      modelOverrides: asRecord(policy.modelOverrides),
    },
  });
  return (
    <ContextMeterButton
      {...state}
      used={used}
      contextWindow={contextWindow}
      compacting={compacting}
      openMemory={openMemory}
    />
  );
});

function ContextMeterButton({
  used,
  contextWindow,
  compacting,
  limit,
  percent,
  warm,
  capped,
  openMemory,
}: ReturnType<typeof contextMeterState> & {
  used: number;
  contextWindow: number;
  compacting: boolean;
  openMemory: () => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover<HTMLElement>(
    "up",
    300,
    180,
    "center",
  );
  const heading = t("Context used {percent}%", { percent });

  return (
    <>
      <button
        type="button"
        className="context-meter"
        ref={trigger}
        data-warm={warm || undefined}
        aria-busy={compacting}
        aria-label={compacting ? t("Compacting") : heading}
        aria-expanded={open}
        aria-controls={open ? id : undefined}
        onClick={() => (open ? close() : setOpen(true))}
      >
        <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none">
          <circle className="context-meter-track" cx="7" cy="7" r="5.5" strokeWidth="2" />
          {percent > 0 && (
            <circle
              cx="7"
              cy="7"
              r="5.5"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
              transform="rotate(-90 7 7)"
              pathLength="100"
              strokeDasharray={`${percent} 100`}
            />
          )}
        </svg>
        <span>{compacting ? t("Compacting") : `${percent}%`}</span>
      </button>
      {open && (
        <section
          id={id}
          className="picker-surface picker-popover context-meter-popover"
          data-warm={warm || undefined}
          popover="manual"
          ref={popover}
          style={position}
          aria-label={t("Context usage")}
        >
          <div className="flex items-baseline justify-between gap-2">
            <strong>{heading}</strong>
            <span className="text-muted whitespace-nowrap">
              {compactTokens(used)} / {compactTokens(limit)}
            </span>
          </div>
          <div className="context-meter-bar" aria-hidden="true">
            <div style={{ width: `${Math.min(100, (used / limit) * 100)}%` }} />
          </div>
          {capped && (
            <div className="text-xs text-muted">
              {t("Model window {window} · Auto-compact at {limit}", {
                window: compactTokens(contextWindow),
                limit: compactTokens(limit),
              })}
            </div>
          )}
          <button
            type="button"
            className="button context-memory-link"
            onClick={() => {
              close(true);
              openMemory();
            }}
          >
            {t("Open Memory Forest")}
          </button>
        </section>
      )}
    </>
  );
}

const starters = [
  { label: "Explore the workspace", prompt: "Give me a quick tour of this workspace." },
  {
    label: "Review open tickets",
    prompt: "Summarize the open tickets and suggest what to tackle next.",
  },
  {
    label: "Plan next steps",
    prompt: "Help me make a short plan for the next steps in this project.",
  },
] as const;

function WelcomeEmptySurface({
  title,
  icon,
  onStart,
}: {
  title: string;
  icon?: string;
  onStart: (prompt: string) => void;
}) {
  const { t } = useI18n();
  return (
    <section className="router-welcome" aria-label={t("Start a conversation")}>
      <ProjectAvatar icon={icon} />
      <h2>{title}</h2>
      <div>
        {starters.map(({ label, prompt }) => (
          <button key={label} type="button" className="button" onClick={() => onStart(t(prompt))}>
            {t(label)}
          </button>
        ))}
      </div>
    </section>
  );
}

const categoryIcons = { ticket: TicketIcon, file: File };

const loadAvailableModels = (signal: AbortSignal) => api.listModels({ available: true, signal });

const RouterModelPicker = memo(function RouterModelPicker({
  model,
  readiness,
  openModels,
}: {
  model?: ModelChoice;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
}) {
  const { t } = useI18n();
  const { data } = useQuery(loadAvailableModels, 0, true, {
    cacheKey: "models:available",
    staleTimeMs: 30_000,
  });
  const { data: settings } = useQuery(api.getSettings, 0, true, {
    cacheKey: "settings",
    staleTimeMs: 30_000,
  });
  const action = useAction();
  if (!data?.models.length) {
    return (
      <button
        type="button"
        className="composer-hint"
        title={readiness && t(readiness.summary)}
        onClick={() => openModels(readiness?.section ?? "providers")}
      >
        <span className="attention-dot" aria-hidden="true" />
        {t("Set up model")}
      </button>
    );
  }
  return (
    <ModelCascader
      models={data.models}
      value={settings?.models?.router ?? model ?? null}
      placement="up"
      manage={() => openModels("providers")}
      disabled={action.busy}
      onChange={(router) =>
        void action.run(async () => {
          try {
            await api.patchSettings({ models: { router } });
            invalidateQueryCache("settings");
            refreshReadiness();
          } catch (error) {
            showToast(
              "Could not set model",
              error instanceof Error ? error.message : String(error),
            );
          }
        })
      }
    />
  );
});

const Composer = memo(function Composer({
  projectId,
  tickets,
  queued,
  queueBusy,
  onWithdrawQueued,
  model,
  entries,
  compacting,
  compactionPolicy,
  hidden,
  quoteRequest,
  textarea,
  stop,
  stopping,
  readiness,
  openModels,
  openQuoteAnchor,
  openMemory,
}: {
  projectId: string;
  tickets: Ticket[];
  queued: readonly QueuedConversationInput[];
  queueBusy: boolean;
  onWithdrawQueued: (id: number) => Promise<RestoreRouterInputsResponse["restored"] | undefined>;
  model?: ModelChoice;
  entries?: ConversationViewPayload["entries"];
  compacting: boolean;
  compactionPolicy?: unknown;
  hidden: boolean;
  quoteRequest?: { text: string };
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  stop?: () => void;
  stopping: boolean;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  openMemory: () => void;
}) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = useDraft(routerDraftKey(projectId));
  const handledQuote = useRef(quoteRequest);
  useLayoutEffect(() => {
    if (!quoteRequest || hidden || busy || handledQuote.current === quoteRequest) return;
    handledQuote.current = quoteRequest;
    const excerpt = quoteRequest.text.trim();
    if (!excerpt) return;
    store.change((current) => ({
      ...current,
      quote: { text: excerpt },
    }));
    textarea.current?.focus();
  }, [quoteRequest, store, busy, hidden, textarea]);
  const { text, attachments, quote: replyQuote } = draft;
  const replyParts = replyQuote ? parseQuoteAnchor(replyQuote.text) : undefined;
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node) return;
    node.style.height = "auto";
    node.style.height = text ? `${Math.min(node.scrollHeight, 224)}px` : "";
  }, [text, textarea]);
  const [reference, setReference] = useState<Reference>();
  const [slash, setSlash] = useState<string>();
  const [active, setActive] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const dragDepth = useRef(0);
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
  const [queueOpen, setQueueOpen] = useState(true);
  const [editing, setEditing] = useState(false);
  const [detached, setDetached] = useState<Draft[]>([]);
  const stash = useRef<Draft | undefined>(undefined);
  const files = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLFieldSetElement>(null);
  const [compositionGuard] = useState(() => createCompositionGuard());
  const slashId = useId();
  const picker = useAction();
  const slashOpen = slash !== undefined;
  const [focused, setFocused] = useState(false);
  useEscapeLayer(
    !hidden && focused && Boolean(reference || slashOpen || (replyQuote && !text.trim())),
    () => {
      if (reference || slashOpen) {
        setReference(undefined);
        setSlash(undefined);
      } else {
        store.change(({ quote: _, ...rest }) => rest);
      }
    },
  );
  const loadSlash = useCallback(
    async (signal: AbortSignal) => {
      const [skills, templates] = await Promise.allSettled([
        api.skills(projectId).list(signal),
        api.listPromptTemplates(projectId, signal),
      ]);
      return [
        ...(templates.status === "fulfilled"
          ? templates.value.templates.map((template) => ({
              ...template,
              token: `/${template.name}`,
            }))
          : []),
        ...(skills.status === "fulfilled"
          ? skills.value.skills
              .filter((skill) => skill.effectiveMode !== "disabled")
              .map(({ name, description }) => ({ token: `/skill:${name}`, description }))
          : []),
      ];
    },
    [projectId],
  );
  const slashData = useQuery(loadSlash, 0, slashOpen);
  const commands =
    slash === undefined
      ? []
      : filterSlashCommands(
          [
            {
              token: "/compact",
              description: t("Compact conversation"),
              argumentHint: t("[focus]"),
            },
            ...(slashData.data ?? []),
          ],
          slash,
        );
  const query = reference?.query;
  const load = useCallback(
    async (signal: AbortSignal) =>
      query === undefined
        ? undefined
        : { query, ...(await api.listProjectFiles(projectId, { q: query, limit: 12, signal })) },
    [projectId, query],
  );
  const matches = useQuery(load, 0, query !== undefined);
  const groups = reference
    ? mentionGroups(
        reference.query,
        tickets,
        matches.data?.query === query ? (matches.data?.files ?? []) : [],
      )
    : [];
  const suggestions = groups.flatMap((group) => group.items);
  const count = slashOpen ? commands.length : suggestions.length;
  const selected = Math.min(active, count - 1);
  const { data: availableModels } = useQuery(loadAvailableModels, 0, true, {
    cacheKey: "models:available",
    staleTimeMs: 30_000,
  });
  const [gateFlash, setGateFlash] = useState<string>();
  const gateFlashTimer = useRef<number>(undefined);
  useEffect(() => () => window.clearTimeout(gateFlashTimer.current), []);
  function flashGate(tip?: LocaleKey) {
    if (!tip) return;
    setGateFlash(t(tip));
    window.clearTimeout(gateFlashTimer.current);
    gateFlashTimer.current = window.setTimeout(() => setGateFlash(undefined), 2000);
  }
  function buildMoment(): SendMoment {
    const info = model
      ? availableModels?.models.find(
          (item) => item.provider === model.provider && item.id === model.modelId,
        )
      : undefined;
    return {
      hasDraft: hasDraft(draft),
      hasAttachments: attachments.length > 0,
      hasImageAttachment: attachments.some(
        (item) => item.kind !== "paste" && item.mimeType?.startsWith("image/"),
      ),
      submitting: busy,
      attaching: picker.busy,
      blocksRouter: readiness?.blocksRouter ?? false,
      blockReason: readiness?.summary,
      compactWithAttachments: attachments.length > 0 && compactInvocation(text) !== undefined,
      textTooLong: text.length >= TOO_LONG_CHARS,
      attachmentsFull: attachments.length >= MAX_MESSAGE_ATTACHMENTS,
      modelSupportsImages: info?.input ? info.input.includes("image") : true,
    };
  }
  const gate = sendGate(buildMoment());
  const hintTip = gate.gate?.severity === "hint" && gate.gate ? t(gate.gate.tip) : undefined;
  useLayoutEffect(() => {
    if (selected >= 0) {
      popup.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
    }
  }, [selected]);

  function insertSlash(command: SlashCommand) {
    if (busy || picker.busy) return;
    const text = `${command.token} `;
    store.change((current) => ({ ...current, text }));
    setSlash(undefined);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(text.length, text.length);
    });
  }

  function insert(item: Suggestion) {
    if (!reference || picker.busy || busy) return;
    const file = item.kind === "file" ? item.file : undefined;
    if (
      file &&
      (attachments.length >= MAX_MESSAGE_ATTACHMENTS || file.size > MAX_ATTACHMENT_BYTES)
    ) {
      void picker.run(async () => {
        throw new Error(
          file.size > MAX_ATTACHMENT_BYTES
            ? t("{name} exceeds 4 MiB.", { name: file.name })
            : t("Remove an attachment before adding another file."),
        );
      });
      return;
    }
    const inserted = insertMention(text, reference, item);
    store.change((current) => ({
      text: inserted.text,
      attachments: file
        ? [
            ...current.attachments,
            {
              kind: "workspace",
              workspace: file.workspace,
              path: file.path,
              name: file.name,
              mimeType: file.mimeType,
            },
          ]
        : current.attachments,
    }));
    setReference(undefined);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(inserted.cursor, inserted.cursor);
    });
  }

  function addFiles(chosen: File[]) {
    if (busy || picker.busy || !chosen.length) return;
    void picker.run(async () => {
      if (chosen.length + attachments.length > MAX_MESSAGE_ATTACHMENTS)
        throw new Error(t("Attach up to four files."));
      const oversized = chosen.find((file) => file.size > MAX_ATTACHMENT_BYTES);
      if (oversized) throw new Error(t("{name} exceeds 4 MiB.", { name: oversized.name }));
      const encoded = await Promise.all(chosen.map(encodeFile));
      store.change((current) => ({
        ...current,
        attachments: [...current.attachments, ...encoded],
      }));
    });
  }

  function restoreStash() {
    const saved = stash.current;
    stash.current = undefined;
    setEditing(false);
    if (saved) store.change(() => saved);
  }

  async function editQueued(id: number) {
    if (busy || queueBusy || stash.current) return;
    const restored = await onWithdrawQueued(id);
    if (!restored?.length) return;
    stash.current = store.snapshot().draft;
    setEditing(true);
    setReference(undefined);
    setSlash(undefined);
    store.change((current) => ({ ...current, text: joinedRestoredText(restored) }));
    textarea.current?.focus();
  }

  async function discardQueued(id: number) {
    if (busy || queueBusy) return;
    await onWithdrawQueued(id);
  }

  function cancelEdit() {
    const current = store.snapshot().draft;
    if (hasDraft(current)) setDetached((rows) => [...rows, current]);
    restoreStash();
    textarea.current?.focus();
  }

  function editDetached(index: number) {
    if (busy || stash.current) return;
    const row = detached[index];
    if (!row) return;
    stash.current = store.snapshot().draft;
    setEditing(true);
    setDetached((rows) => rows.filter((_, i) => i !== index));
    setReference(undefined);
    setSlash(undefined);
    store.change(() => row);
    textarea.current?.focus();
  }

  function sendDetached(index: number) {
    const row = detached[index];
    if (!row || busy || queueBusy) return;
    void picker.run(async () => {
      await api.sendRouterMessage(projectId, routerDraftMessage(row));
      setDetached((rows) => rows.filter((_, i) => i !== index));
    });
  }

  function send() {
    if (stopping) return;
    const activeGate = sendGate(buildMoment());
    if (activeGate.sendDisabled) {
      flashGate(activeGate.gate?.tip);
      return;
    }
    if (busy || picker.busy) return;
    setReference(undefined);
    setSlash(undefined);
    const sent = store.send(async (submitted) => {
      const effective =
        submitted.text.length >= TOO_LONG_CHARS &&
        submitted.attachments.length < MAX_MESSAGE_ATTACHMENTS &&
        !compactInvocation(submitted.text)
          ? {
              ...submitted,
              text: "",
              attachments: [
                ...submitted.attachments,
                { kind: "paste" as const, name: t("Pasted text"), text: submitted.text },
              ],
            }
          : submitted;
      const compact = compactInvocation(effective.text);
      if (!compact) return api.sendRouterMessage(projectId, routerDraftMessage(effective));
      if (effective.attachments.length) throw new Error(t("Remove attachments before compacting."));
      const result = await compactRouter(projectId, compact);
      if (result.reason) {
        showToast("Compaction: {message}", result.reason);
      } else {
        showToast(result.compacted === false ? "Nothing to compact yet" : "Compaction started");
      }
      return result;
    });
    void sent.then(() => {
      const snapshot = store.snapshot();
      if (stash.current && !snapshot.error && !hasDraft(snapshot.draft)) restoreStash();
    });
  }

  return (
    <form
      className="composer"
      onSubmit={(event) => {
        event.preventDefault();
        send();
      }}
    >
      {(queued.length > 0 || detached.length > 0 || editing) && (
        <section className="composer-queue queue-tray" aria-label={t("Pending messages")}>
          <button
            type="button"
            className="queue-tray-toggle"
            aria-expanded={queueOpen}
            onClick={() => setQueueOpen((open) => !open)}
          >
            <ChevronRight className={queueOpen ? "rotate-90" : undefined} aria-hidden="true" />
            <Clock aria-hidden="true" />
            <span>{t("{count} queued messages", { count: queued.length + detached.length })}</span>
          </button>
          {queueOpen && (
            <ul>
              {queued.map((input) => {
                const label = queuedRowText(input, t("Attachment"));
                return (
                  <li key={input.id}>
                    <span className="queue-tray-text" title={label}>
                      {label}
                    </span>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Edit queued message")}
                      title={t("Edit queued message")}
                      disabled={busy || queueBusy || editing}
                      onClick={() => void editQueued(input.id)}
                    >
                      <Pencil />
                    </button>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Remove queued message")}
                      title={t("Remove queued message")}
                      disabled={busy || queueBusy}
                      onClick={() => void discardQueued(input.id)}
                    >
                      <X />
                    </button>
                  </li>
                );
              })}
              {detached.map((row, index) => {
                const label = queuedRowText(row, t("Attachment"));
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: detached rows are plain drafts without ids.
                  <li key={`detached:${index}`}>
                    <span className="queue-tray-text" title={label}>
                      {label}
                    </span>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Send message")}
                      title={t("Send message")}
                      disabled={busy || queueBusy}
                      onClick={() => sendDetached(index)}
                    >
                      <ArrowUp />
                    </button>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Edit queued message")}
                      title={t("Edit queued message")}
                      disabled={busy || queueBusy || editing}
                      onClick={() => editDetached(index)}
                    >
                      <Pencil />
                    </button>
                    <button
                      type="button"
                      className="icon queue-tray-action"
                      aria-label={t("Dismiss")}
                      title={t("Dismiss")}
                      disabled={busy || queueBusy}
                      onClick={() => setDetached((rows) => rows.filter((_, i) => i !== index))}
                    >
                      <X />
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
          {editing && (
            <div className="queue-editing">
              <span>{t("Editing queued message")}</span>
              <button type="button" className="button" disabled={busy} onClick={cancelEdit}>
                {t("Cancel edit")}
              </button>
            </div>
          )}
        </section>
      )}
      <fieldset
        className="composer-box"
        aria-label={t("Router composer")}
        data-drag-over={dragOver || undefined}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          dragDepth.current += 1;
          if (!busy) setDragOver(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = busy || picker.busy ? "none" : "copy";
        }}
        onDragLeave={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (!dragDepth.current) setDragOver(false);
        }}
        onDrop={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          dragDepth.current = 0;
          setDragOver(false);
          addFiles(Array.from(event.dataTransfer.files));
        }}
      >
        {dragOver && (
          <span className="composer-drop-label">
            <Paperclip /> {t("Drop to attach")}
          </span>
        )}
        {suggestions.length > 0 && (
          <fieldset className="suggestions" aria-label={t("References")} ref={popup}>
            {groups.map(({ label, kind, items }) => {
              if (!items.length) return null;
              const Icon = categoryIcons[kind];
              return (
                <section className="suggestion-group" aria-label={t(label)} key={kind}>
                  <h2>
                    <Icon /> {t(label)}
                  </h2>
                  {items.map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      className="row"
                      aria-current={item === suggestions[selected]}
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => insert(item)}
                    >
                      <span className="truncate">{item.label}</span>
                    </button>
                  ))}
                </section>
              );
            })}
          </fieldset>
        )}
        {commands.length > 0 && (
          <fieldset
            className="suggestions"
            aria-label={t("Slash commands")}
            ref={popup}
            id={slashId}
          >
            {commands.map((command, index) => (
              <button
                className="row slash-command"
                type="button"
                key={command.token}
                aria-current={index === selected}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => insertSlash(command)}
              >
                <span className="truncate">
                  {command.token}
                  {command.argumentHint && <small> {command.argumentHint}</small>}
                </span>
                <small className="truncate">{command.description}</small>
              </button>
            ))}
          </fieldset>
        )}
        {replyQuote && (
          <div className="composer-reply" role="note" aria-label={t("Replying to")}>
            <Reply aria-hidden="true" />
            <div className="composer-reply-body">
              <span className="composer-reply-label">
                {replyParts?.anchor ? (
                  <QuoteAnchorLabel anchor={replyParts.anchor} open={openQuoteAnchor} />
                ) : replyQuote.label ? (
                  `${t("Replying to")} · ${replyQuote.label}`
                ) : (
                  t("Replying to")
                )}
              </span>
              {(!replyParts?.anchor || replyParts.excerpt) && (
                <span
                  className="composer-reply-text"
                  title={replyParts?.anchor ? replyParts.excerpt : replyQuote.text}
                >
                  {replyParts?.anchor ? replyParts.excerpt : replyQuote.text}
                </span>
              )}
            </div>
            <button
              type="button"
              className="composer-reply-dismiss"
              aria-label={t("Dismiss reply")}
              title={t("Dismiss reply")}
              disabled={busy}
              onClick={() => store.change(({ quote: _, ...rest }) => rest)}
            >
              <X />
            </button>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="attachments">
            {attachments.map((attachment, index) => {
              const name = attachment.name ?? t("Attachment");
              const content: AttachmentPreviewContent | undefined =
                attachment.kind === "paste"
                  ? { name, text: attachment.text }
                  : attachment.kind === "inline"
                    ? imagePreview(attachment.mimeType, attachment.data, name)
                    : attachment.mimeType?.startsWith("image/")
                      ? { name, src: workspaceUrl(projectId, attachment) }
                      : undefined;
              return (
                // biome-ignore lint/suspicious/noArrayIndexKey: identical attachments can be added more than once.
                <span className="attachment" key={`${index}:${name}`}>
                  {content ? (
                    <button
                      className="attachment-open"
                      type="button"
                      aria-label={t("Preview {name}", { name })}
                      onClick={() => setPreview(content)}
                    >
                      {content.src ? <img src={content.src} alt="" /> : <FileText />}
                      <span className="truncate">
                        {name}
                        {attachment.kind === "paste" &&
                          ` · ${(utf8Encoder.encode(attachment.text).length / 1_000).toFixed(1)} KB`}
                      </span>
                    </button>
                  ) : (
                    <span className="truncate">{name}</span>
                  )}
                  <button
                    className="attachment-remove"
                    type="button"
                    disabled={picker.busy || busy}
                    aria-label={t("Remove {name}", { name })}
                    onClick={() =>
                      store.change((current) => ({
                        ...current,
                        attachments: current.attachments.filter((_, i) => i !== index),
                      }))
                    }
                  >
                    <X />
                  </button>
                </span>
              );
            })}
          </div>
        )}
        <textarea
          ref={textarea}
          id="routerMessage"
          name="routerMessage"
          rows={1}
          aria-label={t("Message Router")}
          aria-controls={commands.length ? slashId : undefined}
          placeholder={t("Message Router…")}
          value={text}
          readOnly={busy}
          onChange={(event) => {
            const next = event.target.value;
            store.change((current) => ({ ...current, text: next }));
            const query = slashQuery(next, event.target.selectionStart);
            setSlash(query);
            setReference(
              query === undefined ? referenceAt(next, event.target.selectionStart) : undefined,
            );
            setActive(0);
          }}
          onPaste={(event) => {
            if (busy) return;
            const images = Array.from(event.clipboardData.files).filter((file) =>
              file.type.startsWith("image/"),
            );
            if (images.length) {
              event.preventDefault();
              addFiles(images);
              setReference(undefined);
              setSlash(undefined);
              return;
            }
            const pasted = event.clipboardData.getData("text/plain");
            if (!isLongPaste(pasted)) return;
            event.preventDefault();
            setReference(undefined);
            setSlash(undefined);
            if (picker.busy) return;
            if (attachments.length >= MAX_MESSAGE_ATTACHMENTS) {
              void picker.run(async () => {
                throw new Error(t("Remove an attachment before pasting long text."));
              });
              return;
            }
            store.change((current) => ({
              ...current,
              attachments: [
                ...current.attachments,
                { kind: "paste", name: t("Pasted text"), text: pasted },
              ],
            }));
          }}
          onSelect={(event) => {
            if (reference) setReference(referenceAt(text, event.currentTarget.selectionStart));
            if (slashOpen && event.currentTarget.selectionStart !== text.length)
              setSlash(undefined);
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => {
            setFocused(false);
            setReference(undefined);
            setSlash(undefined);
          }}
          onCompositionEnd={() => compositionGuard.markCompositionEnd()}
          onKeyDown={(event) => {
            if (compositionGuard.swallowKeyDown(event.key)) {
              event.preventDefault();
              return;
            }
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setActive((selected + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
              return;
            }
            if (event.key === "Tab" && !event.shiftKey) {
              const command = commands[selected];
              const item = suggestions[selected];
              if (command) {
                event.preventDefault();
                insertSlash(command);
              } else if (item) {
                event.preventDefault();
                insert(item);
              }
              return;
            }
            if (event.key === "Enter") {
              const command = commands[selected];
              const item = suggestions[selected];
              if (command) {
                event.preventDefault();
                insertSlash(command);
              } else if (item) {
                event.preventDefault();
                insert(item);
              } else if (
                resolveEnterAction({
                  shift: event.shiftKey,
                  mod: event.metaKey || event.ctrlKey,
                  pref: readSendShortcut(),
                  coarsePointer: window.matchMedia("(pointer: coarse)").matches,
                }) === "send"
              ) {
                event.preventDefault();
                send();
              }
            }
          }}
        />
        <div className="composer-footer">
          <input
            ref={files}
            id="routerAttachments"
            name="routerAttachments"
            type="file"
            hidden
            multiple
            onChange={(event) => {
              const chosen = Array.from(event.currentTarget.files ?? []);
              event.currentTarget.value = "";
              addFiles(chosen);
            }}
          />
          <button
            type="button"
            className="icon"
            aria-label={t("Attach files")}
            disabled={picker.busy || busy}
            onClick={() => files.current?.click()}
          >
            <Paperclip />
          </button>
          <RouterModelPicker model={model} readiness={readiness} openModels={openModels} />
          <div className="composer-actions">
            <ContextUsageMeter
              provider={model?.provider}
              modelId={model?.modelId}
              entries={entries}
              compacting={compacting}
              compactionPolicy={compactionPolicy}
              openMemory={openMemory}
            />
            {stop && (
              <button
                type="button"
                className="icon stop-router"
                aria-label={t("Stop Router")}
                title={t("Stop")}
                disabled={stopping || busy}
                onClick={stop}
              >
                <Square />
              </button>
            )}
            <span
              className="send-gate-wrap"
              onPointerDownCapture={() => {
                if (gate.sendDisabled) flashGate(gate.gate?.tip);
              }}
            >
              <button
                type="submit"
                className="primary icon send-router"
                aria-label={t("Send message")}
                title={gate.sendDisabled && gate.gate ? t(gate.gate.tip) : t("Send message")}
                disabled={picker.busy || busy || stopping || gate.sendDisabled}
              >
                <ArrowUp />
              </button>
            </span>
          </div>
        </div>
      </fieldset>
      {(gateFlash || hintTip || (!text && !attachments.length && !replyQuote)) && (
        <p className="composer-tips" role={gateFlash ? "status" : undefined}>
          {gateFlash ?? hintTip ?? t("Type / for commands, @ to reference tickets and files")}
        </p>
      )}
      <ErrorLine
        message={error || picker.error || storageError || (reference ? matches.error : undefined)}
      />
      {preview && <AttachmentPreview content={preview} close={() => setPreview(undefined)} />}
    </form>
  );
});

export type RouterReadiness = {
  summary: LocaleKey;
  blocksRouter: boolean;
  section?: "models" | "providers";
};

export const Router = memo(function Router({
  project,
  enabled = true,
  projectIcon,
  tickets,
  openBoardItem,
  running,
  failed,
  pendingInbox,
  questionItem,
  openInbox,
  quote,
  quoteRequest,
  openQuoteAnchor,
  hidden,
  activity,
  readiness,
  openModels,
  openMemory,
  connectionError,
  start,
  end,
}: {
  project: ProjectSummary;
  enabled?: boolean;
  projectIcon?: string;
  tickets: Ticket[];
  openBoardItem: (selection: BoardSelection) => void;
  running: boolean;
  failed: boolean;
  pendingInbox: number;
  questionItem?: InboxItem;
  openInbox: () => void;
  quote: (text: string) => void;
  quoteRequest?: { text: string };
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  hidden: boolean;
  activity?: ReactNode;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  openMemory: () => void;
  connectionError?: string;
  start?: ReactNode;
  end?: ReactNode;
}) {
  const { t } = useI18n();
  const projectId = project.id;
  const draftKey = routerDraftKey(projectId);
  const connect = useCallback(
    (signal: AbortSignal) => api.streamRouter(projectId, { signal }),
    [projectId],
  );
  const { view, error } = useConversation(connect, enabled);
  const { run, busy, error: actionError } = useAction();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const parsed = parseConversationView(view);
  const queued = useMemo(() => pendingUserInputs(parsed.queuedInputs), [parsed.queuedInputs]);
  const stablePhase = useStableLivePhase(parsed.live);
  const presence =
    parsed.live.busy && parsed.live.retryAt === undefined ? t(stablePhase) : undefined;
  const restore = useCallback(
    (request: () => Promise<RestoreRouterInputsResponse>) => {
      const store = getDraftStore(draftKey);
      if (store.snapshot().busy) return;
      void run(async () => {
        const { restored } = await request();
        if (restored.length) {
          store.change((current) => ({
            ...current,
            text: restoreQueuedText(current.text, restored),
          }));
          textarea.current?.focus();
        }
      });
    },
    [run, draftKey],
  );
  const [queueBusy, setQueueBusy] = useState(false);
  const withdrawQueuedInput = useCallback(
    async (id: number) => {
      if (getDraftStore(draftKey).snapshot().busy) return undefined;
      setQueueBusy(true);
      try {
        const { restored } = await api.withdrawRouterInput(projectId, id);
        return restored;
      } catch (withdrawError) {
        showToast(
          "Action failed: {message}",
          withdrawError instanceof Error ? withdrawError.message : String(withdrawError),
        );
        return undefined;
      } finally {
        setQueueBusy(false);
      }
    },
    [draftKey, projectId],
  );
  const stopRouter = useCallback(
    () => restore(() => api.stopRouter(projectId)),
    [restore, projectId],
  );
  const liveBusy = parsed.live.busy;
  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (hidden || !enabled || event.repeat || event.isComposing) return;
      if (document.querySelector("dialog[open]")) return;
      if (!(event.metaKey || event.ctrlKey) || !event.shiftKey || event.key !== "Backspace") return;
      if (!running && !liveBusy) return;
      event.preventDefault();
      stopRouter();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [hidden, enabled, running, liveBusy, stopRouter]);
  const retryAction = useMemo(
    () => ({
      busy: busy || running || parsed.live.busy,
      run: () => {
        if (busy || running || parsed.live.busy) return;
        void run(async () => {
          await api.retryRouter(projectId);
        });
      },
    }),
    [busy, running, parsed.live.busy, run, projectId],
  );
  const [taskFocus, setTaskFocus] = useState<{ taskId: string; at: number }>();
  const openRouterTask = useCallback(
    (taskId: string) => setTaskFocus({ taskId, at: Date.now() }),
    [],
  );
  const workerNotice = useMemo<TicketNoticeResolver>(
    () => ({
      labelFor: (ticketId: string) =>
        ticketNoticeSelection(ticketId, tickets) ? t("Open ticket") : undefined,
      open: (ticketId: string) => {
        const selection = ticketNoticeSelection(ticketId, tickets);
        if (selection) openBoardItem(selection);
      },
    }),
    [tickets, t, openBoardItem],
  );
  const loadEarlier = useCallback(
    async (before: number) => {
      const result = await api.listRouterEntries(projectId, {
        maxEntryId: before - 1,
        order: "descending",
        limit: 60,
      });
      return { entries: [...result.entries].reverse() };
    },
    [projectId],
  );
  const startFromWelcome = useCallback(
    (prompt: string) => {
      getDraftStore(draftKey).change((current) => ({
        ...current,
        text: current.text ? `${current.text}\n\n${prompt}` : prompt,
      }));
      textarea.current?.focus();
    },
    [draftKey],
  );
  const emptySurface = useMemo(
    () => (
      <WelcomeEmptySurface title={project.title} icon={projectIcon} onStart={startFromWelcome} />
    ),
    [project.title, projectIcon, startFromWelcome],
  );
  return (
    <section className="pane router" hidden={hidden} aria-label={t("Router")}>
      <header className="bar router-bar">
        <div className="header-lead">
          {start}
          <div className="router-contact">
            <ProjectAvatar icon={projectIcon} />
            <div className="router-contact-info">
              <h1 className="truncate">{project.title}</h1>
              {presence && (
                <span className="router-presence" role="status">
                  <span className="ev-dot" aria-hidden="true" />
                  {presence}
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="header-actions">
          {activity}
          {end}
        </div>
      </header>
      <ErrorLine message={actionError || error || connectionError} />
      {pendingInbox > 0 && !questionItem && (
        <button className="pending-inbox" type="button" onClick={openInbox}>
          <span className="attention-dot" aria-hidden="true" />
          <span className="truncate">{t("{count} pending in Inbox", { count: pendingInbox })}</span>
          <ArrowRight className="pinned-bar-arrow" />
        </button>
      )}
      <PanelBoundary resetKeys={[projectId, view?.conversation.id]}>
        <Transcript
          key={view?.conversation.id}
          projectId={projectId}
          view={view}
          hidden={hidden}
          mode="chat"
          quote={quote}
          openQuoteAnchor={openQuoteAnchor}
          retry={enabled && failed ? retryAction : undefined}
          retryTurn={enabled && !failed && !running && !queued.length ? retryAction : undefined}
          workerNotice={workerNotice}
          onOpenTask={openRouterTask}
          empty={emptySurface}
          loadEarlier={loadEarlier}
        />
      </PanelBoundary>
      <div className="composer-dock" data-has-messages={!!view?.entries.length || !!queued.length}>
        <RouterTaskStrip key={projectId} projectId={projectId} focus={taskFocus} />
        {questionItem && (
          <InboxQuestionDock
            projectId={projectId}
            item={questionItem}
            moreCount={Math.max(0, pendingInbox - 1)}
            openInbox={openInbox}
          />
        )}
        <Composer
          projectId={projectId}
          tickets={tickets}
          queued={queued}
          queueBusy={queueBusy}
          onWithdrawQueued={withdrawQueuedInput}
          hidden={hidden}
          quoteRequest={quoteRequest}
          textarea={textarea}
          model={parsed.agent.model}
          entries={view?.entries}
          compacting={parsed.live.compacting}
          compactionPolicy={asRecord(view?.docs?.["pi.agent"]).compaction}
          stopping={busy}
          readiness={readiness}
          openModels={openModels}
          openMemory={openMemory}
          openQuoteAnchor={openQuoteAnchor}
          stop={running ? stopRouter : undefined}
        />
      </div>
    </section>
  );
});
