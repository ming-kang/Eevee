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
import { answersFind } from "./find-shortcut.ts";
import type { ReadReply } from "./genui/readable.ts";
import { useI18n } from "./i18n.tsx";
import type { TranscriptItem } from "./transcript.ts";
import { type FindMatch, findMatches } from "./transcript-targets.ts";

export function useTranscriptFind(
  findRef: Ref<() => void> | undefined,
  hidden: boolean,
  incomplete: boolean,
  read: ReadReply,
  prefix: readonly TranscriptItem[],
  tail: readonly TranscriptItem[],
  searchHistory?: (search: string) => void,
) {
  const { t, locale } = useI18n();
  const frame = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selection, select] = useState<FindMatch>();
  const findInput = useRef<HTMLInputElement>(null);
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
    if (findInput.current) {
      findInput.current.focus();
      findInput.current.select();
      return;
    }
    previousFocus.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setFindOpen(true);
  }, []);
  useImperativeHandle(findRef, () => openFind, [openFind]);

  function closeFind() {
    setFindOpen(false);
    previousFocus.current?.focus({ preventScroll: true });
  }
  useOverlay(findOpen && !hidden, closeFind);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (!answersFind(event, frame.current)) return;
      event.preventDefault();
      openFind();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [openFind]);
  useLayoutEffect(() => {
    if (findOpen) {
      findInput.current?.focus();
      findInput.current?.select();
    }
  }, [findOpen]);

  const bar = findOpen ? (
    <FindBar
      input={findInput}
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
      searchHistory={
        searchHistory &&
        (() => {
          closeFind();
          searchHistory(query.trim());
        })
      }
      close={closeFind}
    />
  ) : null;
  return { frame, bar, match, query };
}
