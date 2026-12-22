import type { ProjectId } from "@eevee/protocol";
import { MessageSquareText, MessagesSquare } from "lucide-react";
import {
  type ReactNode,
  type Ref,
  useCallback,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { api, useQuery } from "./api.ts";
import type { FileFocus } from "./document-quote.ts";
import { routerDraftKey } from "./drafts.ts";
import { useOverlay } from "./escape-stack.ts";
import {
  type FileThread,
  groupThreads,
  inFile,
  mergeExchanges,
  passageLines,
  replyTarget,
  threadKey,
} from "./file-threads.ts";
import { useI18n } from "./i18n.tsx";
import { type Passage, passageAt, type Spot, usePassageSpots } from "./passage-spots.ts";
import type { Annotation, QuoteAnchor } from "./quote.ts";
import { replyReads } from "./reply-reads.ts";
import { useRichMarkdown } from "./rich-markdown.tsx";
import { useRouterAsks } from "./router-asks.ts";
import { useRouterConversation } from "./router-conversation.tsx";
import { shortcutHint } from "./shortcuts.ts";
import { AskField, CardShell, JumpToRouter, ThreadTurns } from "./thread-card.tsx";
import { useDraft } from "./use-draft.ts";

export type AskAbout = (source: QuoteAnchor, excerpt?: string) => void;

type OpenCard =
  | { readonly kind: "thread"; readonly key: string; readonly asked?: true }
  | { readonly kind: "ask"; readonly item: Annotation }
  | { readonly kind: "list" };

const ASKING = "asking";
const FOCUS = "focus";
const EDGE = 8;
const MARKER_GAP = 28;
const CARD_ROOM = 260;
const COMFORT = 400;
const MARGIN_WIDTH = 1140;

const isAnswering = ({ turns }: FileThread) => turns.at(-1)?.state === "answering";

function useFileThreads(
  projectId: ProjectId,
  path: string,
  workspace: string,
  visit: number | undefined,
  active: boolean,
) {
  const { view } = useRouterConversation();
  const { asks, ask, retry, discard } = useRouterAsks(projectId, view);
  const load = useCallback(
    (signal: AbortSignal) => api.listFileThreads(projectId, { path, workspace }, signal),
    [projectId, path, workspace],
  );
  const revision = (view?.entries[0]?.id ?? 0) * 1000 + ((visit ?? 0) % 1000);
  const { data } = useQuery(load, revision, active && view !== undefined);
  const threads = useMemo(
    () =>
      active
        ? groupThreads(mergeExchanges(data?.exchanges ?? [], view, asks), { path, workspace })
        : [],
    [active, data, view, asks, path, workspace],
  );
  const markSeen = useCallback(
    (entryId: number) => {
      const entry = view?.entries.find(({ id }) => id === entryId);
      const at = entry?.model?.findLast(({ role }) => role === "assistant")?.timestamp;
      if (typeof at === "number") replyReads.mark(projectId, at);
    },
    [projectId, view],
  );
  return { threads, ask, retry, discard, markSeen };
}

function cardStyle(spot: Spot, below: boolean, { clientWidth, clientHeight }: HTMLElement) {
  const lowest = clientHeight - CARD_ROOM;
  if (clientWidth >= MARGIN_WIDTH || below) {
    const wanted = clientWidth >= MARGIN_WIDTH ? spot.top : spot.bottom + EDGE;
    const top = Math.max(EDGE, Math.min(wanted, lowest));
    return { top, maxHeight: clientHeight - top - EDGE };
  }
  const bottom = Math.max(EDGE, Math.min(clientHeight - spot.top + EDGE, lowest));
  return { bottom, maxHeight: clientHeight - bottom - EDGE };
}

function PlacedCard({
  spot,
  frame,
  ...shell
}: {
  spot?: Spot;
  frame: HTMLElement | null;
  label: string;
  title: ReactNode;
  actions?: ReactNode;
  close: () => void;
  children: ReactNode;
}) {
  const [placed, setPlaced] = useState<{ spot: Spot; below: boolean }>();
  if (spot && frame && placed?.spot !== spot) {
    const room = frame.clientHeight - spot.bottom;
    setPlaced({ spot, below: placed?.below ?? (room >= COMFORT || room >= spot.top) });
  }
  return (
    <CardShell {...shell} style={frame && placed && cardStyle(placed.spot, placed.below, frame)} />
  );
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
  draft,
  reportMissing,
  handle,
  children,
}: {
  projectId: ProjectId;
  path: string;
  workspace: string;
  visit?: number;
  active: boolean;
  kind: "prose" | "code" | "pages" | "whole";
  content?: string;
  focus?: FileFocus;
  draft: (item: Annotation) => boolean;
  reportMissing: (missing: boolean) => void;
  handle: Ref<AskAbout>;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const rich = useRichMarkdown();
  const frame = useRef<HTMLDivElement>(null);
  const view = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState<OpenCard>();
  const [texts, setTexts] = useState<Readonly<Record<string, string>>>({});
  const { threads, ask, retry, discard, markSeen } = useFileThreads(
    projectId,
    path,
    workspace,
    visit,
    active,
  );
  const drafted = useDraft(routerDraftKey(projectId)).draft.annotations;
  const close = useCallback(() => setOpen(undefined), []);
  useOverlay(active && open !== undefined, close);
  useImperativeHandle(
    handle,
    () => (source, excerpt) =>
      setOpen({
        kind: "ask",
        item: { source, ...(excerpt?.trim() && { excerpt: excerpt.trim() }) },
      }),
    [],
  );

  const shown = open?.kind === "thread" ? threads.find(({ key }) => key === open.key) : undefined;
  const asking = open?.kind === "ask" ? open.item : undefined;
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
    for (const { key, root } of threads) add(key, key === shown?.key ? "open" : "thread", root);
    if (asking) add(ASKING, "open", asking);
    for (const [index, item] of (drafted ?? []).entries())
      if (inFile(item, { path, workspace })) add(`draft:${index}`, "draft", item);
    if (focus?.context && focus.excerpt)
      add(FOCUS, "focus", {
        excerpt: focus.excerpt,
        source: {
          kind: "file",
          path,
          start: focus.start,
          end: focus.end,
          page: focus.page,
          context: focus.context,
        },
      });
    return { passages, changed };
  }, [threads, shown?.key, asking, drafted, focus, kind, content, path, workspace]);
  const { spots, missing, found } = usePassageSpots({ frame, view, passages, content, active });

  const focusMissing = missing.has(FOCUS);
  useLayoutEffect(() => reportMissing(focusMissing), [reportMissing, focusMissing]);
  const lastReply = shown?.turns.findLast(({ replies }) => replies.length)?.replies.at(-1)?.key;
  useLayoutEffect(() => {
    if (active && lastReply && lastReply !== "live") markSeen(Number(lastReply));
  }, [active, lastReply, markSeen]);

  const loose = threads.filter(
    ({ key, root }) => kind === "whole" || !root.excerpt || changed.has(key) || missing.has(key),
  );
  const whole: Annotation = { source: { kind: "file", workspace, path } };
  const passageLabel = ({ root }: Pick<FileThread, "root">) => root.excerpt ?? t("Whole file");
  const setText = (key: string) => (text: string) =>
    setTexts((current) => ({ ...current, [key]: text }));
  const openThread = (key: string) => {
    const same = open?.kind === "thread" && open.key === key;
    setOpen(same ? undefined : { kind: "thread", key });
  };
  const jump = (entryId: number) => {
    close();
    rich?.openMessageRef({ kind: "message", entryId });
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

  function card() {
    if (!open) return;
    if (open.kind === "list")
      return (
        <CardShell label={t("File conversations")} title={t("File conversations")} close={close}>
          <ul className="thread-list scroll">
            {loose.map((thread) => (
              <li key={thread.key}>
                <button type="button" onClick={() => openThread(thread.key)}>
                  <strong>{passageLabel(thread)}</strong>
                  <span>{thread.turns[0]?.question}</span>
                  {thread.root.excerpt && kind !== "whole" && (
                    <em>{t("The quoted text has changed")}</em>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </CardShell>
      );
    if (open.kind === "ask") {
      const { item } = open;
      const key = JSON.stringify(item);
      const withText = (feedback: string) => ({ ...item, ...(feedback && { feedback }) });
      return (
        <PlacedCard
          key={key}
          spot={spots.get(ASKING)}
          frame={frame.current}
          label={t("Ask Router")}
          title={passageLabel({ root: item })}
          close={close}
        >
          <AskField
            focus
            label={t(item.excerpt ? "Ask about this passage…" : "Ask about this file…")}
            text={texts[key] ?? ""}
            setText={setText(key)}
            submit={(text) => {
              const next = withText(text);
              ask(next);
              setText(key)("");
              setOpen({ kind: "thread", key: threadKey(threads, next), asked: true });
            }}
            submitDraft={(text) => {
              if (!draft(withText(text))) return;
              setText(key)("");
              close();
            }}
          />
        </PlacedCard>
      );
    }
    if (!shown) return;
    const target = replyTarget(shown);
    const { source, excerpt } = shown.root;
    return (
      <PlacedCard
        key={shown.key}
        spot={spots.get(shown.key)}
        frame={frame.current}
        label={t("Conversation about {passage}", { passage: passageLabel(shown) })}
        title={passageLabel(shown)}
        actions={target !== undefined && <JumpToRouter open={() => jump(target)} />}
        close={close}
      >
        <ThreadTurns thread={shown} retry={retry} discard={discard} />
        <AskField
          focus={open.asked || matchMedia("(pointer: fine)").matches}
          label={t("Follow up…")}
          text={texts[shown.key] ?? ""}
          setText={setText(shown.key)}
          blocked={target === undefined ? t("Waiting for the Router to receive this…") : undefined}
          submit={(feedback) => {
            ask({ source, excerpt, feedback, replyTo: `eevee:m-${target}` });
            setText(shown.key)("");
          }}
        />
      </PlacedCard>
    );
  }

  return (
    <div
      ref={frame}
      className="document-body"
      data-card={
        open !== undefined && (open.kind === "ask" ? !!open.item.excerpt : !!shown?.root.excerpt)
      }
      data-active={active}
    >
      {/* biome-ignore lint/a11y/noStaticElementInteractions: markers offer the same threads to the keyboard. */}
      {/* biome-ignore lint/a11y/useKeyWithClickEvents: markers offer the same threads to the keyboard. */}
      <div
        ref={view}
        className="document-view"
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("a, button, input")) return;
          if (!window.getSelection()?.isCollapsed) return;
          const id = passageAt(found.current, event.clientX, event.clientY);
          if (threads.some(({ key }) => key === id) && id && id !== shown?.key) openThread(id);
        }}
      >
        {children}
      </div>
      {active && (
        <>
          {markers.map(({ thread, top }) => (
            <button
              key={thread.key}
              type="button"
              className="thread-marker"
              style={{ top }}
              aria-expanded={thread.key === shown?.key}
              aria-label={t("Conversation about {passage}", { passage: passageLabel(thread) })}
              title={thread.turns[0]?.question}
              data-answering={isAnswering(thread)}
              onClick={() => openThread(thread.key)}
            >
              <MessageSquareText />
              {thread.turns.length > 1 && <span>{thread.turns.length}</span>}
            </button>
          ))}
          <div
            className="document-ask"
            data-kind={kind}
            hidden={open !== undefined && !shown?.root.excerpt}
          >
            <button
              type="button"
              data-ask-document
              title={shortcutHint(t("Ask about this file…"), "composer")}
              onClick={() => setOpen({ kind: "ask", item: whole })}
            >
              <MessageSquareText />
              {t("Ask Router…")}
            </button>
            {loose.length > 0 && (
              <button
                type="button"
                aria-label={t("File conversations")}
                title={t("File conversations")}
                data-answering={loose.some(isAnswering)}
                onClick={() => setOpen({ kind: "list" })}
              >
                <MessagesSquare />
                {loose.length}
              </button>
            )}
          </div>
          {card()}
        </>
      )}
    </div>
  );
}
