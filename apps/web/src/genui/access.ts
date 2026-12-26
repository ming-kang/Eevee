export type GenuiAccess = "none" | "local" | "full";

export type GenuiMessage = {
  readonly key: string;
  readonly at?: number;
  readonly quote?: (text: string) => void;
};

export function effectiveAccess(
  granted: GenuiAccess,
  { enabled, streaming }: { enabled: boolean; streaming: boolean },
): GenuiAccess {
  if (!enabled) return "none";
  return granted === "full" && streaming ? "local" : granted;
}
