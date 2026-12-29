import {
  createContext,
  type ReactNode,
  type RefObject,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useEscapeLayer } from "./escape-stack.ts";
import { blockText } from "./genui/block-text.ts";
import type { ReadReply } from "./genui/readable.ts";
import { useI18n } from "./i18n.tsx";
import type { TranscriptItem } from "./transcript.ts";
import { type SupplementMatch, supplementMatches } from "./transcript-targets.ts";
import { Empty } from "./ui.tsx";

type Result = Pick<SupplementMatch, "key" | "label" | "excerpt"> & { show: () => void };
type Search = (query: string) => Result[];
const Supplement = createContext<RefObject<Search | null> | null>(null);

export function TranscriptSupplementProvider({ children }: { children: ReactNode }) {
  const search = useRef<Search>(null);
  return <Supplement value={search}>{children}</Supplement>;
}

function* mountedBlocks(frame: HTMLElement | null) {
  if (!frame) return;
  for (const block of frame.querySelectorAll<HTMLElement>(".message .genui")) {
    const key = block.closest<HTMLElement>(".message[data-transcript-key]")?.dataset.transcriptKey;
    const text = blockText(block)?.current();
    if (key && text) yield { key, block, text };
  }
}

export function useTranscriptSupplement(
  enabled: boolean,
  hidden: boolean,
  frame: RefObject<HTMLElement | null>,
  read: ReadReply,
  prefix: readonly TranscriptItem[],
  tail: readonly TranscriptItem[],
) {
  const search = useContext(Supplement);
  const [active, show] = useState<{ match: SupplementMatch; query: string }>();
  useImperativeHandle(
    enabled ? search : null,
    () => (query: string) => {
      const rows = tail.length ? prefix.concat(tail) : prefix;
      const hits = supplementMatches(rows, query, read, mountedBlocks(frame.current));
      return Array.from(new Map(hits.map((hit) => [hit.key, hit])).values())
        .slice(-8)
        .reverse()
        .map(({ block, ...match }) => {
          const element = block && new WeakRef(block);
          return {
            ...match,
            show: () => show({ match: { ...match, block: element?.deref() }, query }),
          };
        });
    },
    [prefix, tail, frame, read],
  );
  const dismiss = useCallback(() => show(undefined), []);
  useEscapeLayer(!!active && !hidden, dismiss);
  useLayoutEffect(() => {
    if (hidden) show(undefined);
  }, [hidden]);
  useLayoutEffect(() => {
    if (active?.match.block && !active.match.block.isConnected) show(undefined);
  });
  useLayoutEffect(() => {
    const node = frame.current;
    if (!active || !node) return;
    node.addEventListener("click", dismiss, { once: true });
    return () => node.removeEventListener("click", dismiss);
  }, [active, frame, dismiss]);
  return { active, dismiss };
}

export function TranscriptSupplement({ query, onClose }: { query: string; onClose: () => void }) {
  const search = useContext(Supplement);
  const { t } = useI18n();
  const [results, setResults] = useState<Result[]>([]);
  useLayoutEffect(() => {
    setResults(search?.current?.(query) ?? []);
  }, [search, query]);
  if (!results.length) return <Empty>{t("No matching history.")}</Empty>;
  return (
    <div className="transcript-supplement">
      {results.map((result) => (
        <button
          key={result.key}
          type="button"
          onClick={() => {
            result.show();
            onClose();
          }}
        >
          <span>{t(result.label)}</span>
          <span>{result.excerpt}</span>
        </button>
      ))}
    </div>
  );
}
