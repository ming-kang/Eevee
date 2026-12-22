export type PreviewRange = { start: number; end: number };
export type DocumentView = { source: string; focus?: PreviewRange };

export function intersects(range: PreviewRange, focus?: PreviewRange) {
  return !!focus && range.start <= focus.end && range.end >= focus.start;
}

export function bodyStart(source: string, body: string) {
  return 1 + (source.slice(0, source.length - body.length).match(/\n/g)?.length ?? 0);
}

export function sourceSelection(source: string, focus: PreviewRange) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  return {
    before: lines.slice(0, focus.start - 1).join("\n") + (focus.start > 1 ? "\n" : ""),
    selected: lines.slice(focus.start - 1, focus.end).join("\n"),
    after: (focus.end < lines.length ? "\n" : "") + lines.slice(focus.end).join("\n"),
  };
}

export function revealPreview(container: HTMLElement | null) {
  container
    ?.querySelector("[data-preview-focus]")
    ?.scrollIntoView({ block: "center", inline: "nearest" });
}
