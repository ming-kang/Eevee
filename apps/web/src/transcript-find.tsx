import {
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useOverlay } from "./escape-stack.ts";
import { FindBar } from "./find-bar.tsx";
import { useFindShortcut } from "./find-shortcut.ts";
import type { ReadReply } from "./genui/readable.ts";
import { useI18n } from "./i18n.tsx";
import type { TranscriptItem } from "./transcript.ts";
import { useTranscriptSupplement } from "./transcript-supplement.tsx";
import { type FindMatch, findMatches } from "./transcript-targets.ts";

export function useTranscriptFind(
  findRef: Ref<() => void> | undefined,
  hidden: boolean,
  incomplete: boolean,
  read: ReadReply,
  prefix: readonly TranscriptItem[],
  tail: readonly TranscriptItem[],
  chat: boolean,
  searchHistory?: (search: string) => void,
) {
  const { t, locale } = useI18n();
  const frame = useRef<HTMLDivElement>(null);
  const { active: supplement, dismiss } = useTranscriptSupplement(
    chat,
    hidden,
    frame,
    read,
    prefix,
    tail,
  );
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selection, select] = useState<FindMatch>();
  const findInput = useRef<HTMLInputElement>(null);
  const attachInput = useCallback((input: HTMLInputElement | null) => {
    findInput.current = input;
    input?.focus({ preventScroll: true });
  }, []);
  const previousFocus = useRef<HTMLElement | null>(null);

  const prefixMatches = useMemo(
    () => (findOpen ? findMatches(prefix, query, locale, read) : []),
    [findOpen, prefix, query, locale, read],
  );
  const tailMatches = useMemo(
    () => (findOpen ? findMatches(tail, query, locale, read) : []),
    [findOpen, tail, query, locale, read],
  );

  const matches = useMemo(
    () => (tailMatches.length ? prefixMatches.concat(tailMatches) : prefixMatches),
    [prefixMatches, tailMatches],
  );
  const matchCount = matches.length;
  const currentIndex = selection
    ? Math.max(
        0,
        matches.findIndex(
          (item) =>
            item.key === selection.key &&
            item.occurrence === selection.occurrence &&
            item.questionIndex === selection.questionIndex,
        ),
      )
    : 0;
  const match = matches[currentIndex];
  useEffect(() => {
    if (match && !selection) select(match);
  }, [match, selection]);
  function moveMatch(direction: number) {
    if (matchCount) select(matches[(currentIndex + matchCount + direction) % matchCount]);
  }

  const openFind = useCallback(() => {
    if (chat) return searchHistory?.("");
    if (findInput.current) {
      findInput.current.focus();
      findInput.current.select();
      return;
    }
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFindOpen(true);
  }, [chat, searchHistory]);
  useImperativeHandle(findRef, () => openFind, [openFind]);

  function closeFind() {
    setFindOpen(false);
    previousFocus.current?.focus({ preventScroll: true });
  }
  useOverlay(findOpen && !hidden, closeFind);

  useFindShortcut(frame, !hidden && (!chat || !!searchHistory), openFind);
  useLayoutEffect(() => {
    if (findOpen) {
      findInput.current?.focus();
      findInput.current?.select();
    }
  }, [findOpen]);

  const bar = findOpen ? (
    <FindBar
      input={attachInput}
      name="conversationFind"
      label={t("Find in conversation")}
      placeholder={t(incomplete ? "Find in loaded messages" : "Find in conversation")}
      query={query}
      change={(next) => {
        setQuery(next);
        select(undefined);
      }}
      current={currentIndex}
      count={matchCount}
      move={moveMatch}
      close={closeFind}
    />
  ) : null;
  return {
    frame,
    bar,
    match: supplement?.match ?? match,
    query: supplement?.query ?? query,
    dismissSupplement: supplement ? dismiss : undefined,
    openFind,
  };
}
