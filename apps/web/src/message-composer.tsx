import {
  type CompactConversationRequest,
  type CompactConversationResponse,
  type ConversationViewPayload,
  type InputMode,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type ModelChoice,
  parseConversationView,
  type SendMessageRequest,
  type TicketSummary,
} from "@eevee/protocol";
import {
  ArrowUp,
  Clock,
  File,
  FileText,
  Paperclip,
  Plus,
  Reply,
  Ticket as TicketIcon,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { api, useAction, useQuery } from "./api.ts";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import {
  readSendShortcut,
  resolveEnterAction,
  type SendMoment,
  sendGate,
  TOO_LONG_CHARS,
} from "./composer-gates.ts";
import { insertMention, mentionGroups, type Suggestion } from "./composer-mentions.ts";
import {
  compactInvocation,
  filterSlashCommands,
  type SlashCommand,
  slashQuery,
} from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import { ContextUsageMeter } from "./context-usage.tsx";
import { draftMessage, hasDraft, isLongPaste } from "./drafts.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { workspaceUrl } from "./preview.ts";
import { parseQuoteAnchor, type QuoteAnchor } from "./quote.ts";
import { QuoteAnchorLabel } from "./selection-quote.tsx";
import { showToast } from "./toast.tsx";
import { asRecord } from "./transcript.ts";
import { ErrorLine } from "./ui.tsx";
import type { useDraft } from "./use-draft.ts";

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

const utf8Encoder = new TextEncoder();

const categoryIcons = { ticket: TicketIcon, file: File };

export const loadAvailableModels = (signal: AbortSignal) =>
  api.listModels({ available: true, signal });

type ComposerTarget = {
  name: "router" | "ticket";
  group: LocaleKey;
  label: LocaleKey;
  placeholder: LocaleKey;
  sendLabel: LocaleKey;
  send(input: SendMessageRequest): Promise<unknown>;
  compact?: (input: CompactConversationRequest) => Promise<CompactConversationResponse>;
};

function DraftAttachments({
  input,
  locked,
  projectId,
}: {
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  projectId: string;
}) {
  const { t } = useI18n();
  const {
    draft: { attachments },
    store,
  } = input;
  const [preview, setPreview] = useState<AttachmentPreviewContent>();
  return (
    <>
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
                  disabled={locked}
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
      {preview && <AttachmentPreview content={preview} close={() => setPreview(undefined)} />}
    </>
  );
}

export function MessageComposer({
  projectId,
  target,
  input,
  textarea,
  view,
  fallbackModel,
  tickets = [],
  hidden,
  disabled,
  blockReason,
  actions,
  children,
  openQuoteAnchor,
  onSent,
}: {
  projectId: string;
  target: ComposerTarget;
  input: ReturnType<typeof useDraft>;
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  view?: ConversationViewPayload;
  fallbackModel?: ModelChoice;
  tickets?: readonly TicketSummary[];
  hidden: boolean;
  disabled?: boolean;
  blockReason?: LocaleKey;
  actions?: ReactNode;
  children?: ReactNode;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  onSent?: () => void;
}) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = input;
  const { agent, live } = parseConversationView(view);
  const model = agent.model ?? fallbackModel;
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
            ...(target.compact
              ? [
                  {
                    token: "/compact",
                    description: t("Compact conversation"),
                    argumentHint: t("[focus]"),
                  },
                ]
              : []),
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
      hasImageAttachment: attachments.some(
        (item) => item.kind !== "paste" && item.mimeType?.startsWith("image/"),
      ),
      submitting: busy,
      attaching: picker.busy,
      blockReason,
      compactWithAttachments: attachments.length > 0 && compactInvocation(text) !== undefined,
      textTooLong: text.length >= TOO_LONG_CHARS,
      attachmentsFull: attachments.length >= MAX_MESSAGE_ATTACHMENTS,
      modelSupportsImages: info?.input ? info.input.includes("image") : true,
    };
  }
  const gate = sendGate(buildMoment());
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
      ...current,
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

  const canFollowUp = live.busy && hasDraft(draft) && !compactInvocation(text);

  function send(mode: InputMode = "steer") {
    if (disabled) return;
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
      if (!compact) return target.send(draftMessage(effective));
      if (effective.attachments.length) throw new Error(t("Remove attachments before compacting."));
      if (!target.compact) throw new Error(t("Nothing to compact yet"));
      const result = await target.compact(compact);
      if (result.reason) showToast("Compaction: {message}", result.reason);
      else showToast(result.compacted === false ? "Nothing to compact yet" : "Compaction started");
      return result;
    }, mode);
    void sent.then(() => {
      const snapshot = store.snapshot();
      if (!snapshot.error && !hasDraft(snapshot.draft)) onSent?.();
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
      {children}
      <fieldset
        className="composer-box"
        aria-label={t(target.group)}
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
        <DraftAttachments input={input} locked={picker.busy || busy} projectId={projectId} />
        <ErrorLine
          message={error || picker.error || storageError || (reference ? matches.error : undefined)}
        />
        <div className="composer-row">
          <input
            ref={files}
            id={`${target.name}Attachments`}
            name={`${target.name}Attachments`}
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
            className="icon composer-attach"
            aria-label={t("Attach files")}
            title={t("Attach files")}
            disabled={picker.busy || busy}
            onClick={() => files.current?.click()}
          >
            <Plus />
          </button>
          <textarea
            ref={textarea}
            id={`${target.name}Message`}
            name={`${target.name}Message`}
            rows={1}
            aria-label={t(target.label)}
            aria-controls={commands.length ? slashId : undefined}
            placeholder={t(target.placeholder)}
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
              const tab = event.key === "Tab" && !event.shiftKey;
              if (!tab && event.key !== "Enter") return;
              const command = commands[selected];
              const item = suggestions[selected];
              if (command || item) {
                event.preventDefault();
                if (command) insertSlash(command);
                else if (item) insert(item);
                return;
              }
              if (tab) return;
              const action = resolveEnterAction({
                shift: event.shiftKey,
                alt: event.altKey,
                canFollowUp,
                mod: event.metaKey || event.ctrlKey,
                pref: readSendShortcut(),
                coarsePointer: window.matchMedia("(pointer: coarse)").matches,
              });
              if (action === "newline") return;
              event.preventDefault();
              send(action === "followUp" ? "followUp" : "steer");
            }}
          />
          <div className="composer-actions">
            <ContextUsageMeter
              provider={model?.provider}
              modelId={model?.modelId}
              entries={view?.entries}
              compacting={live.compacting}
              compactionPolicy={asRecord(view?.docs?.["pi.agent"]).compaction}
            />
            {actions}
            {canFollowUp && (
              <button
                type="button"
                className="icon queue-follow-up"
                aria-keyshortcuts="Alt+Enter"
                aria-label={t("Send after this turn")}
                title={`${t("Send after this turn")} (Alt+Enter)`}
                disabled={picker.busy || busy || disabled || gate.sendDisabled}
                onClick={() => send("followUp")}
              >
                <Clock />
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
                className="primary icon composer-send"
                aria-label={t(target.sendLabel)}
                title={gate.sendDisabled && gate.gate ? t(gate.gate.tip) : t(target.sendLabel)}
                disabled={picker.busy || busy || disabled || gate.sendDisabled}
              >
                <ArrowUp />
              </button>
              {gateFlash && (
                <span className="send-gate-tip" role="status">
                  {gateFlash}
                </span>
              )}
            </span>
          </div>
        </div>
      </fieldset>
    </form>
  );
}
