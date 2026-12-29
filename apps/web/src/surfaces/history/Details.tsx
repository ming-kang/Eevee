import {
  extractContentText,
  isCompactionEntry,
  type ProjectId,
  parseCompaction,
  type TreeToolSummary,
} from "@eevee/protocol";
import { ChevronFirst, ChevronLast, ChevronLeft, ChevronRight } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { client } from "../../lib/client.ts";
import { useQuery } from "../../lib/use-query.ts";
import { ImageGallery } from "../../render/ImageGallery.tsx";
import { MarkdownView } from "../../render/MarkdownView.tsx";
import { Button, ErrorBanner, IconButton, Spinner } from "../../ui/index.ts";
import { messageAttachments } from "../chat/messages.ts";
import { CopyText, MarkedText } from "./Content.tsx";
import { matches } from "./history.ts";
import { useLabels } from "./labels.ts";
import {
  type Origin,
  readEntry,
  readTool,
  resultInfo,
  type Target,
  type ToolRecord,
  textParts,
} from "./lookup.ts";

type Props = { projectId: ProjectId; target: Target; active: boolean };
type Part = "arguments" | "output" | "call" | "result";

function TextSection({
  part,
  text,
  terms,
  origin,
  record,
}: {
  part: Part;
  text: string;
  terms: readonly string[];
  origin: Origin;
  record: ToolRecord;
}) {
  const t = useLabels();
  const parts = useMemo(() => textParts(text), [text]);
  const [selected, setSelected] = useState(() =>
    terms.length
      ? Math.max(
          0,
          parts.findIndex((part) => matches(part, terms).length > 0),
        )
      : 0,
  );
  const page = Math.min(selected, parts.length - 1);
  const end = parts.length - 1;
  const section = useRef<HTMLElement>(null);
  function show(index: number) {
    setSelected(index);
    section.current?.scrollIntoView({ block: "start" });
  }
  return (
    <section className="hs-block" ref={section}>
      <header>
        <strong>{t[part]}</strong>
        <CopyText text={text} />
        {parts.length > 1 && (
          <>
            <IconButton size="sm" aria-label={t.first} disabled={!page} onClick={() => show(0)}>
              <ChevronFirst size={14} />
            </IconButton>
            <IconButton
              size="sm"
              aria-label={t.earlier}
              disabled={!page}
              onClick={() => show(page - 1)}
            >
              <ChevronLeft size={14} />
            </IconButton>
            <span>{t.parts(page + 1, parts.length)}</span>
            <IconButton
              size="sm"
              aria-label={t.later}
              disabled={page === end}
              onClick={() => show(page + 1)}
            >
              <ChevronRight size={14} />
            </IconButton>
            <IconButton
              size="sm"
              aria-label={t.last}
              disabled={page === end}
              onClick={() => show(end)}
            >
              <ChevronLast size={14} />
            </IconButton>
          </>
        )}
      </header>
      <pre
        data-entry-id={origin.entryId}
        data-conversation-id={record.conversationId}
        data-tool-call-id={record.tool.id}
        data-tool-model-index={origin.modelIndex}
        data-tool-part={part}
      >
        <MarkedText text={parts[page] ?? ""} terms={terms} />
      </pre>
    </section>
  );
}

function RawEvidence({ record, terms }: { record: ToolRecord; terms: readonly string[] }) {
  const t = useLabels();
  const [open, setOpen] = useState(false);
  const { result } = record;
  return (
    <details
      className="hs-raw"
      open={open}
      onToggle={(event) => {
        if (event.target === event.currentTarget) setOpen(event.currentTarget.open);
      }}
    >
      <summary>{t.details}</summary>
      {open && (
        <>
          <TextSection
            part="call"
            text={JSON.stringify(record.rawCall ?? record.tool, null, 2)}
            terms={terms}
            origin={record}
            record={record}
          />
          {result && (
            <TextSection
              part="result"
              text={JSON.stringify(
                { message: result.message, diagnostics: result.diagnostics },
                null,
                2,
              )}
              terms={terms}
              origin={result}
              record={record}
            />
          )}
        </>
      )}
    </details>
  );
}

export function ToolDetails({
  projectId,
  target,
  tool,
  terms,
  active,
}: Props & { tool: TreeToolSummary; terms: readonly string[] }) {
  const t = useLabels();
  const [previous, setPrevious] = useState<ToolRecord>();
  const { data, error, refresh, loading } = useQuery(
    JSON.stringify([projectId, target, tool.id, previous?.next]),
    active,
    async (signal) => ({
      record: await readTool(
        (options) => client.listAgentEntries(projectId, { kind: "router" }, options),
        target,
        tool.id,
        signal,
        previous,
      ),
    }),
  );
  const record = data?.record ?? previous;
  if (!record) {
    if (error !== undefined) return <ErrorBanner error={error} onRetry={refresh} />;
    return data ? <ErrorBanner error={t.unavailable} onRetry={refresh} /> : <Spinner />;
  }
  const { result, next } = record;
  const message = result?.message;
  const output = extractContentText(message?.content);
  const { images } = messageAttachments(projectId, undefined, message?.content, t.attachment);
  const { path, partial, exitCode } = resultInfo(result);
  const duration = message?.durationMs;
  const status = [
    duration !== undefined && duration >= 0 ? `${Math.round(duration)} ms` : "",
    exitCode !== undefined ? `${t.exit} ${exitCode}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="hs-detail">
      {record.error && <ErrorBanner error={record.error} />}
      {message?.isError && !record.error && <strong className="hs-failed">{t.failed}</strong>}
      {status && <span className="hs-call-meta">{status}</span>}
      <TextSection
        part="arguments"
        text={JSON.stringify(record.tool.arguments, null, 2)}
        terms={terms}
        origin={record}
        record={record}
      />
      {result && output && (
        <TextSection part="output" text={output} terms={terms} origin={result} record={record} />
      )}
      {result && !output && !images.length && <p>{t.emptyOutput}</p>}
      <ImageGallery images={images} />
      {partial && <p className="hs-partial">{t.partial}</p>}
      {path && (
        <p>
          {t.fullPath} · <code>{path}</code> <CopyText text={path} />
        </p>
      )}
      <RawEvidence record={record} terms={terms} />
      {error !== undefined ? (
        <ErrorBanner error={error} onRetry={refresh} />
      ) : loading ? (
        <Spinner />
      ) : next ? (
        <Button size="sm" onClick={() => setPrevious(record)}>
          <span>{t.moreOutput}</span>
        </Button>
      ) : (
        !result && (
          <p>
            {t.noResult}{" "}
            <Button size="sm" onClick={() => (previous ? setPrevious(undefined) : refresh())}>
              <span>{t.reload}</span>
            </Button>
          </p>
        )
      )}
    </div>
  );
}

export function SummaryDetails({ projectId, target, active }: Props) {
  const t = useLabels();
  const { data, error, refresh } = useQuery(
    JSON.stringify([projectId, target]),
    active,
    async (signal) => {
      const row = await readEntry(
        (options) => client.listAgentEntries(projectId, { kind: "router" }, options),
        target,
        signal,
      );
      const raw = row && isCompactionEntry(row) ? extractContentText(row.model?.[0]?.content) : "";
      return { summary: raw && parseCompaction(raw) };
    },
  );
  if (error !== undefined) return <ErrorBanner error={error} onRetry={refresh} />;
  if (!data) return <Spinner />;
  if (!data.summary) return <ErrorBanner error={t.unavailable} onRetry={refresh} />;
  const { summary } = data;
  return (
    <div className="hs-detail">
      <div data-entry-id={target.entryId} data-conversation-id={target.conversationId}>
        <MarkdownView projectId={projectId} text={summary.text} />
      </div>
      {summary.sections.map((section) => (
        <details key={section.kind}>
          <summary>{section.ticketId ?? section.kind}</summary>
          <div data-entry-id={target.entryId} data-conversation-id={target.conversationId}>
            <MarkdownView text={section.text} projectId={projectId} />
          </div>
        </details>
      ))}
      {!!summary.files?.paths.length && <pre>{summary.files.paths.join("\n")}</pre>}
    </div>
  );
}
