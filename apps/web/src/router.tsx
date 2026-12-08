import {
  type ConversationViewPayload,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type Note,
  type ProjectSummary,
  parseConversationView,
  type RestoreRouterInputsResponse,
  type Ticket,
  type Worker,
} from "@eevee/protocol";
import {
  ArrowRight,
  ArrowUp,
  File,
  FileText,
  Paperclip,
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
import { api, invalidateQueryCache, useAction, useQuery } from "./api.ts";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { type BoardSelection, workerNoticeSelection } from "./board.ts";
import { mentionGroups, type Suggestion } from "./composer-mentions.ts";
import { pendingUserInputs, restoreQueuedText } from "./composer-queue.ts";
import {
  compactInvocation,
  filterSlashCommands,
  type SlashCommand,
  slashQuery,
} from "./composer-slash.ts";
import { contextMeterState } from "./context-meter.ts";
import { Transcript, useConversation, type WorkerNoticeResolver } from "./conversation.tsx";
import { hasDraft, isLongPaste, routerDraftKey, routerDraftMessage } from "./drafts.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { ModelCascader } from "./model-picker.tsx";
import { usePickerPopover } from "./picker-popover.ts";
import { workspaceUrl } from "./preview.ts";
import { ProjectAvatar } from "./project-avatar.tsx";
import { parseQuoteAnchor, type QuoteAnchor } from "./quote.ts";
import { refreshReadiness } from "./readiness.tsx";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { showToast } from "./toast.tsx";
import { asRecord } from "./transcript.ts";
import { livePhaseLabel } from "./transcript-awareness.tsx";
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

const ContextUsageMeter = memo(function ContextUsageMeter({
  view,
}: {
  view?: ConversationViewPayload;
}) {
  const { t } = useI18n();
  const {
    agent: { model },
    live,
  } = parseConversationView(view);
  const provider = model?.provider;
  const modelId = model?.modelId;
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
  const entries = view?.entries;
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
  if (!model || !contextWindow || used === undefined || used <= 0)
    return live.compacting ? (
      <span className="context-meter" data-warm="true">
        {t("Compacting")}
      </span>
    ) : null;
  const policy = asRecord(asRecord(view?.docs?.["pi.agent"]).compaction);
  const state = contextMeterState({
    used,
    contextWindow,
    provider: model.provider,
    modelId: model.modelId,
    compacting: live.compacting,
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
      compacting={live.compacting}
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
}: ReturnType<typeof contextMeterState> & {
  used: number;
  contextWindow: number;
  compacting: boolean;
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

  useLayoutEffect(() => {
    if (!open) return;
    function dismiss(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      event.preventDefault();
      setOpen(false);
      trigger.current?.focus({ preventScroll: true });
    }
    document.addEventListener("keydown", dismiss);
    return () => document.removeEventListener("keydown", dismiss);
  }, [open, setOpen, trigger]);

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
        {compacting ? t("Compacting") : `${percent}%`}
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

const categoryIcons = { note: FileText, ticket: TicketIcon, file: File };

const loadAvailableModels = (signal: AbortSignal) => api.listModels({ available: true, signal });

const RouterModelPicker = memo(function RouterModelPicker({
  view,
  readiness,
  openModels,
  settingsOpen,
}: {
  view?: ConversationViewPayload;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  settingsOpen: boolean;
}) {
  const { t } = useI18n();
  const wasOpen = useRef(settingsOpen);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (wasOpen.current && !settingsOpen) setRevision((current) => current + 1);
    wasOpen.current = settingsOpen;
  }, [settingsOpen]);
  const { data } = useQuery(loadAvailableModels, revision, true, {
    cacheKey: "models:available",
    staleTimeMs: 30_000,
  });
  const { data: settings } = useQuery(api.getSettings, revision, true, {
    cacheKey: "settings",
    staleTimeMs: 30_000,
  });
  const [saved, setSaved] = useState<typeof settings>();
  const action = useAction();
  useLayoutEffect(() => {
    if (settingsOpen) setSaved(undefined);
  }, [settingsOpen]);
  const agent = parseConversationView(view).agent;
  const active = agent.model && {
    ...agent.model,
    ...(agent.thinkingLevel ? { thinkingLevel: agent.thinkingLevel } : {}),
  };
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
      value={(saved ?? settings)?.models?.router ?? active ?? null}
      placement="up"
      manage={() => openModels("providers")}
      disabled={action.busy}
      onChange={(router) =>
        void action.run(async () => {
          try {
            setSaved(await api.patchSettings({ models: { router } }));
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
  notes,
  tickets,
  view,
  hidden,
  quoteRequest,
  textarea,
  stop,
  stopping,
  readiness,
  openModels,
  settingsOpen,
  openQuoteAnchor,
}: {
  projectId: string;
  notes: Note[];
  tickets: Ticket[];
  view?: ConversationViewPayload;
  hidden: boolean;
  quoteRequest?: { text: string };
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  stop?: () => void;
  stopping: boolean;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  settingsOpen: boolean;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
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
  const files = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLFieldSetElement>(null);
  const slashId = useId();
  const picker = useAction();
  const slashOpen = slash !== undefined;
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
        notes,
        tickets,
        matches.data?.query === query ? (matches.data?.files ?? []) : [],
      )
    : [];
  const suggestions = groups.flatMap((group) => group.items);
  const count = slashOpen ? commands.length : suggestions.length;
  const selected = Math.min(active, count - 1);
  const sendable = hasDraft(draft);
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
    store.change((current) => ({
      text: `${text.slice(0, reference.start) + item.token} ${text.slice(reference.end)}`,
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
    const cursor = reference.start + item.token.length + 1;
    setReference(undefined);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(cursor, cursor);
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

  function send() {
    if (picker.busy || !sendable || busy || stopping) return;
    if (readiness?.blocksRouter) {
      showToast(readiness.summary);
      return;
    }
    setReference(undefined);
    setSlash(undefined);
    void store.send((submitted) => {
      const compact = compactInvocation(submitted.text);
      if (!compact) return api.sendRouterMessage(projectId, routerDraftMessage(submitted));
      if (submitted.attachments.length) throw new Error(t("Remove attachments before compacting."));
      return api.compactRouter(projectId, compact);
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
          onBlur={() => {
            setReference(undefined);
            setSlash(undefined);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            if (event.key === "Escape" && (reference || slashOpen)) {
              event.preventDefault();
              setReference(undefined);
              setSlash(undefined);
              return;
            }
            if (event.key === "Escape" && replyQuote && !text.trim()) {
              event.preventDefault();
              store.change(({ quote: _, ...rest }) => rest);
              return;
            }
            if (count && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
              event.preventDefault();
              setActive((selected + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
              return;
            }
            if (!event.shiftKey && (event.key === "Enter" || event.key === "Tab")) {
              const command = commands[selected];
              const item = suggestions[selected];
              if (command) {
                event.preventDefault();
                insertSlash(command);
              } else if (item) {
                event.preventDefault();
                insert(item);
              } else if (event.key === "Enter") {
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
          <RouterModelPicker
            view={view}
            readiness={readiness}
            openModels={openModels}
            settingsOpen={settingsOpen}
          />
          <div className="composer-actions">
            <ContextUsageMeter view={view} />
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
            <button
              type="submit"
              className="primary icon send-router"
              aria-label={t("Send message")}
              title={t("Send message")}
              disabled={picker.busy || busy || stopping || !sendable}
            >
              <ArrowUp />
            </button>
          </div>
        </div>
      </fieldset>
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
  projectIcon,
  notes,
  tickets,
  workers,
  openBoardItem,
  running,
  failed,
  pendingInbox,
  openInbox,
  quote,
  quoteRequest,
  openQuoteAnchor,
  hidden,
  activity,
  readiness,
  openModels,
  settingsOpen,
  start,
  end,
}: {
  project: ProjectSummary;
  projectIcon?: string;
  notes: Note[];
  tickets: Ticket[];
  workers: Worker[];
  openBoardItem: (selection: BoardSelection) => void;
  running: boolean;
  failed: boolean;
  pendingInbox: number;
  openInbox: () => void;
  quote: (text: string) => void;
  quoteRequest?: { text: string };
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  hidden: boolean;
  activity?: ReactNode;
  readiness?: RouterReadiness;
  openModels: (section: "models" | "providers") => void;
  settingsOpen: boolean;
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
  const { view, error } = useConversation(connect);
  const action = useAction();
  const textarea = useRef<HTMLTextAreaElement>(null);
  const parsed = parseConversationView(view);
  const queued = useMemo(() => pendingUserInputs(parsed.queuedInputs), [parsed.queuedInputs]);
  const presence =
    parsed.live.busy && parsed.live.retryAt === undefined
      ? t(livePhaseLabel(parsed.live))
      : undefined;
  const restore = useCallback(
    (run: () => Promise<RestoreRouterInputsResponse>) => {
      const store = getDraftStore(draftKey);
      if (store.snapshot().busy) return;
      void action.run(async () => {
        const { restored } = await run();
        if (restored.length) {
          store.change((current) => ({
            ...current,
            text: restoreQueuedText(current.text, restored),
          }));
          textarea.current?.focus();
        }
      });
    },
    [action, draftKey],
  );
  const withdrawQueued = useCallback(
    (id: number) => restore(() => api.withdrawRouterInput(projectId, id)),
    [restore, projectId],
  );
  const stopRouter = useCallback(
    () => restore(() => api.stopRouter(projectId)),
    [restore, projectId],
  );
  const retryConfig = useMemo(
    () =>
      failed
        ? {
            busy: action.busy,
            run: () =>
              void action.run(async () => {
                await api.retryRouter(projectId);
              }),
          }
        : undefined,
    [failed, action, projectId],
  );
  const workerNotice = useMemo<WorkerNoticeResolver>(
    () => ({
      labelFor: (workerId: string) => {
        const selection = workerNoticeSelection(workerId, tickets, workers);
        return selection
          ? t(selection.kind === "ticket" ? "Open ticket" : "Open worker")
          : undefined;
      },
      open: (workerId: string) => {
        const selection = workerNoticeSelection(workerId, tickets, workers);
        if (selection) openBoardItem(selection);
      },
    }),
    [tickets, workers, t, openBoardItem],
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
      <ErrorLine message={action.error || error} />
      {pendingInbox > 0 && (
        <button className="pending-inbox" type="button" onClick={openInbox}>
          <span className="attention-dot" aria-hidden="true" />
          <span className="truncate">{t("{count} pending in Inbox", { count: pendingInbox })}</span>
          <ArrowRight className="pinned-bar-arrow" />
        </button>
      )}
      <Transcript
        key={view?.conversation.id}
        projectId={projectId}
        view={view}
        hidden={hidden}
        mode="chat"
        queued={queued}
        withdrawing={action.busy}
        onWithdrawQueued={withdrawQueued}
        quote={quote}
        openQuoteAnchor={openQuoteAnchor}
        retry={retryConfig}
        workerNotice={workerNotice}
        empty={emptySurface}
        loadEarlier={loadEarlier}
      />
      <div className="composer-dock" data-has-messages={!!view?.entries.length || !!queued.length}>
        <Composer
          projectId={projectId}
          notes={notes}
          tickets={tickets}
          hidden={hidden}
          quoteRequest={quoteRequest}
          textarea={textarea}
          view={view}
          stopping={action.busy}
          readiness={readiness}
          openModels={openModels}
          settingsOpen={settingsOpen}
          openQuoteAnchor={openQuoteAnchor}
          stop={running ? stopRouter : undefined}
        />
      </div>
    </section>
  );
});
