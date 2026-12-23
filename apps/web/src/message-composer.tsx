import {
  type CompactConversationRequest,
  type ConversationViewPayload,
  type InputMode,
  MAX_ATTACHMENT_BYTES,
  MAX_MESSAGE_ATTACHMENTS,
  type ParsedConversationAgent,
  type ProjectId,
  type TicketSummary,
} from "@eevee/protocol";
import { ArrowUp, AtSign, Clock, LoaderCircle, Paperclip, SquareSlash } from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { quoteWebLinks } from "./address.ts";
import { DraftAnnotations, SelectionPreview } from "./annotations.tsx";
import { api, useModelCatalog, useQuery } from "./api.ts";
import {
  AttachmentProblems,
  attachedFiles,
  DraftAttachments,
  useAttachments,
} from "./composer-attachments.tsx";
import { readSendShortcut, resolveEnterAction, sendGate } from "./composer-gates.ts";
import { type Recall, recallMessage, sentMessages } from "./composer-history.ts";
import {
  fileMention,
  insertMention,
  mentionGroups,
  type Reference,
  referenceAt,
  type Suggestion,
  startMention,
} from "./composer-mentions.ts";
import { ComposerMenu, type MenuGroup, type MenuRow, menuRowId } from "./composer-menu.tsx";
import { filesInPaste } from "./composer-paste.ts";
import { filterSlashCommands, type SlashCommand, slashQuery } from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import { ContextUsageMeter } from "./context-usage.tsx";
import { draftMessage, hasDraft, isLongPaste } from "./drafts.ts";
import { problemText } from "./error-messages.ts";
import { useEscapeLayer } from "./escape-stack.ts";
import { useDropZone } from "./file-drop.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { ProblemDetails } from "./problem-details.tsx";
import type { QuoteAnchor } from "./quote.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { RouterModel } from "./router-model.tsx";
import { useSelectionPreview } from "./selection-quote.tsx";
import { ariaShortcut, shortcutHint } from "./shortcuts.ts";
import { showToast } from "./toast.ts";
import { ErrorLine } from "./ui.tsx";
import type { useDraft } from "./use-draft.ts";
import { useLasting } from "./use-lasting.ts";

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

function suggestionRow(item: Suggestion): MenuRow {
  if (item.kind === "ticket") return { key: item.key, main: item.label, title: item.label };
  const { name, dir, label } = item.file;
  return { key: item.key, main: name, aside: dir, title: label };
}

function commandRow({ token, argumentHint, description }: SlashCommand): MenuRow {
  return {
    key: token,
    main: argumentHint ? `${token} ${argumentHint}` : token,
    aside: description,
    title: description,
  };
}

export type ComposerContext = {
  projectId: ProjectId;
  textarea: React.RefObject<HTMLTextAreaElement | null>;
  tickets: readonly TicketSummary[];
  hidden: boolean;
  readiness?: ReadinessNotice;
  openModels: (section: "models" | "providers", provider?: string) => void;
  openQuoteAnchor?: (anchor: QuoteAnchor) => void;
  showLatest: () => void;
  agent: ParsedConversationAgent;
  entries?: ConversationViewPayload["entries"];
  liveBusy: boolean;
  compacting: boolean;
};

function useSlashCommands(projectId: ProjectId, query: string | undefined) {
  const { t } = useI18n();
  const load = useCallback(
    async (signal: AbortSignal) => {
      const [skills, templates] = await Promise.allSettled([
        api.skills(projectId).list(signal),
        api.listPromptTemplates(projectId, signal),
      ]);
      const commands: SlashCommand[] = [];
      if (templates.status === "fulfilled")
        for (const template of templates.value.templates)
          commands.push({ ...template, token: `/${template.name}` });
      if (skills.status === "fulfilled")
        for (const { name, description, effectiveMode } of skills.value.skills)
          if (effectiveMode !== "disabled") commands.push({ token: `/skill:${name}`, description });
      return {
        commands,
        failed: skills.status === "rejected" || templates.status === "rejected",
      };
    },
    [projectId],
  );
  const { data } = useQuery(load, 0, query !== undefined);
  if (query === undefined) return { commands: [], loading: false, failed: false };
  const compact = {
    token: "/compact",
    description: t("Compact conversation"),
    argumentHint: t("[focus]"),
  };
  return {
    commands: filterSlashCommands([compact, ...(data?.commands ?? [])], query),
    loading: !data,
    failed: data?.failed ?? false,
  };
}

export function MessageComposer({
  projectId,
  input,
  replacing,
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
  showLatest,
  actions,
  children,
  openQuoteAnchor,
}: ComposerContext & {
  input: ReturnType<typeof useDraft>;
  replacing: boolean;
  disabled: boolean;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = input;
  const locked = busy || disabled;
  const selection = useSelectionPreview();
  const { text } = draft;
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || CSS.supports("field-sizing", "content")) return;
    node.style.height = "auto";
    node.style.height = text ? `${Math.min(node.scrollHeight, 224)}px` : "";
  }, [text, textarea]);
  const [reference, setReference] = useState<Reference>();
  const [slash, setSlash] = useState<string>();
  const [active, setActive] = useState(0);
  const [recall, setRecall] = useState<Recall>();
  const files = useRef<HTMLInputElement>(null);
  const popup = useRef<HTMLDivElement>(null);
  const [compositionGuard] = useState(() => createCompositionGuard());
  const menuId = useId();
  const noticeId = useId();
  const attachments = useAttachments(input);
  const slashOpen = slash !== undefined;
  const [focused, setFocused] = useState(false);
  useEscapeLayer(!hidden && !locked && focused && Boolean(reference || slashOpen), closeMenus);
  const {
    commands,
    loading: loadingCommands,
    failed: commandsFailed,
  } = useSlashCommands(projectId, slash);
  const rich = useRichMarkdown();
  const query = reference?.query;
  const load = useCallback(
    async (signal: AbortSignal) =>
      query === undefined
        ? undefined
        : { query, ...(await api.listProjectFiles(projectId, { q: query, limit: 8, signal })) },
    [projectId, query],
  );
  const matches = useQuery(load, 0, query !== undefined);
  const found = matches.data?.query === query ? matches.data : undefined;
  const groups = reference ? mentionGroups(reference.query, tickets, found?.files ?? []) : [];
  const suggestions = groups.flatMap((group) => group.items);
  const count = slashOpen ? commands.length : suggestions.length;
  const selected = Math.min(active, count - 1);
  const loadingMenu = slashOpen ? loadingCommands : !!reference && !found && !matches.error;
  const slowMenu = useLasting(loadingMenu);
  const noMatch = slashOpen
    ? !loadingMenu && !count && text.startsWith("/")
    : !!reference && !!found && !count;
  const note = slowMenu
    ? t("Loading…")
    : noMatch
      ? t(slashOpen ? "No matching commands." : "No matching files or tickets.")
      : undefined;
  const menuOpen = count > 0 || !!note;
  const menuGroups: MenuGroup[] = slashOpen
    ? [{ key: "commands", rows: commands.map(commandRow) }]
    : groups.map(({ label, items }) => ({
        key: label,
        label: t(label),
        rows: items.map(suggestionRow),
      }));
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
    attaching: attachments.reading,
  });
  const slowRead = useLasting(attachments.reading);
  const blocked = gate.kind === "blocked" && (!attachments.reading || slowRead) ? gate : undefined;
  const sendDisabled = locked || gate.kind === "empty" || gate.kind === "blocked";
  const canFollowUp = liveBusy && gate.kind === "message" && !draft.requestId;
  const sending = useLasting(busy);
  const withdrawnMode = draft.withdrawn?.mode;
  const resending = draft.replaces !== undefined && gate.kind !== "compact";
  const sendLabel: LocaleKey = resending
    ? replacing
      ? "Replace and resend"
      : "Send as a new message"
    : !liveBusy || gate.kind === "compact"
      ? "Send message"
      : withdrawnMode === "followUp"
        ? "Save and keep in the queue"
        : withdrawnMode
          ? "Save and send at the next step"
          : "Steer the current work";
  const section = blocked?.section;
  useLayoutEffect(() => {
    if (selected >= 0)
      popup.current?.querySelector("[aria-selected=true]")?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const dropping = useDropZone(textarea, ".router", !locked, ({ files, ticket }) => {
    if (ticket) mentionTicket(ticket);
    else attachments.add(files);
  });

  function closeMenus() {
    setReference(undefined);
    setSlash(undefined);
  }

  function focusAt(cursor: number) {
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(cursor, cursor);
    });
  }

  function writeText(next: { text: string; cursor: number }) {
    store.change((current) => ({ ...current, text: next.text }));
    closeMenus();
    focusAt(next.cursor);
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

  function mentionTicket(ticket: TicketSummary["id"]) {
    const started = startMention(text, textarea.current?.selectionStart ?? text.length);
    const place = referenceAt(started.text, started.cursor);
    if (place) writeText(insertMention(started.text, place, ticket));
  }

  function insertCommand({ token }: SlashCommand) {
    writeText({ text: `${token} `, cursor: token.length + 1 });
  }

  function insertSuggestion(item: Suggestion) {
    if (!reference) return;
    if (item.kind === "ticket") {
      writeText(insertMention(text, reference, item.key));
      return;
    }
    const { workspace, path, name, mimeType, size } = item.file;
    if (size > MAX_ATTACHMENT_BYTES) {
      attachments.refuse({ text: "Not attached, over 4 MiB: {names}", params: { names: name } });
      return;
    }
    const mention = fileMention(item.file, rich?.workspaces);
    if (mention) {
      writeText(insertMention(text, reference, mention));
      return;
    }
    if (attachedFiles(draft.attachments) >= MAX_MESSAGE_ATTACHMENTS) {
      attachments.refuse({
        text: "Not attached, only four files fit in one message: {names}",
        params: { names: name },
      });
      return;
    }
    store.change((current) => ({
      ...current,
      attachments: [...current.attachments, { kind: "workspace", workspace, path, name, mimeType }],
    }));
    writeText(insertMention(text, reference, ""));
  }

  function pick(row: number) {
    if (locked) return;
    const command = commands[row];
    const suggestion = suggestions[row];
    if (command) insertCommand(command);
    else if (suggestion) insertSuggestion(suggestion);
  }

  function paste(event: ClipboardEvent<HTMLTextAreaElement>) {
    if (locked) return;
    const copied = event.clipboardData.getData("text/plain");
    const carried = Array.from(event.clipboardData.files);
    const chosen = filesInPaste(carried, copied);
    if (chosen.length) {
      event.preventDefault();
      closeMenus();
      attachments.add(chosen);
      return;
    }
    if (carried.length)
      showToast("Pasted the text only", undefined, {
        action: { label: "Attach the image too", run: () => attachments.add(carried) },
      });
    const pasted = quoteWebLinks(copied, projectId, rich?.projects);
    if (isLongPaste(pasted)) {
      event.preventDefault();
      closeMenus();
      store.change((current) => ({
        ...current,
        attachments: [
          ...current.attachments,
          { kind: "paste", name: t("Pasted text"), text: pasted },
        ],
      }));
      return;
    }
    if (pasted === copied) return;
    event.preventDefault();
    const { selectionStart, selectionEnd } = event.currentTarget;
    const before = text.slice(0, selectionStart) + pasted;
    updateText(before + text.slice(selectionEnd), before.length);
    focusAt(before.length);
  }

  function recallSent(event: KeyboardEvent<HTMLTextAreaElement>) {
    const { selectionStart, selectionEnd } = event.currentTarget;
    const atEdge = selectionStart === 0 || selectionStart === text.length;
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    if (!plain || !atEdge || selectionStart !== selectionEnd) return;
    if (locked || (!text && hasDraft(draft))) return;
    const step = event.key === "ArrowUp" ? "older" : "newer";
    const next = recallMessage(sentMessages(entries), text, recall, step);
    if (!next) return;
    event.preventDefault();
    setRecall(next);
    writeText({ text: next.text, cursor: next.text.length });
  }

  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (compositionGuard.swallowKeyDown(event.key)) {
      event.preventDefault();
      return;
    }
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      if (!count) {
        recallSent(event);
        return;
      }
      event.preventDefault();
      setActive((selected + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
      return;
    }
    const tab = event.key === "Tab" && !event.shiftKey;
    if (!tab && event.key !== "Enter") return;
    if (selected >= 0) {
      event.preventDefault();
      pick(selected);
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
    if (action === "followUp") send("followUp");
    else send();
  }

  function send(mode: InputMode = withdrawnMode ?? "steer") {
    if (sendDisabled) return;
    closeMenus();
    if (!liveBusy) showLatest();
    void store.send(async (submitted) => {
      if (gate.kind === "compact") return compactRouter(projectId, gate.request);
      return api.sendRouterMessage(projectId, {
        ...draftMessage(submitted),
        ...(replacing && { replaces: submitted.replaces }),
      });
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
        data-drag-over={!!dropping || undefined}
      >
        {dropping && (
          <span className="composer-drop-label">
            {dropping === "files" ? <Paperclip /> : <AtSign />}{" "}
            {t(dropping === "files" ? "Drop to attach" : "Drop to mention")}
          </span>
        )}
        {menuOpen && (
          <ComposerMenu
            id={menuId}
            ref={popup}
            label={t(slashOpen ? "Slash commands" : "Mention")}
            groups={menuGroups}
            selected={selected}
            query={slashOpen ? slash : (query?.split("/").at(-1) ?? "")}
            note={note}
            alert={slashOpen && commandsFailed ? t("Some commands couldn’t be loaded.") : undefined}
            pick={pick}
          />
        )}
        <DraftAnnotations input={input} locked={locked} open={openQuoteAnchor} />
        <DraftAttachments input={input} locked={locked} projectId={projectId} />
        <SelectionPreview locked={locked} />
        {blocked ? (
          <div className="composer-notice" role="status" id={noticeId}>
            <span>{t(blocked.summary)}</span>
            {section && (
              <button
                type="button"
                className="button"
                aria-haspopup="dialog"
                onClick={() => {
                  textarea.current?.focus({ preventScroll: true });
                  openModels(section, blocked.provider);
                }}
              >
                {t(section === "models" ? "Choose model" : "Open provider settings")}
              </button>
            )}
          </div>
        ) : error ? (
          <div className="composer-notice" role="alert" id={noticeId}>
            <span>
              {t("Send not confirmed.")} {!error.offline && problemText(error, t)}
              <ProblemDetails detail={error.detail} />
            </span>
            <button type="button" className="button" disabled={sendDisabled} onClick={() => send()}>
              {t("Retry")}
            </button>
          </div>
        ) : null}
        <AttachmentProblems problems={attachments.problems} />
        <ErrorLine
          message={(storageError && t(storageError)) || (reference ? matches.error : undefined)}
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
              attachments.add(chosen);
            }}
          />
          <textarea
            ref={textarea}
            id="routerMessage"
            name="routerMessage"
            rows={1}
            aria-label={t("Message Router")}
            aria-describedby={blocked || error ? noticeId : undefined}
            aria-autocomplete="list"
            aria-controls={menuOpen ? menuId : undefined}
            aria-activedescendant={selected >= 0 ? menuRowId(menuId, selected) : undefined}
            placeholder={t("Message Router…")}
            value={text}
            readOnly={locked}
            onChange={(event) => updateText(event.target.value, event.target.selectionStart)}
            onPaste={paste}
            onSelect={(event) => {
              if (reference) setReference(referenceAt(text, event.currentTarget.selectionStart));
              if (slashOpen && event.currentTarget.selectionStart !== text.length)
                setSlash(undefined);
            }}
            onPointerDown={(event) => {
              if (event.button === 0 && !locked) selection?.choose("ask");
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              closeMenus();
            }}
            onCompositionEnd={() => compositionGuard.markCompositionEnd()}
            onKeyDown={keyDown}
          />
          <div className="composer-tools">
            <button
              type="button"
              className="icon"
              aria-label={t("Attach files")}
              title={t("Attach files")}
              disabled={locked}
              onClick={() => files.current?.click()}
            >
              <Paperclip />
            </button>
            <button
              type="button"
              className="icon"
              aria-label={t("Mention")}
              title={`@ · ${t("Mention")}`}
              aria-expanded={menuOpen && !!reference}
              aria-controls={menuOpen && reference ? menuId : undefined}
              disabled={locked}
              onClick={startReference}
            >
              <AtSign />
            </button>
            <button
              type="button"
              className="icon"
              aria-label={t("Slash commands")}
              title={`/ · ${t("Slash commands")}`}
              aria-expanded={menuOpen && slashOpen}
              aria-controls={menuOpen && slashOpen ? menuId : undefined}
              disabled={locked || (!!text && slashQuery(text, text.length) === undefined)}
              onClick={() => {
                const next = text || "/";
                updateText(next, next.length);
                focusAt(next.length);
              }}
            >
              <SquareSlash />
            </button>
          </div>
          <div className="composer-actions">
            {model && !readiness && (
              <RouterModel model={model} manage={() => openModels("providers")} />
            )}
            <ContextUsageMeter
              model={currentModel}
              entries={entries}
              compacting={compacting}
              compactionPolicy={agent.compaction}
            />
            {actions}
            {canFollowUp && !withdrawnMode && (
              <button
                type="button"
                className="icon queue-follow-up"
                aria-keyshortcuts={ariaShortcut("sendLater")}
                aria-label={t("Send after this turn")}
                title={shortcutHint(t("Send after this turn"), "sendLater")}
                disabled={sendDisabled}
                onClick={() => send("followUp")}
              >
                <Clock />
              </button>
            )}
            <button
              type="submit"
              className={`primary composer-send ${resending ? "" : "icon"}`}
              aria-label={t(sendLabel)}
              aria-busy={sending}
              title={t(blocked?.summary ?? sendLabel)}
              disabled={sendDisabled}
            >
              {sending ? (
                <LoaderCircle className="animate-spin" />
              ) : resending ? (
                t(sendLabel)
              ) : (
                <ArrowUp />
              )}
            </button>
          </div>
        </div>
      </fieldset>
    </form>
  );
}
