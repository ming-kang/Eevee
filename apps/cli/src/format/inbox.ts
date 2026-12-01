import type { InboxItem } from "@eevee/protocol";

export function formatInboxItemSummary(item: InboxItem): string {
  const ticketTag = item.ticketId === undefined ? "" : ` (${item.ticketId})`;
  const statusTag = item.status === "pending" ? "" : ` [${item.status}]`;
  if (item.payload.kind === "question") {
    const questions = item.payload.items
      .map((q, idx) => {
        const opts = q.options && q.options.length > 0 ? ` [${q.options.join(" | ")}]` : "";
        const rec = q.recommended ? ` (recommended: ${q.recommended})` : "";
        return `${idx + 1}. ${q.question}${opts}${rec}`;
      })
      .join(" ; ");
    const answersSuffix =
      item.payload.answers && item.payload.answers.length > 0
        ? ` -> ${item.payload.answers.join(" | ")}`
        : "";
    return `${item.id} [question]${statusTag}${ticketTag}: ${questions}${answersSuffix}`;
  }
  if (item.payload.kind === "review") {
    const responseSuffix =
      item.payload.response !== undefined ? ` -> ${item.payload.response}` : "";
    return `${item.id} [review]${statusTag}${ticketTag}: ${item.payload.summary}${responseSuffix}`;
  }
  const detailSuffix = item.payload.detail ? ` (${item.payload.detail})` : "";
  const responseSuffix = item.payload.response !== undefined ? ` -> ${item.payload.response}` : "";
  return `${item.id} [failure]${statusTag}${ticketTag}: ${item.payload.message}${detailSuffix}${responseSuffix}`;
}

export function formatInboxList(
  items: readonly InboxItem[],
  options?: { readonly includeAll?: boolean },
): string {
  const filtered = options?.includeAll ? items : items.filter((item) => item.status === "pending");
  if (filtered.length === 0) {
    return options?.includeAll ? "No inbox items." : "No pending inbox items.";
  }
  return filtered.map((item) => `- ${formatInboxItemSummary(item)}`).join("\n");
}

export function formatInboxAnswered(item: InboxItem): string {
  if (item.payload.kind === "question") {
    const count = item.payload.answers?.length ?? 0;
    return `Answered inbox item ${item.id} (${count} answer${count === 1 ? "" : "s"})`;
  }
  return `Answered ${item.kind} inbox item ${item.id}`;
}

export function formatInboxDismissed(item: InboxItem): string {
  return `Dismissed ${item.kind} inbox item ${item.id}`;
}
