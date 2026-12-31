import { isApiError } from "@eevee/protocol/client";

function nonempty(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function errorDetail(error: unknown): string {
  if (!error || typeof error !== "object") return String(error);
  if ("problem" in error && error.problem && error.problem !== error)
    return errorDetail(error.problem);
  const message =
    ("message" in error && nonempty(error.message)) ||
    ("text" in error && nonempty(error.text)) ||
    ("title" in error && nonempty(error.title));
  const detail = "detail" in error && nonempty(error.detail);
  if (message) return detail && !message.includes(detail) ? `${message}: ${detail}` : message;
  if (detail) return detail;
  if ("error" in error && error.error && error.error !== error) return errorDetail(error.error);
  return String(error);
}

export function projectFilesPresentPath(error: unknown): string | undefined {
  if (!isApiError(error, "project_files_present")) return;
  return String(error.error.params.path);
}
