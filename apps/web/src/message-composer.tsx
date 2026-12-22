import {
  type CompactConversationRequest,
  type ConversationViewPayload,
  type InputMode,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type MessageAttachment,
  type ParsedConversationAgent,
  type ProjectId,
  type TicketSummary,
} from "@eevee/protocol";
import {
  ArrowUp,
  AtSign,
  Clock,
  File,
  FileText,
  Paperclip,
  SquareSlash,
  Ticket as TicketIcon,
  X,
} from "lucide-react";
import {
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { quoteWebLinks } from "./address.ts";
import { DraftAnnotations } from "./annotations.tsx";
import { api, useAction, useModelCatalog, useQuery } from "./api.ts";
import {
  AttachmentPreview,
  type AttachmentPreviewContent,
  imagePreview,
} from "./attachment-preview.tsx";
import { readSendShortcut, resolveEnterAction, sendGate } from "./composer-gates.ts";
import {
  insertMention,
  mentionGroups,
  type Reference,
  referenceAt,
  type Suggestion,
  startMention,
} from "./composer-mentions.ts";
import { filterSlashCommands, type SlashCommand, slashQuery } from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import { ContextUsageMeter } from "./context-usage.tsx";
import { draftMessage, isLongPaste } from "./drafts.ts";
import { ProblemError, problemText } from "./error-messages.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { workspaceUrl } from "./preview.ts";
import { ProblemDetails } from "./problem-details.tsx";
import type { QuoteAnchor } from "./quote.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { showToast } from "./toast.tsx";
import { ErrorLine } from "./ui.tsx";
import type { useDraft } from "./use-draft.ts";

const COMPACTION_SKIPPED = {
  too_short: "There is too little conversation to compact.",
  failed: "Couldn’t compact the context. Try again.",
  stopped: "Compaction was stopped.",
} as const satisfies Record<string, LocaleKey>;

export async function compactRouter(projectId: ProjectId, request?: CompactConversationRequest) {
  const result = await api.compactRouter(projectId, request);
  if (result.compacted) showToast("Context compacted");
  else showToast(COMPACTION_SKIPPED[result.reason]);
}

function encodeFile(file: File): Promise<MessageAttachment> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    const fail = (text: LocaleKey) =>
      reject(new ProblemError({ text, params: { name: file.name } }));
    reader.onerror = () => fail("“{name}” couldn’t be read. Attach it again.");
    reader.onload = () => {
      const data = String(reader.result).split(",")[1];
      if (!data) fail("“{name}” is empty.");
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

export type ComposerContext = {
  projectId: ProjectId;
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  tickets: readonly TicketSummary[];
  hidden: boolean;
  readiness?: ReadinessNotice;
  openModels: (section: "models" | "providers", provider?: string) => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  agent: ParsedConversationAgent;
  entries?: ConversationViewPayload["entries"];
  liveBusy: boolean;
  compacting: boolean;
};

function DraftAttachments({
  input,
  locked,
  projectId,
}: {
  input: ReturnType<typeof useDraft>;
  locked: boolean;
  projectId: ProjectId;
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
  input,
  textarea,
  agent,
  entries,
  liveBusy,
  compacting,
  tickets,
  hidden,
  disabled,
  readiness,
  openModels,
  actions,
  children,
  openQuoteAnchor,
}: ComposerContext & {
  input: ReturnType<typeof useDraft>;
  disabled: boolean;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = input;
  const locked = busy || disabled;
  const { text, attachments } = draft;
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || CSS.supports("field-sizing", "content")) return;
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
  const suggestionsId = useId();
  const picker = useAction();
  const slashOpen = slash !== undefined;
  const [focused, setFocused] = useState(false);
  useEscapeLayer(!hidden && !locked && focused && Boolean(reference || slashOpen), () => {
    setReference(undefined);
    setSlash(undefined);
  });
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
  const rich = useRichMarkdown();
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
  const showReferences = !!reference && (suggestions.length > 0 || !matches.error);
  const count = slashOpen ? commands.length : suggestions.length;
  const selected = Math.min(active, count - 1);
  const { model } = agent;
  const { data: catalog } = useModelCatalog(readiness ? undefined : model);
  const currentModel = useMemo(
    () =>
      model &&
      catalog?.models.find((item) => item.provider === model.provider && item.id === model.modelId),
    [catalog, model],
  );
  const gate = sendGate(draft, {
    readiness,
    model: currentModel,
    attaching: picker.busy,
  });
  const sendDisabled = locked || gate.kind === "empty" || gate.kind === "blocked";
  const canFollowUp = liveBusy && gate.kind === "message" && !draft.requestId;
  const noticeId = useId();
  const section = gate.kind === "blocked" ? gate.section : undefined;
  useLayoutEffect(() => {
    if (selected >= 0) {
      popup.current?.querySelector("[aria-current=true]")?.scrollIntoView({ block: "nearest" });
    }
  }, [selected]);

  function focusAt(cursor: number) {
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(cursor, cursor);
    });
  }

  function updateText(text: string, cursor: number) {
    store.change((current) => ({ ...current, text }));
    const command = slashQuery(text, cursor);
    setSlash(command);
    setReference(command === undefined ? referenceAt(text, cursor) : undefined);
    setActive(0);
  }

  function startReference() {
    const next = startMention(text, textarea.current?.selectionStart ?? text.length);
    updateText(next.text, next.cursor);
    focusAt(next.cursor);
  }

  function insertSlash(command: SlashCommand) {
    if (locked || picker.busy) return;
    const text = `${command.token} `;
    store.change((current) => ({ ...current, text }));
    setSlash(undefined);
    focusAt(text.length);
  }

  function insert(item: Suggestion) {
    if (!reference || picker.busy || locked) return;
    const file = item.kind === "file" ? item.file : undefined;
    if (
      file &&
      (attachments.length >= MAX_MESSAGE_ATTACHMENTS || file.size > MAX_ATTACHMENT_BYTES)
    ) {
      void picker.run(async () => {
        throw new ProblemError(
          file.size > MAX_ATTACHMENT_BYTES
            ? { text: "{name} exceeds 4 MiB.", params: { name: file.name } }
            : { text: "Remove an attachment before adding another file." },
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
    focusAt(inserted.cursor);
  }

  function addFiles(chosen: File[]) {
    if (locked || picker.busy || !chosen.length) return;
    void picker.run(async () => {
      if (chosen.length + attachments.length > MAX_MESSAGE_ATTACHMENTS)
        throw new ProblemError({ text: "Attach up to four files." });
      const oversized = chosen.find((file) => file.size > MAX_ATTACHMENT_BYTES);
      if (oversized)
        throw new ProblemError({
          text: "{name} exceeds 4 MiB.",
          params: { name: oversized.name },
        });
      const encoded = await Promise.all(chosen.map(encodeFile));
      store.change((current) => ({
        ...current,
        attachments: [...current.attachments, ...encoded],
      }));
    });
  }

  function send(mode: InputMode = "steer") {
    if (sendDisabled) return;
    setReference(undefined);
    setSlash(undefined);
    void store.send(async (submitted) => {
      if (gate.kind === "compact") return compactRouter(projectId, gate.request);
      return api.sendRouterMessage(projectId, draftMessage(submitted));
    }, mode);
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
        aria-label={t("Router composer")}
        data-drag-over={dragOver || undefined}
        onDragEnter={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          dragDepth.current += 1;
          if (!locked) setDragOver(true);
        }}
        onDragOver={(event) => {
          if (!event.dataTransfer.types.includes("Files")) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = locked || picker.busy ? "none" : "copy";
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
        {showReferences && (
          <fieldset
            className="suggestions"
            aria-label={t("References")}
            ref={popup}
            id={suggestionsId}
          >
            {!suggestions.length && (
              <p className="px-3 py-2 text-xs text-muted" role="status">
                {t(matches.data?.query === query ? "No matching files or tickets." : "Loading…")}
              </p>
            )}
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
            id={suggestionsId}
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
        <DraftAnnotations input={input} locked={locked} open={openQuoteAnchor} />
        <DraftAttachments input={input} locked={picker.busy || locked} projectId={projectId} />
        {gate.kind === "blocked" ? (
          <div className="composer-notice" role="status" id={noticeId}>
            <span>{t(gate.summary)}</span>
            {section && (
              <button
                type="button"
                className="button"
                aria-haspopup="dialog"
                onClick={() => {
                  textarea.current?.focus({ preventScroll: true });
                  openModels(section, gate.provider);
                }}
              >
                {t(section === "models" ? "Choose model" : "Open provider settings")}
              </button>
            )}
          </div>
        ) : error ? (
          <div className="composer-notice" role="alert" id={noticeId}>
            <span>
              {t("Send not confirmed. Your draft is still here.")}{" "}
              {!error.offline && problemText(error, t)}
              <ProblemDetails detail={error.detail} />
            </span>
            <button type="button" className="button" disabled={sendDisabled} onClick={() => send()}>
              {t("Retry")}
            </button>
          </div>
        ) : null}
        <ErrorLine
          message={
            picker.error ||
            (storageError && t(storageError)) ||
            (reference ? matches.error : undefined)
          }
        />
        <div className="composer-row">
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
          <textarea
            ref={textarea}
            id="routerMessage"
            name="routerMessage"
            rows={1}
            aria-label={t("Message Router")}
            aria-describedby={gate.kind === "blocked" || error ? noticeId : undefined}
            aria-controls={showReferences || commands.length ? suggestionsId : undefined}
            placeholder={t("Message Router…")}
            value={text}
            readOnly={locked}
            onChange={(event) => updateText(event.target.value, event.target.selectionStart)}
            onPaste={(event) => {
              if (locked) return;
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
              const copied = event.clipboardData.getData("text/plain");
              const pasted = quoteWebLinks(copied, projectId, rich?.projects);
              if (!isLongPaste(pasted)) {
                if (pasted === copied) return;
                event.preventDefault();
                const { selectionStart, selectionEnd } = event.currentTarget;
                const before = text.slice(0, selectionStart) + pasted;
                updateText(before + text.slice(selectionEnd), before.length);
                focusAt(before.length);
                return;
              }
              event.preventDefault();
              setReference(undefined);
              setSlash(undefined);
              if (picker.busy) return;
              if (attachments.length >= MAX_MESSAGE_ATTACHMENTS) {
                void picker.run(async () => {
                  throw new ProblemError({
                    text: "Remove an attachment before pasting long text.",
                  });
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
          <div className="composer-tools">
            <button
              type="button"
              className="icon composer-attach"
              aria-label={t("Attach files")}
              title={t("Attach files")}
              disabled={picker.busy || locked}
              onClick={() => files.current?.click()}
            >
              <Paperclip />
            </button>
            <button
              type="button"
              className="icon"
              aria-label={t("References")}
              title={`@ · ${t("References")}`}
              aria-expanded={showReferences}
              aria-controls={showReferences ? suggestionsId : undefined}
              disabled={picker.busy || locked}
              onClick={startReference}
            >
              <AtSign />
              <span>{t("References")}</span>
            </button>
            <button
              type="button"
              className="icon"
              aria-label={t("Slash commands")}
              title={`/ · ${t("Slash commands")}`}
              aria-expanded={commands.length > 0}
              aria-controls={commands.length ? suggestionsId : undefined}
              disabled={
                picker.busy || locked || (!!text && slashQuery(text, text.length) === undefined)
              }
              onClick={() => {
                const next = text || "/";
                updateText(next, next.length);
                focusAt(next.length);
              }}
            >
              <SquareSlash />
              <span>{t("Commands")}</span>
            </button>
          </div>
          <div className="composer-actions">
            <ContextUsageMeter
              model={currentModel}
              entries={entries}
              compacting={compacting}
              compactionPolicy={agent.compaction}
            />
            {actions}
            {canFollowUp && (
              <button
                type="button"
                className="icon queue-follow-up"
                aria-keyshortcuts="Alt+Enter"
                aria-label={t("Send after this turn")}
                title={`${t("Send after this turn")} (Alt+Enter)`}
                disabled={sendDisabled}
                onClick={() => send("followUp")}
              >
                <Clock />
              </button>
            )}
            <button
              type="submit"
              className="primary icon composer-send"
              aria-label={t("Send message")}
              title={gate.kind === "blocked" ? t(gate.summary) : t("Send message")}
              disabled={sendDisabled}
            >
              <ArrowUp />
            </button>
          </div>
        </div>
      </fieldset>
    </form>
  );
}
