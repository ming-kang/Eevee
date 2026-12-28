import {
  type LiveState,
  partialTextOf,
  partialThinkingOf,
  partialToolCallsOf,
  type RunFailureSummary,
} from "@eevee/protocol";
import type { LocaleKey, Translate } from "./i18n-core.ts";

export function livePhaseLabel(live?: LiveState): LocaleKey {
  if (live?.compactions?.some((task) => task.blocking)) return "Compacting";
  const active = live?.tools?.filter((tool) => tool.status !== "done");
  const tool = active?.length === 1 ? active[0] : undefined;
  if (tool?.status === "running") {
    switch (tool.name) {
      case "bash":
      case "powershell":
        return "Running shell command";
      case "edit":
        return "Editing file";
      case "write":
        return "Writing file";
      case "grep":
        return "Searching file contents";
    }
  }
  if (active?.length || partialToolCallsOf(live).length) return "Running tools";
  if (partialTextOf(live)) return "Generating";
  return partialThinkingOf(live) ? "Thinking…" : "Waiting for model";
}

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

const CHATGPT_SHARED_LIMIT = /subscription[_ ]sharing[_ ]usage[_ ]limit/i;
const USAGE_LIMIT =
  /usage_limit_(?:reached|exceeded)|(?:chatgpt(?: workspace's)?|monthly) usage limit/i;
const KEY_ERROR =
  /(?:invalid|incorrect|missing|expired|revoked|no)[_ -]api[_ -]?key|api[_ -]?key(?: is)?[_ -](?:auth|invalid|incorrect|missing|expired|revoked|required|not[_ -](?:found|valid))/i;

export function classifyFailure(reason = "", detail = "") {
  if (reason === "turn_limit") return "turnLimit";
  if (reason === "no_model") return "noModel";
  if (["aborted", "reset", "interrupted", "restart_limit"].includes(reason)) return "interrupted";
  const error = `${reason} ${detail}`;
  if (
    CHATGPT_SHARED_LIMIT.test(error) ||
    USAGE_LIMIT.test(error) ||
    /\b402\b|payment.required|insufficient.(?:quota|balance|credits?|funds)|credit balance|billing/i.test(
      error,
    )
  )
    return "quota";
  if (/\b429\b|rate[_ -]?limit|too many requests|quota|resource.exhausted/i.test(error))
    return "rateLimit";
  if (
    KEY_ERROR.test(error) ||
    /\b(?:401|403)\b|unauthori[sz]ed|forbidden|authenticat|credentials/i.test(error)
  )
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

const failureCopy = {
  quota: ["Out of quota"],
  rateLimit: ["Rate limited"],
  auth: ["Authentication failed"],
  context: [
    "Context too large",
    "Compact the conversation or switch to a model with more context.",
  ],
  network: ["Connection problem"],
  model: ["Model error"],
  noModel: ["No model configured"],
  turnLimit: ["Turn limit reached"],
  interrupted: ["Run interrupted"],
} satisfies Record<ReturnType<typeof classifyFailure>, [LocaleKey, LocaleKey?]>;

export function failureLabels(reason?: string, detail?: string): readonly [LocaleKey, LocaleKey?] {
  if (reason === "truncated_reply") return ["Response truncated (reached output length limit)"];
  if (reason === "empty_reply") return ["Model returned an empty response."];
  const kind = classifyFailure(reason, detail);
  if (kind === "quota" && CHATGPT_SHARED_LIMIT.test(detail ?? ""))
    return [
      "ChatGPT shared subscription limit reached",
      "Wait for your limit to reset, or switch to an API key.",
    ];
  return failureCopy[kind];
}

export function failureSection(
  reason?: string,
  detail?: string,
): "providers" | "models" | undefined {
  if (reason === "truncated_reply" || reason === "empty_reply") return undefined;
  const kind = classifyFailure(reason, detail);
  if (kind === "auth" || kind === "quota") return "providers";
  return kind === "noModel" || kind === "context" ? "models" : undefined;
}

const REASON_CODE = /^(?:[a-z]+(?:_[a-z]+)+|aborted|interrupted|reset)$/;

const EXPLAINED_REASONS = new Set([
  "truncated_reply",
  "empty_reply",
  "turn_limit",
  "no_model",
  "restart_limit",
  "aborted",
  "reset",
  "interrupted",
]);

export function failureDetail({ reason, detail }: Partial<RunFailureSummary>): string | undefined {
  if (!detail || (reason !== undefined && EXPLAINED_REASONS.has(reason))) return undefined;
  return formatRunError(detail).message;
}

export function failureTitle({ reason, detail }: RunFailureSummary, t: Translate) {
  return REASON_CODE.test(reason) ? t(failureLabels(reason, detail)[0]) : reason;
}

export function failureSummary(failure: RunFailureSummary, t: Translate) {
  const title = failureTitle(failure, t);
  const detail = failureDetail(failure);
  return detail && detail !== title ? `${title} · ${detail}` : title;
}

export function retryCountdown(at: number, attempt: number | undefined, now: number) {
  return { attempt: (attempt ?? 1) + 1, seconds: Math.max(0, Math.ceil((at - now) / 1000)) };
}
