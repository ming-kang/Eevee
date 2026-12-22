import { ChevronDown, ChevronUp, Search, X } from "lucide-react";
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
import { useEscapeLayer } from "./escape-stack.ts";
import { useI18n } from "./i18n.tsx";
import type { TranscriptItem } from "./transcript.ts";
import { type FindMatch, findMatches } from "./transcript-targets.ts";

export function useTranscriptFind(
  findRef: Ref<() => void> | undefined,
  hidden: boolean,
  incomplete: boolean,
  prefix: readonly TranscriptItem[],
  tail: readonly TranscriptItem[],
) {
  const { t, locale } = useI18n();
  const frame = useRef<HTMLDivElement>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [selection, select] = useState<FindMatch>();
  const findInput = useRef<HTMLInputElement>(null);
  const previousFocus = useRef<HTMLElement | null>(null);

  const prefixMatches = useMemo(
    () => (findOpen ? findMatches(prefix, query, locale) : []),
    [findOpen, prefix, query, locale],
  );
  const tailMatches = useMemo(
    () => (findOpen ? findMatches(tail, query, locale) : []),
    [findOpen, tail, query, locale],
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
  useEscapeLayer(findOpen && !hidden, closeFind);

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        (!event.ctrlKey && !event.metaKey) ||
        event.altKey ||
        event.shiftKey ||
        event.key.toLowerCase() !== "f"
      )
        return;
      const visible = [...document.querySelectorAll<HTMLElement>(".transcript-frame")].filter(
        (element) => !element.closest("[hidden], [inert]") && element.clientHeight > 0,
      );
      const focused = visible.find((element) =>
        element.parentElement?.contains(document.activeElement),
      );
      if ((focused ?? visible[0]) !== frame.current) return;
      if (document.activeElement?.closest("dialog[open]")) return;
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
    <search
      className="transcript-find"
      onKeyDown={(event) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === "Enter" && event.target === findInput.current) {
          event.preventDefault();
          moveMatch(event.shiftKey ? -1 : 1);
        }
      }}
    >
      <Search aria-hidden="true" />
      <input
        ref={findInput}
        type="search"
        name="conversationFind"
        aria-label={t("Find in conversation")}
        placeholder={t(incomplete ? "Find in loaded messages" : "Find in conversation")}
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          select(undefined);
        }}
      />
      <span aria-live="polite">
        {query.trim() ? `${matchCount ? currentIndex + 1 : 0} / ${matchCount}` : ""}
      </span>
      <button
        className="transcript-action"
        type="button"
        aria-label={t("Previous match")}
        disabled={!matchCount}
        onClick={() => moveMatch(-1)}
      >
        <ChevronUp />
      </button>
      <button
        className="transcript-action"
        type="button"
        aria-label={t("Next match")}
        disabled={!matchCount}
        onClick={() => moveMatch(1)}
      >
        <ChevronDown />
      </button>
      <button
        className="transcript-action"
        type="button"
        aria-label={t("Close find")}
        onClick={closeFind}
      >
        <X />
      </button>
    </search>
  ) : null;
  return { frame, bar, match, query };
}
