export function resetKeysChanged(
  previous: readonly unknown[] = [],
  current: readonly unknown[] = [],
): boolean {
  return (
    previous.length !== current.length || previous.some((key, i) => !Object.is(key, current[i]))
  );
}

const CRASH_LINES = 12;

export function crashDetail(error: unknown, componentStack?: string | null): string {
  const lines = (text: string) =>
    text
      .split("\n")
      .filter((line) => line.trim())
      .slice(0, CRASH_LINES)
      .join("\n");
  const summary = String(error);
  const stack = (error instanceof Error && error.stack) || "";
  return [stack.includes(summary) ? "" : summary, stack, componentStack ?? ""]
    .filter(Boolean)
    .map(lines)
    .join("\n\n");
}
