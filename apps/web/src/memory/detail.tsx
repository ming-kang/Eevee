import type { MemoryReportReply, MemorySearchHit, MemoryZoomResponse } from "@eevee/protocol";
import { ArrowLeft, Search } from "lucide-react";
import { type FormEvent, useEffect, useRef, useState } from "react";
import { api, errorMessage } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import type { LocaleKey } from "../i18n-core.ts";
import { Markdown } from "../markdown.tsx";
import { Empty, ErrorLine } from "../ui.tsx";
import {
  EMPTY_SEARCH,
  highlightParts,
  MEMORY_SOURCES,
  type SearchForm,
  searchQuery,
  toggleSource,
} from "./core.ts";
import { useTime } from "./use-time.ts";

type LeafPage = Extract<MemoryZoomResponse, { kind: "leaf" }>;

const SOURCE_LABELS: Readonly<Record<MemorySearchHit["source"], LocaleKey>> = {
  user: "User",
  assistant: "Assistant",
  inbox: "Inbox",
  report: "Report",
};

const AROUND = 2;

export type SearchState = {
  readonly form: SearchForm;
  readonly hits: readonly MemorySearchHit[];
  readonly nextCursor?: number;
  readonly searched: boolean;
};

function Highlighted({ hit }: { hit: MemorySearchHit }) {
  return (
    <span className="memory-snippet">
      {hit.snippetStart > 0 && "…"}
      {highlightParts(hit.snippet, hit.snippetStart, hit.matches).map((part, index) =>
        part.hit ? (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional slices of one snippet.
          <mark key={index}>{part.text}</mark>
        ) : (
          // biome-ignore lint/suspicious/noArrayIndexKey: parts are positional slices of one snippet.
          <span key={index}>{part.text}</span>
        ),
      )}
      {hit.snippetStart + hit.snippet.length < hit.length && "…"}
    </span>
  );
}

export function SearchPane({
  projectId,
  state,
  setState,
  selected,
  openLeaf,
}: {
  projectId: string;
  state: SearchState;
  setState: (next: SearchState) => void;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const time = useTime();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { form } = state;
  const setForm = (next: Partial<SearchForm>) => setState({ ...state, form: { ...form, ...next } });
  const run = async (cursor?: number) => {
    setBusy(true);
    setError("");
    try {
      const result = await api.searchProjectMemory(projectId, searchQuery(form, cursor));
      setState({
        form,
        hits: cursor === undefined ? result.hits : [...state.hits, ...result.hits],
        ...(result.nextCursor === undefined ? {} : { nextCursor: result.nextCursor }),
        searched: true,
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setBusy(false);
    }
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    void run();
  };
  return (
    <div className="memory-search stack">
      <form className="memory-search-form" onSubmit={submit}>
        <label className="memory-search-box">
          <Search aria-hidden="true" />
          <input
            name="memoryQuery"
            type="search"
            aria-label={t("Search memory")}
            placeholder={t("Search memory")}
            value={form.query}
            onChange={(event) => setForm({ query: event.target.value })}
          />
        </label>
        <fieldset className="segments" aria-label={t("Sources")}>
          {MEMORY_SOURCES.map((source) => (
            <button
              key={source}
              type="button"
              className="tab"
              aria-pressed={form.sources.includes(source)}
              onClick={() => setForm({ sources: toggleSource(form.sources, source) })}
            >
              {t(SOURCE_LABELS[source])}
            </button>
          ))}
        </fieldset>
        <input
          name="memoryTicket"
          aria-label={t("Ticket ID")}
          placeholder={t("Ticket ID")}
          value={form.ticketId}
          onChange={(event) => setForm({ ticketId: event.target.value })}
        />
        <input
          name="memorySince"
          type="date"
          aria-label={t("Since")}
          title={t("Since")}
          value={form.since}
          onChange={(event) => setForm({ since: event.target.value })}
        />
        <input
          name="memoryUntil"
          type="date"
          aria-label={t("Until")}
          title={t("Until")}
          value={form.until}
          onChange={(event) => setForm({ until: event.target.value })}
        />
        <select
          name="memoryOrder"
          aria-label={t("Order")}
          value={form.order}
          onChange={(event) =>
            setForm({ order: event.target.value === "oldest" ? "oldest" : "newest" })
          }
        >
          <option value="newest">{t("Newest first")}</option>
          <option value="oldest">{t("Oldest first")}</option>
        </select>
        <button type="submit" className="button" disabled={busy}>
          {t("Search")}
        </button>
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => setState({ form: EMPTY_SEARCH, hits: [], searched: false })}
        >
          {t("Clear")}
        </button>
      </form>
      <ErrorLine message={error} />
      {state.searched && state.hits.length === 0 && <Empty>{t("No matching memories")}</Empty>}
      <ul className="memory-hits">
        {state.hits.map((hit) => (
          <li key={hit.leafId}>
            <button
              type="button"
              className="memory-hit"
              aria-current={selected === hit.leafId}
              onClick={() => openLeaf(hit.leafId)}
            >
              <span className="memory-node-head">
                <span className="memory-node-label">
                  #{hit.leafId} {time(hit.at)}
                </span>
                <span className="memory-chip">{t(SOURCE_LABELS[hit.source])}</span>
                {hit.ticketIds.map((id) => (
                  <span key={id} className="memory-ref">
                    {id}
                  </span>
                ))}
              </span>
              <Highlighted hit={hit} />
            </button>
          </li>
        ))}
      </ul>
      {state.nextCursor !== undefined && (
        <button
          type="button"
          className="button memory-more"
          disabled={busy}
          onClick={() => void run(state.nextCursor)}
        >
          {t("Load more")}
        </button>
      )}
    </div>
  );
}

function WorkerReply({ projectId, leafId }: { projectId: string; leafId: number }) {
  const { t } = useI18n();
  const time = useTime();
  const [reply, setReply] = useState<MemoryReportReply>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const controllerRef = useRef<AbortController | undefined>(undefined);

  useEffect(
    () => () => {
      controllerRef.current?.abort();
      controllerRef.current = undefined;
    },
    [],
  );

  if (reply === undefined)
    return (
      <div className="stack">
        <button
          type="button"
          className="button memory-more"
          disabled={busy}
          onClick={() => {
            controllerRef.current?.abort();
            const controller = new AbortController();
            controllerRef.current = controller;
            setBusy(true);
            setError("");
            api.getProjectMemoryReply(projectId, leafId, controller.signal).then(
              (result) => {
                if (controller.signal.aborted) return;
                controllerRef.current = undefined;
                setReply(result);
                setBusy(false);
              },
              (cause) => {
                if (controller.signal.aborted) return;
                controllerRef.current = undefined;
                setError(errorMessage(cause));
                setBusy(false);
              },
            );
          }}
        >
          {t("Open the Worker's original reply")}
        </button>
        <ErrorLine message={error} />
      </div>
    );
  return (
    <section className="memory-reply stack">
      <p className="memory-caption">
        {t("Worker run #{conversation}, reply entry #{entry}", {
          conversation: reply.conversationId,
          entry: reply.entryId,
        })}{" "}
        · {time(reply.at)}
      </p>
      <Markdown source={reply.text} />
    </section>
  );
}

export function LeafDetail({
  projectId,
  leafId,
  openLeaf,
  openTicket,
  back,
}: {
  projectId: string;
  leafId: number;
  openLeaf: (leafId: number) => void;
  openTicket: (ticketId: string) => void;
  back: () => void;
}) {
  const { t } = useI18n();
  const time = useTime();
  const [offsets, setOffsets] = useState<number[]>([0]);
  const [page, setPage] = useState<LeafPage>();
  const [error, setError] = useState("");
  const [showReport, setShowReport] = useState(false);
  const offset = offsets.at(-1) ?? 0;
  useEffect(() => {
    const controller = new AbortController();
    api
      .zoomProjectMemory(
        projectId,
        { span: String(leafId), around: AROUND, ...(offset === 0 ? {} : { offset }) },
        controller.signal,
      )
      .then(
        (result) => {
          if (controller.signal.aborted) return;
          if (result.kind === "leaf") setPage(result);
          setError("");
        },
        (cause) => {
          if (!controller.signal.aborted) setError(errorMessage(cause));
        },
      );
    return () => controller.abort();
  }, [projectId, leafId, offset]);
  const leaf = page?.leaf;
  const preview = (items: LeafPage["before"]) =>
    items.map((item) => (
      <li key={item.leafId}>
        <button type="button" className="memory-hit" onClick={() => openLeaf(item.leafId)}>
          <span className="memory-node-head">
            <span className="memory-node-label">
              #{item.leafId} {time(item.at)}
            </span>
            <span className="memory-chip">{t(SOURCE_LABELS[item.source])}</span>
          </span>
          <span className="memory-snippet">{item.preview}</span>
        </button>
      </li>
    ));
  return (
    <article className="memory-detail stack">
      <button type="button" className="memory-back" onClick={back}>
        <ArrowLeft aria-hidden="true" /> {t("Back to list")}
      </button>
      <ErrorLine message={error} />
      {leaf === undefined || leaf.leafId !== leafId ? (
        !error && <p className="memory-loading">{t("Loading…")}</p>
      ) : (
        <>
          {page && page.before.length > 0 && (
            <ul className="memory-hits memory-around">{preview(page.before)}</ul>
          )}
          <header className="memory-detail-head">
            <span className="memory-node-label">
              #{leaf.leafId} {time(leaf.at)}
            </span>
            <span className="memory-chip">{t(SOURCE_LABELS[leaf.source])}</span>
            {leaf.ticketIds.map((id) => (
              <button key={id} type="button" className="memory-ref" onClick={() => openTicket(id)}>
                {id}
              </button>
            ))}
            {leaf.inboxId !== undefined && <span className="memory-ref">{leaf.inboxId}</span>}
          </header>
          {leaf.report !== undefined && (
            <div className="memory-actions">
              <button
                type="button"
                className="button"
                aria-pressed={showReport}
                onClick={() => setShowReport(!showReport)}
              >
                {t("View delivered report")}
              </button>
              {leaf.ticketIds[0] !== undefined && (
                <button
                  type="button"
                  className="button"
                  onClick={() => openTicket(leaf.ticketIds[0] as string)}
                >
                  {t("Open current Ticket")}
                </button>
              )}
            </div>
          )}
          {showReport && leaf.report !== undefined ? (
            <section className="memory-report stack">
              <Markdown source={leaf.text} />
              {leaf.report.answerEntryId === undefined ? (
                <p className="memory-caption">
                  {t("Worker run #{conversation}", { conversation: leaf.report.conversationId })}
                </p>
              ) : (
                <WorkerReply
                  key={`${projectId}:${leaf.leafId}`}
                  projectId={projectId}
                  leafId={leaf.leafId}
                />
              )}
            </section>
          ) : (
            <div className="memory-text">{leaf.text}</div>
          )}
          {(offset > 0 || leaf.nextOffset !== undefined) && (
            <div className="memory-actions">
              <button
                type="button"
                className="button"
                disabled={offset === 0}
                onClick={() => setOffsets(offsets.slice(0, -1))}
              >
                {t("Previous page")}
              </button>
              <button
                type="button"
                className="button"
                disabled={leaf.nextOffset === undefined}
                onClick={() => {
                  if (leaf.nextOffset !== undefined) setOffsets([...offsets, leaf.nextOffset]);
                }}
              >
                {t("Next page")}
              </button>
            </div>
          )}
          {page && page.after.length > 0 && (
            <ul className="memory-hits memory-around">{preview(page.after)}</ul>
          )}
        </>
      )}
    </article>
  );
}
