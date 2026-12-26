import type { ReplyEnd } from "@eevee/genui";

export type GenuiAccess = "none" | "local" | "full";

export type GenuiMessage = {
  readonly key: string;
  /** Absent once the reply is finished. */
  readonly end?: ReplyEnd;
  readonly at?: number;
  readonly quote?: (text: string) => void;
};

export function effectiveAccess(
  granted: GenuiAccess,
  {
    enabled,
    streaming,
    end = "finished",
  }: { enabled: boolean; streaming: boolean; end?: ReplyEnd },
): GenuiAccess {
  if (!enabled) return "none";
  return granted === "full" && (streaming || end !== "finished") ? "local" : granted;
}
