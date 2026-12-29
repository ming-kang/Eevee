import type {
  AgentState,
  ConversationViewPayload,
  InputMode,
  ProjectId,
  TicketSummary,
} from "@eevee/protocol";
import {
  ArrowUp,
  AtSign,
  Clock,
  Link2,
  LoaderCircle,
  Paperclip,
  Plus,
  Square,
  SquareSlash,
  Workflow,
  X,
} from "lucide-react";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { ActionMenu } from "./action-menu.tsx";
import { quoteWebLinks } from "./address.ts";
import { DraftAnnotations, SelectionPreview } from "./annotations.tsx";
import { api, useModelCatalog, useQuery } from "./api.ts";
import {
  canSubmitCompact,
  compactBlockedTitleKey,
  compactRetryAllowed,
  dismissCompactAttempt,
  retryCompactAttempt,
  runCompactAttempt,
  useCompactAttempt,
} from "./compact-attempts.ts";
import { DraftAttachments, ImportStatus, useAttachments } from "./composer-attachments.tsx";
import { readSendShortcut, resolveEnterAction, sendGate } from "./composer-gates.ts";
import { type Recall, recallMessage, sentMessages } from "./composer-history.ts";
import {
  fileMention,
  insertMention,
  mentionGroups,
  referenceAt,
  type Suggestion,
  startMention,
} from "./composer-mentions.ts";
import { ComposerMenu, type MenuGroup, type MenuRow, menuRowId } from "./composer-menu.tsx";
import { filesInPaste } from "./composer-paste.ts";
import { isEmptyQueueEdit } from "./composer-queue.ts";
import { filterSlashCommands, type SlashCommand, slashQuery } from "./composer-slash.ts";
import { createCompositionGuard } from "./composition-guard.ts";
import { ContextUsageMeter } from "./context-usage.tsx";
import { ReferenceBrowser } from "./directory-browser.tsx";
import { type Draft, draftMessage, hasDraft, isLongPaste, leaveDraft } from "./drafts.ts";
import { problemText } from "./error-messages.ts";
import { useEscapeLayer, useOverlay } from "./escape-stack.ts";
import { useDropZone } from "./file-drop.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { ProblemDetails } from "./problem-details.tsx";
import { knownItems, noticeWorkspaces, workspaceCacheKey } from "./project-list-refresh.ts";
import type { QuoteAnchor } from "./quote.ts";
import type { ReadinessNotice } from "./readiness-core.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { composerWorkControls } from "./router-status.ts";
import { useSelectionPreview } from "./selection-quote.tsx";
import { ariaShortcut, shortcutHint } from "./shortcuts.ts";
import { showToast } from "./toast.ts";
import { ErrorLine } from "./ui.tsx";
import type { useDraft } from "./use-draft.ts";
import { useLasting } from "./use-lasting.ts";

function suggestionRow(item: Suggestion): MenuRow {
  if (item.kind === "ticket") return { key: item.key, main: item.label, title: item.label };
  const { name, dir, label } = item.file;
  return { key: item.key, main: name, aside: dir, title: label };
}

function commandRow({ token, argumentHint, description }: SlashCommand): MenuRow {
  return {
    key: token,
    main: token,
    aside: description,
    title: argumentHint ? `${token} ${argumentHint}\n${description}` : description,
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
  compactionActive?: boolean;
  agent: Pick<AgentState, "compaction" | "model">;
  entries?: ConversationViewPayload["entries"];
  liveBusy: boolean;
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
  textarea,
  agent,
  entries,
  liveBusy,
  tickets,
  hidden,
  canStop = false,
  stopping = false,
  compactionActive = false,
  onStop,
  readiness,
  openModels,
  showLatest,
  children,
  openQuoteAnchor,
}: ComposerContext & {
  input: ReturnType<typeof useDraft>;
  canStop?: boolean;
  stopping?: boolean;
  onStop?: () => void;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  const { draft, store, busy, error, storageError } = input;
  const locked = busy;
  const selection = useSelectionPreview();
  const { text } = draft;
  useLayoutEffect(() => {
    const node = textarea.current;
    if (!node || CSS.supports("field-sizing", "content")) return;
    node.style.height = "auto";
    node.style.height = text ? `${Math.min(node.scrollHeight, 224)}px` : "";
  }, [text, textarea]);
  const [target, setTarget] = useState<{ text: string; cursor: number }>();
  const [active, setActive] = useState(0);
  const [recall, setRecall] = useState<Recall>();
  const compactAttempt = useCompactAttempt(projectId);
  const compactFailure = compactAttempt.failure;
  const [cooldown, setCooldown] = useState<{ restored?: Draft }>();
  const cooldownTimer = useRef<number | undefined>(undefined);
  useEffect(
    () => () => {
      window.clearTimeout(cooldownTimer.current);
    },
    [],
  );

  function markSubmitted() {
    setCooldown({ restored: draft.paused });
    window.clearTimeout(cooldownTimer.current);
    cooldownTimer.current = window.setTimeout(() => setCooldown(undefined), 450);
  }
  const popup = useRef<HTMLDivElement>(null);
  const [compositionGuard] = useState(() => createCompositionGuard());
  const menuId = useId();
  const noticeId = useId();
  const attachments = useAttachments(projectId, input);
  const { picker, setPicker } = attachments;
  const [focused, setFocused] = useState(false);
  const cursor = !hidden && !locked && focused && target?.text === text ? target.cursor : undefined;
  const slash = cursor === undefined ? undefined : slashQuery(text, cursor);
  const slashOpen = slash !== undefined;
  const reference = cursor === undefined || slashOpen ? undefined : referenceAt(text, cursor);
  const composing = useRef(false);
  const editingQueue =
    !!draft.paused && !hidden && !locked && !stopping && !picker && !reference && !slashOpen;
  const emptyEdit = editingQueue && isEmptyQueueEdit(draft);
  function leaveQueueEdit() {
    if (composing.current || attachments.pending() || store.snapshot().draft !== draft) return;
    closeMenus();
    setRecall(undefined);
    store.swap(leaveDraft);
  }
  useOverlay(emptyEdit, leaveQueueEdit);
  useEscapeLayer(editingQueue && focused && !emptyEdit, leaveQueueEdit);
  useEscapeLayer(Boolean(reference || slashOpen), closeMenus);
  const {
    commands,
    loading: loadingCommands,
    failed: commandsFailed,
  } = useSlashCommands(projectId, slash);
  const rich = useRichMarkdown();
  const query = reference?.query;
  const load = useCallback(
    async (signal: AbortSignal) => {
      if (query === undefined) return undefined;
      const { files } = await api.listProjectFiles(projectId, { q: query, limit: 8, signal });
      noticeWorkspaces(projectId, files);
      return { query, files };
    },
    [projectId, query],
  );
  const folders = query === undefined ? "" : workspaceCacheKey(rich?.workspaces ?? []);
  const matches = useQuery(load, folders, query !== undefined);
  const found = matches.data?.query === query ? matches.data : undefined;
  const groups = reference
    ? mentionGroups(
        reference.query,
        tickets,
        knownItems(rich?.workspaces ?? [], found?.files ?? []),
      )
    : [];
  const suggestions = groups.flatMap((group) => group.items);
  const count = slashOpen ? commands.length : suggestions.length;
  const selected = Math.min(active, count - 1);
  const loadingMenu = slashOpen ? loadingCommands : !!reference && !found && !matches.error;
  const slowMenu = useLasting(loadingMenu);
  const noMatch = slashOpen ? !loadingMenu && !count : !!reference && !!found && !count;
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
    attaching: !!attachments.progress,
  });
  const blocked = gate.kind === "blocked" && !attachments.progress ? gate : undefined;
  const compactSendBlocked = gate.kind === "compact" && !canSubmitCompact(compactAttempt);
  const sendDisabled =
    locked ||
    stopping ||
    draft === cooldown?.restored ||
    gate.kind === "empty" ||
    gate.kind === "blocked" ||
    compactSendBlocked;
  const canFollowUp =
    liveBusy && !stopping && gate.kind === "message" && !draft.requestId && !draft.withdrawn;
  const sending = useLasting(busy);
  const withdrawnMode = draft.withdrawn?.mode;
  const sendLabel: LocaleKey =
    !liveBusy || gate.kind === "compact"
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
    setTarget(undefined);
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
    setTarget({ text, cursor });
    setActive(0);
  }

  function startFileMention() {
    const next = startMention(text, textarea.current?.selectionStart ?? text.length);
    updateText(next.text, next.cursor);
    focusAt(next.cursor);
  }

  function startCommand() {
    const next = text || "/";
    updateText(next, next.length);
    focusAt(next.length);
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
    const mention = fileMention(item.file, rich?.workspaces);
    if (mention) {
      writeText(insertMention(text, reference, mention));
      return;
    }
    store.change((current) => ({
      ...current,
      attachments: [
        ...current.attachments,
        { kind: "workspace", workspace, path, name, mimeType, size },
      ],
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
    if (!atEdge || selectionStart !== selectionEnd) return;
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
    const plain = !event.shiftKey && !event.altKey && !event.metaKey && !event.ctrlKey;
    if (plain && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      if (!count) {
        recallSent(event);
        return;
      }
      event.preventDefault();
      setActive((selected + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
      return;
    }
    if (plain && event.key === "Tab" && selected >= 0) {
      event.preventDefault();
      pick(selected);
      return;
    }
    if (event.key !== "Enter") return;
    const action = resolveEnterAction({
      suggestion: selected >= 0,
      shift: event.shiftKey,
      alt: event.altKey,
      canFollowUp,
      mod: event.metaKey || event.ctrlKey,
      pref: readSendShortcut(),
      coarsePointer: window.matchMedia("(pointer: coarse)").matches,
    });
    if (action === "newline") return;
    event.preventDefault();
    if (event.repeat) return;
    if (action === "pick") pick(selected);
    else if (action === "followUp") send("followUp");
    else send();
  }

  function send(mode: InputMode = "steer") {
    const current = store.snapshot().draft;
    const currentGate = sendGate(current, {
      readiness,
      attaching: !!attachments.progress,
    });
    if (
      locked ||
      stopping ||
      current === cooldown?.restored ||
      currentGate.kind === "empty" ||
      currentGate.kind === "blocked"
    )
      return;
    if (attachments.pending() || picker) return;
    if (currentGate.kind === "compact") {
      if (!canSubmitCompact(compactAttempt)) return;
      const started = runCompactAttempt(projectId, currentGate.request, current.text);
      if (!started) return;
      closeMenus();
      markSubmitted();
      if (store.snapshot().draft === current) store.swap(leaveDraft);
      void started;
      return;
    }
    closeMenus();
    markSubmitted();
    if (!liveBusy) showLatest();
    void store.send(
      (submitted) => api.sendRouterMessage(projectId, draftMessage(submitted)),
      current.withdrawn?.mode ?? mode,
    );
  }

  const workControls = composerWorkControls({
    stoppable: canStop && !!onStop,
    stopping,
    sendBusy: busy,
    hasContent: hasDraft(draft),
  });
  const stopLabel = stopping ? t("Stopping…") : t("Stop Router");

  const composer = (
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
            activate={setActive}
            pick={pick}
          />
        )}
        <DraftAnnotations input={input} locked={locked} open={openQuoteAnchor} />
        <DraftAttachments
          key={`${projectId}:${store.generation()}`}
          input={input}
          imports={attachments}
          locked={locked}
          projectId={projectId}
          workspaces={rich?.workspaces}
        />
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
        {compactFailure && (
          <div className="compact-notice" role="alert" data-kind={compactFailure.kind}>
            <div className="compact-notice-body">
              <div>
                {compactFailure.kind === "unconfirmed"
                  ? t("Compaction not confirmed.")
                  : t("Couldn’t compact the context. Try again.")}{" "}
                {compactFailure.problem && (
                  <ProblemDetails detail={compactFailure.problem.detail} />
                )}
              </div>
              <code className="compact-notice-command" title={compactFailure.text}>
                {compactFailure.text}
              </code>
            </div>
            <div className="compact-notice-actions">
              <button
                type="button"
                className="button compact-retry"
                aria-label={`${t("Retry")}: ${compactFailure.text}`}
                title={compactionActive ? t("Compacting") : compactFailure.text}
                disabled={!compactRetryAllowed(compactAttempt, compactionActive)}
                onClick={() => {
                  void retryCompactAttempt(projectId, compactionActive);
                }}
              >
                {t("Retry")}
              </button>
              <button
                type="button"
                className="icon compact-dismiss"
                aria-label={t("Close")}
                title={t("Close")}
                onClick={() => dismissCompactAttempt(projectId)}
              >
                <X aria-hidden="true" />
              </button>
            </div>
          </div>
        )}
        <ImportStatus imports={attachments} reference={() => setPicker("oversized")} />
        <ErrorLine
          message={(storageError && t(storageError)) || (reference ? matches.error : undefined)}
        />
        <div className="composer-row">
          <ActionMenu
            className="composer-add"
            label={t("Add to message")}
            icon={Plus}
            align="start"
            disabled={locked}
            groups={[
              [
                { label: "Reference", icon: <Link2 />, run: () => setPicker("menu") },
                { label: "Mention", icon: <AtSign />, run: startFileMention },
                {
                  label: "Command",
                  icon: <SquareSlash />,
                  disabled: !!text && slashQuery(text, text.length) === undefined,
                  run: startCommand,
                },
              ],
            ]}
          />
          <textarea
            ref={textarea}
            id="routerMessage"
            name="routerMessage"
            rows={1}
            aria-label={t("Message Router")}
            aria-keyshortcuts={editingQueue ? "Escape" : undefined}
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
              if (!reference && !slashOpen) return;
              const { selectionStart, selectionEnd } = event.currentTarget;
              if (selectionStart !== selectionEnd) closeMenus();
              else if (cursor !== selectionStart) setTarget({ text, cursor: selectionStart });
            }}
            onPointerDown={(event) => {
              if (event.button === 0 && !locked) selection?.choose("ask");
            }}
            onFocus={() => setFocused(true)}
            onBlur={() => {
              setFocused(false);
              closeMenus();
            }}
            onCompositionStart={() => {
              composing.current = true;
            }}
            onCompositionEnd={() => {
              composing.current = false;
              compositionGuard.markCompositionEnd();
            }}
            onKeyDown={keyDown}
          />
          <div className="composer-actions">
            {canFollowUp && (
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
            {model && !readiness && (
              <button
                type="button"
                className="icon"
                aria-label={t("Router model")}
                aria-haspopup="dialog"
                title={`${t("Router model")} · ${currentModel?.name ?? model.modelId}`}
                disabled={locked}
                onClick={() => {
                  textarea.current?.focus({ preventScroll: true });
                  openModels("models");
                }}
              >
                <Workflow />
              </button>
            )}
            <ContextUsageMeter
              model={currentModel}
              entries={entries}
              compactionPolicy={agent.compaction}
            />
            {workControls.stop && onStop && (
              <button
                key="stop"
                type="button"
                className={
                  workControls.stop === "primary"
                    ? "primary composer-send composer-stop icon"
                    : "composer-stop icon"
                }
                data-mode="stop"
                aria-label={stopLabel}
                aria-busy={stopping || undefined}
                aria-keyshortcuts={ariaShortcut("stop")}
                title={stopping ? stopLabel : shortcutHint(stopLabel, "stop")}
                disabled={workControls.stopDisabled || !!cooldown}
                onClick={(event) => {
                  if (event.detail === 0) textarea.current?.focus({ preventScroll: true });
                  onStop();
                }}
              >
                <Square aria-hidden="true" fill="currentColor" stroke="none" />
              </button>
            )}
            {workControls.stop !== "primary" && (
              <button
                key="send"
                type="submit"
                className="primary composer-send icon"
                data-mode="send"
                aria-label={
                  compactSendBlocked
                    ? t(compactBlockedTitleKey(compactAttempt, compactionActive))
                    : t(sendLabel)
                }
                aria-busy={sending}
                title={
                  compactSendBlocked
                    ? t(compactBlockedTitleKey(compactAttempt, compactionActive))
                    : t(blocked?.summary ?? sendLabel)
                }
                disabled={sendDisabled}
              >
                {sending ? <LoaderCircle className="animate-spin" /> : <ArrowUp />}
              </button>
            )}
          </div>
        </div>
      </fieldset>
    </form>
  );
  return (
    <>
      {composer}
      {picker && (
        <ReferenceBrowser
          close={() => setPicker(undefined)}
          select={(files) => {
            if (!attachments.current()) return;
            store.change((current) => ({
              ...current,
              attachments: [
                ...current.attachments,
                ...files.map((file) => ({ ...file, kind: "local" as const })),
              ],
            }));
            if (picker === "oversized") attachments.dismissOversized();
            setPicker(undefined);
            textarea.current?.focus();
          }}
        />
      )}
    </>
  );
}
