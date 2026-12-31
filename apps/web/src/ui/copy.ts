import type { CSSProperties } from "react";

export type CopyStatus = "idle" | "copied" | "error";

export const copySrOnlyStyle: CSSProperties = {
  position: "absolute",
  width: 1,
  height: 1,
  padding: 0,
  margin: -1,
  overflow: "hidden",
  clipPath: "inset(50%)",
  whiteSpace: "nowrap",
  border: 0,
};

export function copyStateStyle(status: CopyStatus, solid = false): CSSProperties | undefined {
  if (solid || status === "idle") return undefined;
  return { color: status === "copied" ? "var(--success)" : "var(--danger)" };
}

export function copyButtonLabels(
  status: CopyStatus,
  {
    label,
    copiedLabel,
    errorLabel,
    iconOnly,
  }: { label: string; copiedLabel: string; errorLabel: string; iconOnly: boolean },
) {
  const feedback = status === "copied" ? copiedLabel : status === "error" ? errorLabel : undefined;
  if (iconOnly) {
    return { ariaLabel: feedback ?? label, title: undefined, statusText: feedback ?? "" };
  }
  return {
    ariaLabel: feedback ? `${label} · ${feedback}` : undefined,
    title: feedback,
    statusText: feedback ?? "",
  };
}
