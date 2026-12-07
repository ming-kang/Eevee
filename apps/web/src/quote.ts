export function markdownQuote(text: string) {
  const content = text.trim();
  if (!content) return "";
  return content
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

export function appendQuote(draft: string, text: string) {
  const quote = markdownQuote(text);
  if (!quote) return draft;
  const gap = draft.endsWith("\n\n") ? "" : draft.endsWith("\n") ? "\n" : "\n\n";
  return `${draft}${draft ? gap : ""}${quote}\n\n`;
}
