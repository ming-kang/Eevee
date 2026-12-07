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

export function splitLeadingQuote(text: string): { quote?: string; body: string } {
  const normalized = text.replace(/\r\n?/g, "\n");
  const lines = normalized.split("\n");
  let index = 0;
  while (index < lines.length && lines[index]?.startsWith(">")) index++;
  if (index === 0) return { body: text };
  const quote = lines
    .slice(0, index)
    .map((line) => line.replace(/^>\s?/, ""))
    .join("\n")
    .trim();
  const body = lines.slice(index).join("\n").replace(/^\n+/, "");
  if (!quote || !body.trim()) return { body: text };
  return { quote, body };
}
