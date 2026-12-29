export function diagramAllowed(source: string) {
  if (!source.trim() || source.length > 32_768) return false;
  return !/(?:^\s*---|%%\s*\{|\b(?:click|href|callback)\s|(?:javascript|https?|data|file):|url\s*\(|@import|<\s*\/?\s*(?:script|svg|iframe|img|style|object|foreignObject)\b)/i.test(
    source,
  );
}

export function closedDiagram(raw: string) {
  const opening = /^ {0,3}(`{3,}|~{3,})/.exec(raw)?.[1];
  if (!opening) return false;
  const last = raw.trimEnd().split("\n").at(-1)?.trim() ?? "";
  return last.length >= opening.length && [...last].every((mark) => mark === opening[0]);
}
