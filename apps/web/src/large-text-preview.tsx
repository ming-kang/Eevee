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
import { Loading } from "./ui.tsx";

type Part = { readonly text?: string; readonly page: number; readonly size: number };

async function readPart(
  url: string,
  wanted: number | "last",
  expected: number,
  signal: AbortSignal,
): Promise<Part> {
  let size = expected;
  for (let attempt = 0; attempt < 3; attempt++) {
    const page = wanted === "last" ? textPages(size) - 1 : Math.min(wanted, textPages(size) - 1);
    const { from, to } = textPageRange(page, size);
    const response = await workspaceFetch(url, {
      signal,
      cache: "no-store",
      headers: { Range: `bytes=${from}-${to}` },
    });
    const total = Number(response.headers.get("Content-Range")?.split("/")[1]);
    if ((response.status === 206 || response.status === 416) && total !== size) {
      await response.body?.cancel();
      size = total;
      continue;
    }
    if (response.status !== 206) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status}`);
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
  failed,
  unreadable,
}: {
  url: string;
  size: number;
  revision: number;
  wrap: boolean;
  failed: ReactNode;
  unreadable: ReactNode;
}) {
  const { t } = useI18n();
  const [wanted, setWanted] = useState<number | "last">(0);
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
  useLayoutEffect(() => {
    if (!data || placed.current === wanted) return;
    placed.current = wanted;
    view.current?.scrollTo({ top: wanted === "last" ? view.current.scrollHeight : 0 });
  }, [data, wanted]);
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
          {t("Large file ({size}) · Part {page} of {count}", {
            size: formatBytes(shown.size),
            page: shown.page + 1,
            count,
          })}
        </span>
        <div>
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
      <div className="scroll large-text-body" ref={view}>
        <pre data-wrap={wrap}>{shown.text}</pre>
      </div>
    </div>
  );
}
