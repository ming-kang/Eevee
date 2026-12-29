import type { ProjectId, WorkspaceKey } from "@eevee/protocol";
import { MessageSquareText, MessagesSquare, Reply } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { api, useQuery } from "./api.ts";
import { type FileFocus, holdPassagePosition } from "./document-quote.ts";
import { routerDraftKey } from "./drafts.ts";
import {
  type FileThread,
  fileThreadsRevision,
  followUpItem,
  groupThreads,
  inFile,
  mergeExchanges,
  passageLines,
  replyTarget,
} from "./file-threads.ts";
import { useI18n } from "./i18n.tsx";
import { type Passage, passageAt, usePassageSpots } from "./passage-spots.ts";
import { usePickerPopover } from "./picker-popover.ts";
import type { Annotation } from "./quote.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { useRouterConversation } from "./router-conversation.tsx";
import { useDraft } from "./use-draft.ts";

const FOCUS = "focus";
const MARKER_GAP = 28;

const isAnswering = ({ turns }: FileThread) => turns.at(-1)?.state === "answering";

function useFileThreads(
  projectId: ProjectId,
  path: string,
  workspace: WorkspaceKey,
  visit: number | undefined,
  active: boolean,
) {
  const { view } = useRouterConversation();
  const load = useCallback(
    (signal: AbortSignal) => api.listFileThreads(projectId, { path, workspace }, signal),
    [projectId, path, workspace],
  );
  const revision = fileThreadsRevision(view, visit);
  const { data } = useQuery(load, revision, active);
  const threads = useMemo(
    () =>
      active ? groupThreads(mergeExchanges(data?.exchanges ?? [], view), { path, workspace }) : [],
    [active, data, view, path, workspace],
  );
  return threads;
}

export function DocumentThreads({
  projectId,
  path,
  workspace,
  visit,
  active,
  kind,
  content,
  focus,
  ask,
  tools,
  reportMissing,
  children,
}: {
  projectId: ProjectId;
  path: string;
  workspace: WorkspaceKey;
  visit?: number;
  active: boolean;
  kind: "prose" | "code" | "pages" | "whole";
  content?: string;
  focus?: FileFocus;
  ask: (item: Annotation) => void;
  tools: HTMLDivElement | null;
  reportMissing: (missing: boolean) => void;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const rich = useRichMarkdown();
  const frame = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const threads = useFileThreads(projectId, path, workspace, visit, active);
  const drafted = useDraft(routerDraftKey(projectId)).draft.annotations;
  const { passages, changed } = useMemo(() => {
    const passages: Passage[] = [];
    const changed = new Set<string>();
    const add = (id: string, tone: Passage["tone"], item: Annotation) => {
      const { source, excerpt } = item;
      if (kind === "whole" || content === undefined || !excerpt || source?.kind !== "file") return;
      if (source.revision) changed.add(id);
      else if (kind === "code") {
        const lines = passageLines(content, item);
        if (lines) passages.push({ id, tone, lines });
        else changed.add(id);
      } else {
        const { page, start = page, end = page, context } = source;
        passages.push({ id, tone, page, quote: { excerpt, start, end, context } });
      }
    };
    for (const { key, root } of threads) add(key, "thread", root);
    for (const [index, item] of (drafted ?? []).entries())
      if (inFile(item, { path, workspace })) add(`draft:${index}`, "draft", item);
    if (focus?.context && focus.excerpt)
      add(FOCUS, "focus", {
        excerpt: focus.excerpt,
        source: {
          kind: "file",
          workspace,
          path,
          start: focus.start,
          end: focus.end,
          page: focus.page,
          context: focus.context,
        },
      });
    return { passages, changed };
  }, [threads, drafted, focus, kind, content, path, workspace]);
  const { spots, missing, found } = usePassageSpots({ frame, view, passages, content, active });

  const focusMissing = missing.has(FOCUS);
  useLayoutEffect(() => reportMissing(focusMissing), [reportMissing, focusMissing]);

  const loose = threads.filter(
    ({ key, root }) => kind === "whole" || !root.excerpt || changed.has(key) || missing.has(key),
  );
  const passageLabel = ({ root }: Pick<FileThread, "root">) => root.excerpt ?? t("Whole file");
  const jump = (thread: FileThread) => {
    const entryId = replyTarget(thread);
    if (entryId === undefined) return;
    holdPassagePosition(found.current.get(thread.key));
    rich?.openMessageRef({ kind: "message", entryId });
  };
  const followUp = (thread: FileThread) => {
    holdPassagePosition(found.current.get(thread.key));
    ask(followUpItem(thread));
  };

  let floor = 0;
  const markers = threads
    .flatMap((thread) => {
      const spot = spots.get(thread.key);
      return spot ? [{ thread, spot }] : [];
    })
    .sort((a, b) => a.spot.top - b.spot.top)
    .map(({ thread, spot }) => {
      const top = Math.max(spot.top, floor);
      floor = top + MARKER_GAP;
      return { thread, top };
    });

  return (
    <div
      ref={frame}
      className="document-body"
      data-active={active}
      data-passages={threads.length > loose.length || undefined}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: passage highlights are an additional shortcut to the linked message. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: markers offer the same threads to the keyboard. */}
      <div
        ref={view}
        className="document-view"
        onClick={(event) => {
          if (event.button !== 0 || event.detail > 1) return;
          if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return;
          if (event.target instanceof Element && event.target.closest("a, button, input")) return;
          if (!window.getSelection()?.isCollapsed) return;
          const id = passageAt(found.current, event.clientX, event.clientY);
          const thread = id === undefined ? undefined : threads.find(({ key }) => key === id);
          if (thread) jump(thread);
        }}
      >
        {children}
      </div>
      {active && (
        <>
          {markers.map(({ thread, top }) => (
            <div
              key={thread.key}
              className="thread-marker"
              style={{ top }}
              data-answering={isAnswering(thread)}
            >
              <button
                type="button"
                className="thread-marker-open"
                aria-label={t("Conversation about {passage}", { passage: passageLabel(thread) })}
                title={
                  replyTarget(thread) === undefined
                    ? t("Queued")
                    : thread.turns.at(-1)?.question || t("View in Router")
                }
                disabled={replyTarget(thread) === undefined}
                onClick={() => jump(thread)}
              >
                <MessageSquareText />
                {thread.turns.length > 1 && <span>{thread.turns.length}</span>}
              </button>
              <button
                type="button"
                className="thread-marker-follow"
                aria-label={t("Follow up…")}
                title={t("Follow up…")}
                onClick={() => followUp(thread)}
              >
                <Reply />
              </button>
            </div>
          ))}
          {tools &&
            loose.length > 0 &&
            createPortal(
              <FileConversations
                threads={loose}
                whole={kind === "whole"}
                jump={jump}
                followUp={followUp}
              />,
              tools,
            )}
        </>
      )}
    </div>
  );
}

function FileConversations({
  threads,
  whole,
  jump,
  followUp,
}: {
  threads: FileThread[];
  whole: boolean;
  jump: (thread: FileThread) => void;
  followUp: (thread: FileThread) => void;
}) {
  const { t } = useI18n();
  const { open, setOpen, close, position, trigger, popover } = usePickerPopover<HTMLElement>(
    "down",
    320,
    200,
    "end",
  );
  return (
    <>
      <button
        ref={trigger}
        type="button"
        className="icon file-conversations"
        aria-label={t("File conversations")}
        aria-expanded={open}
        title={t("File conversations")}
        data-answering={threads.some(isAnswering)}
        onClick={() => setOpen(!open)}
      >
        <MessagesSquare />
        <span>{threads.length}</span>
      </button>
      {open && (
        <nav
          ref={popover}
          popover="manual"
          style={position}
          className="picker-surface picker-popover thread-list scroll"
          aria-label={t("File conversations")}
        >
          <ul>
            {threads.map((thread) => (
              <li key={thread.key}>
                <button
                  type="button"
                  className="thread-list-open"
                  title={replyTarget(thread) === undefined ? t("Queued") : t("View in Router")}
                  disabled={replyTarget(thread) === undefined}
                  onClick={() => {
                    close();
                    jump(thread);
                  }}
                >
                  <strong>{thread.root.excerpt ?? t("Whole file")}</strong>
                  <span>{thread.turns[0]?.question}</span>
                  {thread.root.excerpt && !whole && <em>{t("The quoted text has changed")}</em>}
                </button>
                <button
                  type="button"
                  className="icon thread-list-follow"
                  aria-label={t("Follow up…")}
                  title={t("Follow up…")}
                  onClick={() => {
                    close();
                    followUp(thread);
                  }}
                >
                  <Reply />
                </button>
              </li>
            ))}
          </ul>
        </nav>
      )}
    </>
  );
}
