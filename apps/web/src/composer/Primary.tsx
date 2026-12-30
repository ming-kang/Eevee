import { agentStateOf, type ConversationViewPayload, type ProjectId } from "@eevee/protocol";
import { ArrowUp, Square } from "lucide-react";
import { useId, useMemo } from "react";
import { client } from "../lib/client.ts";
import { useQuery } from "../lib/use-query.ts";
import { IconButton, Spinner } from "../ui/index.ts";
import { contextUsage, meter, tokenSize } from "./input-model.ts";
import { useLabels } from "./labels.ts";

export function Primary({
  projectId,
  active,
  view,
  stop,
  busy,
  disabled,
  label,
  onClick,
}: {
  projectId: ProjectId;
  active: boolean;
  view?: ConversationViewPayload;
  stop: boolean;
  busy: boolean;
  disabled: boolean;
  label: string;
  onClick: () => void;
}) {
  const t = useLabels();
  const hint = useId();
  const { model, compaction } = agentStateOf(view);
  const catalog = useQuery(
    `${projectId}:model:${model?.provider}:${model?.modelId}`,
    active && !!model,
    (signal) => client.listModels({ provider: model?.provider, signal }),
  );
  const current = catalog.data?.models.find(
    (item) => item.provider === model?.provider && item.id === model.modelId,
  );
  const used = useMemo(
    () => (active && view?.entries ? contextUsage(view.entries) : undefined),
    [active, view?.entries],
  );
  const usage = meter(used, current, compaction);
  const percent = usage?.percent ?? 0;
  const tip = usage ? `${usage.percent}%/${tokenSize(usage.limit)}` : t.unavailable;
  const description = usage
    ? `${t.context} ${percent}% · ${usage.used.toLocaleString()} / ${usage.limit.toLocaleString()} tokens`
    : t.unavailable;
  return (
    <>
      <span className="cmp-primary-slot">
        <IconButton
          className="cmp-primary"
          aria-label={label}
          aria-describedby={hint}
          aria-disabled={disabled}
          aria-busy={busy}
          aria-keyshortcuts={stop ? "Control+Shift+Backspace Meta+Shift+Backspace" : "Enter"}
          title=""
          onClick={() => {
            if (!disabled) onClick();
          }}
        >
          <svg
            aria-hidden="true"
            width="40"
            height="40"
            viewBox="0 0 40 40"
            fill="none"
            strokeWidth="1.6"
          >
            <circle cx="20" cy="20" r="18.5" stroke="var(--border-strong)" />
            {percent > 0 && (
              <circle
                cx="20"
                cy="20"
                r="18.5"
                transform="rotate(-90 20 20)"
                stroke={percent >= 85 ? "var(--danger)" : "var(--accent)"}
                pathLength="100"
                strokeDasharray="100"
                strokeDashoffset={100 - percent}
                strokeLinecap="round"
              />
            )}
          </svg>
          <span className="cmp-disc" aria-hidden="true">
            {busy ? (
              <Spinner />
            ) : stop ? (
              <Square size={12} fill="currentColor" />
            ) : (
              <ArrowUp size={18} />
            )}
          </span>
        </IconButton>
        <span className="cmp-tip" aria-hidden="true">
          {tip}
        </span>
      </span>
      <span className="cmp-sr" id={hint}>
        {description}
      </span>
    </>
  );
}
