import type { AgentRef } from "@eevee/protocol";
import type { Locale } from "../../i18n.ts";
import { labels } from "./labels.ts";
import type { ReplyRow, UserRow } from "./timeline.ts";

export function messageInfo(
  row: UserRow | ReplyRow,
  owner: AgentRef["kind"],
  locale: Locale,
  compact = false,
) {
  const worker = owner === "worker";
  const t = labels[locale];
  if (row.kind === "user")
    return { sender: worker ? t.router : t.user, side: "end" as const, showSender: worker };
  const meta = [
    row.model,
    row.durationMs != null ? `${(row.durationMs / 1000).toFixed(1)} s` : "",
    row.tokens != null ? `${row.tokens.toLocaleString(locale)} tokens` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    sender: worker ? "Worker" : t.router,
    side: "start" as const,
    showSender: worker && (!compact || !!row.interim),
    meta: meta || undefined,
  };
}
