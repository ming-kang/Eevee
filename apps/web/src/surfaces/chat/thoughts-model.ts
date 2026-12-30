import type { Step } from "./timeline.ts";

export function hasThoughts(steps: readonly Step[]): boolean {
  return steps.some(
    (step) => step.kind === "thinking" && (step.streaming || step.publicSummary?.trim()),
  );
}

export function thoughtsModel(steps: readonly Step[]) {
  const summaries: string[] = [];
  let streaming = false;
  for (const step of steps) {
    if (step.kind !== "thinking") continue;
    if (step.streaming) streaming = true;
    const summary = step.publicSummary?.trim();
    if (summary) summaries.push(summary);
  }
  return { streaming, text: summaries.join("\n\n") };
}
