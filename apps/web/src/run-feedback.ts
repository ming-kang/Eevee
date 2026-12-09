export function formatRunError(detail: string) {
  const raw = detail.trim();
  const match = /^(?:(?:HTTP\s+)?(\d{3})(?::|\s)\s*)?(\{[\s\S]*\})$/i.exec(raw);
  if (match?.[2]) {
    try {
      const payload: unknown = JSON.parse(match[2]);
      if (payload && typeof payload === "object") {
        const error = "error" in payload ? payload.error : payload;
        const message =
          typeof error === "string"
            ? error
            : error && typeof error === "object" && "message" in error
              ? error.message
              : undefined;
        if (typeof message === "string" && message.trim()) {
          return {
            message: match[1] ? `HTTP ${match[1]}: ${message.trim()}` : message.trim(),
            raw,
          };
        }
      }
    } catch {
      return { message: stripHarness(raw) };
    }
  }
  return { message: stripHarness(raw) };
}

function stripHarness(text: string) {
  const cleaned = text
    .replace(/<\/?harness>/g, "")
    .replace(/\[\s*error\s*\]\s*/gi, "")
    .trim();
  return cleaned || text;
}

export function classifyFailure(reason = "", detail = "") {
  if (reason === "turn_limit") return "turnLimit";
  if (reason === "no_model") return "noModel";
  if (["aborted", "reset", "interrupted", "restart_limit"].includes(reason)) return "interrupted";
  const error = `${reason} ${detail}`;
  if (/\b429\b|rate[_ -]?limit|too many requests|quota|resource.exhausted/i.test(error))
    return "rateLimit";
  if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|authenticat|api[_ -]?key|credentials/i.test(error))
    return "auth";
  if (
    /context[_ -]?(length|window|overflow)|maximum context|too many tokens|prompt (is )?too long/i.test(
      error,
    )
  )
    return "context";
  if (
    /timeout|timed out|network|fetch failed|connection|socket|\b(?:econn\w+|enotfound|etimedout|504)\b/i.test(
      error,
    )
  )
    return "network";
  if (/host stopped|interrupt|cancel|abort/i.test(error)) return "interrupted";
  return "model";
}

export function retryCountdown(at: number, attempt: number | undefined, now: number) {
  return { attempt: (attempt ?? 1) + 1, seconds: Math.max(0, Math.ceil((at - now) / 1000)) };
}
