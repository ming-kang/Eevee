import type { ProjectId } from "@eevee/protocol";
import { ArrowUpRight, Link2, RotateCw, X } from "lucide-react";
import { pickLabel, useLocale } from "../../i18n.ts";
import { useQuery } from "../../lib/use-query.ts";
import { snippet } from "./history.ts";
import { useLabels } from "./labels.ts";
import { lookupMessage } from "./mark-data.ts";
import "./mark.css";

type Props = {
  projectId: ProjectId;
  ids: readonly number[];
  disabled?: boolean;
  onRemove?: (id: number) => void;
  onFollow?: (id: number) => void;
};

function Reference({
  projectId,
  id,
  disabled,
  onRemove,
  onFollow,
}: Omit<Props, "ids"> & { id: number }) {
  const locale = useLocale();
  const t = useLabels();
  const { data, error, loading, refresh } = useQuery(`${projectId}:${id}`, true, () =>
    lookupMessage(projectId, id),
  );
  const caption = data
    ? [
        t.sources[data.source],
        new Date(data.at).toLocaleString(locale, {
          month: "short",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        }),
      ].join(" · ")
    : `m-${id}`;
  const preview = data
    ? snippet(data, [], 90) ||
      data.files?.map((f) => (f.kind === "asset" ? f.name : f.path)).join(", ") ||
      (data.imageCount ? t.images(data.imageCount) : t.attachment)
    : loading
      ? "…"
      : error
        ? pickLabel(locale, "未能读取关联消息", "Could not load message")
        : t.missing;
  const action = onRemove
    ? pickLabel(locale, "取消关联", "Unlink")
    : error
      ? pickLabel(locale, "重试", "Retry")
      : t.linked;
  return (
    <button
      type="button"
      className="hs-mark-link"
      data-hs-ref={id}
      title={`${action} · ${caption} · ${preview}`}
      aria-busy={loading}
      aria-disabled={loading && !onRemove}
      disabled={disabled || (!onRemove && !loading && !data && !error)}
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        if (onRemove) onRemove(id);
        else if (!loading && error) refresh();
        else if (!loading && data) onFollow?.(id);
      }}
    >
      <Link2 size={13} />
      <small>{caption}</small>
      <span>{preview}</span>
      {onRemove ? <X size={13} /> : error ? <RotateCw size={13} /> : <ArrowUpRight size={13} />}
    </button>
  );
}
export function MarkLinks({ ids, ...props }: Props) {
  if (!ids.length) return null;
  return (
    <div className="hs-mark-links">
      {ids.map((id) => (
        <Reference key={id} id={id} {...props} />
      ))}
    </div>
  );
}
