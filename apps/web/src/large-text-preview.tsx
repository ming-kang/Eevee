import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from "lucide-react";
import { type ReactNode, useCallback, useLayoutEffect, useRef, useState } from "react";
import { useQuery, workspaceFetch } from "./api.ts";
import {
  decodeText,
  formatBytes,
  looksBinary,
  PAGE_BYTES,
  textPageRange,
  textPages,
  trimTextPage,
} from "./document-text.ts";
import { useI18n } from "./i18n.tsx";
import type { LocaleKey } from "./i18n-core.ts";
import { Loading } from "./ui.tsx";

const ATTEMPTS = 3;
const PINNED_PX = 12;

type Part = { readonly text?: string; readonly page: number; readonly size: number };

async function readPart(
  url: string,
  wanted: number | "last",
  expected: number,
  signal: AbortSignal,
): Promise<Part> {
  let size = expected;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const page = wanted === "last" ? textPages(size) - 1 : Math.min(wanted, textPages(size) - 1);
    const { from, to } = textPageRange(page, size);
    const response = await workspaceFetch(url, {
      signal,
      cache: "no-store",
      headers: { Range: `bytes=${from}-${to}` },
    });
    const total = Number(response.headers.get("Content-Range")?.split("/")[1]);
    if (response.status !== 206 && response.status !== 416) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
    }
    if (response.status === 416 || (total !== size && attempt < ATTEMPTS - 1)) {
      await response.body?.cancel();
      if (total === 0) return { page: 0, size: 0, text: "" };
      size = total;
      continue;
    }
    const bytes = trimTextPage(new Uint8Array(await response.arrayBuffer()), page, size);
    return {
      page,
      size,
      ...(!looksBinary(bytes) && { text: decodeText(bytes)?.text }),
    };
  }
  throw new Error("The file keeps changing");
}

export function LargeTextPreview({
  url,
  size,
  revision,
  wrap,
  start = 0,
  label = "Large file ({size}) · Part {page} of {count}",
  render = (text) => text,
  failed,
  unreadable,
}: {
  url: string;
  size: number;
  revision: number;
  wrap: boolean;
  start?: 0 | "last";
  label?: LocaleKey;
  render?: (text: string) => ReactNode;
  failed: ReactNode;
  unreadable: ReactNode;
}) {
  const { t } = useI18n();
  const [wanted, setWanted] = useState<number | "last">(start);
  const [shown, setShown] = useState<Part>();
  const view = useRef<HTMLDivElement>(null);
  const expected = Math.max(size, PAGE_BYTES);
  const load = useCallback(
    (signal: AbortSignal) => readPart(url, wanted, expected, signal),
    [url, wanted, expected],
  );
  const { data, error } = useQuery(load, revision);
  if (data && data !== shown) setShown(data);
  const placed = useRef<number | "last">(0);
  const pinned = useRef(false);
  useLayoutEffect(() => {
    if (!shown || !data) return;
    const moved = placed.current !== wanted;
    placed.current = wanted;
    if (moved && wanted !== "last") view.current?.scrollTo({ top: 0 });
    else if (wanted === "last" && (moved || pinned.current))
      view.current?.scrollTo({ top: view.current.scrollHeight });
  }, [data, shown, wanted]);
  if (error) return failed;
  if (!shown) return <Loading />;
  if (shown.text === undefined) return unreadable;
  const count = textPages(shown.size);
  const steps = [
    ["First part", ChevronFirst, 0, shown.page === 0],
    ["Previous part", ChevronLeft, shown.page - 1, shown.page === 0],
    ["Next part", ChevronRight, shown.page + 1, shown.page >= count - 1],
    ["Jump to the end", ChevronLast, "last", shown.page >= count - 1],
  ] as const;
  return (
    <div className="large-text">
      <div className="large-text-bar" role="status">
        <span>
          {count === 1
            ? formatBytes(shown.size)
            : t(label, { size: formatBytes(shown.size), page: shown.page + 1, count })}
        </span>
        <div hidden={count === 1}>
          {steps.map(([label, Icon, target, disabled]) => (
            <button
              key={label}
              type="button"
              className="icon"
              aria-label={t(label)}
              title={t(label)}
              aria-busy={!data}
              disabled={disabled}
              onClick={() => setWanted(target)}
            >
              <Icon />
            </button>
          ))}
        </div>
      </div>
      <div
        className="scroll large-text-body"
        ref={view}
        onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
          pinned.current = scrollHeight - scrollTop - clientHeight < PINNED_PX;
        }}
      >
        <pre data-wrap={wrap}>{render(shown.text)}</pre>
      </div>
    </div>
  );
}
