import type { MemoryOverviewResponse, MemoryZoomNode } from "@eevee/protocol";
import { ChevronRight } from "lucide-react";
import { useEffect, useState } from "react";
import { api, errorMessage } from "../api.ts";
import { useI18n } from "../i18n.tsx";
import type { LocaleKey } from "../i18n-core.ts";
import { Empty, ErrorLine } from "../ui.tsx";
import { type NodeKind, needsRefresh, nodeKind, spanLabel, viewLine } from "./core.ts";
import { useTime } from "./use-time.ts";

const KIND_LABELS: Readonly<Record<NodeKind, LocaleKey>> = {
  raw: "Raw",
  concat: "Joined",
  summary: "Summarized",
  pending: "Awaiting summary",
  blocked: "Waiting for parts",
};

type BranchState = {
  readonly key: string;
  readonly nodes?: readonly MemoryZoomNode[];
  readonly error: string;
};

function NodeRow({
  projectId,
  span,
  head,
  text,
  kind,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  span: string;
  head: string;
  text: string;
  kind?: NodeKind;
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const label = spanLabel(span);
  const leaf = label?.size === 1;
  return (
    <li className="memory-node" data-kind={kind}>
      <button
        type="button"
        className="memory-node-main"
        aria-expanded={leaf ? undefined : open}
        aria-current={leaf && selected === label?.start}
        onClick={() => {
          if (label === undefined) return;
          if (leaf) openLeaf(label.start);
          else setOpen(!open);
        }}
      >
        <span className="memory-node-head">
          {!leaf && <ChevronRight aria-hidden="true" data-open={open || undefined} />}
          <span className="memory-node-label">{head}</span>
          {kind && <span className="memory-chip">{t(KIND_LABELS[kind])}</span>}
        </span>
        <span className="memory-node-text">{text}</span>
      </button>
      {open && label !== undefined && (
        <BranchChildren
          projectId={projectId}
          span={label.label}
          parentKind={kind}
          version={version}
          selected={selected}
          openLeaf={openLeaf}
        />
      )}
    </li>
  );
}

export function ZoomNodes({
  projectId,
  nodes,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  nodes: readonly MemoryZoomNode[];
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  return (
    <ul className="memory-nodes">
      {nodes.map((node) => (
        <NodeRow
          key={node.span}
          projectId={projectId}
          span={node.span}
          head={node.head}
          text={node.text}
          kind={nodeKind(node)}
          version={version}
          selected={selected}
          openLeaf={openLeaf}
        />
      ))}
    </ul>
  );
}

function BranchChildren({
  projectId,
  span,
  parentKind,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  span: string;
  parentKind?: NodeKind;
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const key = `${projectId}\0${span}`;
  const [state, setState] = useState<BranchState>();
  const nodes = state?.key === key ? state.nodes : undefined;
  const error = state?.key === key ? state.error : "";
  const refresh = needsRefresh(parentKind, nodes);
  useEffect(() => {
    if (!refresh) return;
    void version;
    const controller = new AbortController();
    api.zoomProjectMemory(projectId, { span }, controller.signal).then(
      (result) => {
        if (controller.signal.aborted) return;
        setState((previous) => {
          const nextNodes =
            result.kind === "branch"
              ? result.nodes
              : previous?.key === key
                ? previous.nodes
                : undefined;
          return {
            key,
            ...(nextNodes === undefined ? {} : { nodes: nextNodes }),
            error: "",
          };
        });
      },
      (cause) => {
        if (controller.signal.aborted) return;
        setState((previous) => ({
          key,
          ...(previous?.key === key && previous.nodes !== undefined
            ? { nodes: previous.nodes }
            : {}),
          error: errorMessage(cause),
        }));
      },
    );
    return () => controller.abort();
  }, [key, projectId, span, version, refresh]);
  if (error) return <ErrorLine message={error} />;
  if (nodes === undefined) return <p className="memory-loading">{t("Loading…")}</p>;
  return (
    <ZoomNodes
      projectId={projectId}
      nodes={nodes}
      version={version}
      selected={selected}
      openLeaf={openLeaf}
    />
  );
}

export function LastView({
  projectId,
  overview,
  version,
  selected,
  openLeaf,
}: {
  projectId: string;
  overview: MemoryOverviewResponse | undefined;
  version: number;
  selected: number | undefined;
  openLeaf: (leafId: number) => void;
}) {
  const { t } = useI18n();
  const time = useTime();
  const view = overview?.lastView;
  if (view === undefined) return <Empty>{t("No compaction has used memory yet.")}</Empty>;
  return (
    <div className="stack">
      <p className="memory-caption">
        {t("Injected at {time}, entry #{entry}", { time: time(view.at), entry: view.entryId })}
      </p>
      <ul className="memory-nodes">
        {view.lines.map((raw, index) => {
          const line = viewLine(raw);
          return (
            <NodeRow
              // biome-ignore lint/suspicious/noArrayIndexKey: compaction view lines are a fixed positional snapshot.
              key={`${line.span?.label ?? "line"}-${index}`}
              projectId={projectId}
              span={line.span?.label ?? raw}
              head={line.head}
              text={line.text}
              version={version}
              selected={selected}
              openLeaf={openLeaf}
            />
          );
        })}
      </ul>
      {view.opening !== undefined && (
        <section className="memory-opening">
          <h3>{t("Working state at compaction")}</h3>
          <pre>{view.opening}</pre>
        </section>
      )}
    </div>
  );
}
