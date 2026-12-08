import { isMap, parseDocument } from "yaml";

export function parseFrontmatter(source: string): {
  body: string;
  metadata: [string, string][];
} {
  const match = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(source);
  if (match?.index !== 0) return { body: source, metadata: [] };
  const document = parseDocument(match[1] ?? "", { logLevel: "silent" });
  if (document.errors.length || (document.contents && !isMap(document.contents))) {
    return { body: source, metadata: [] };
  }
  try {
    const values = document.toJS({ maxAliasCount: 0 }) as Record<string, unknown> | null;
    const metadata = Object.entries(values ?? {}).map(([key, value]): [string, string] => [
      key,
      value === null ? "—" : typeof value === "object" ? JSON.stringify(value) : String(value),
    ]);
    return { metadata, body: source.slice(match[0].length) };
  } catch {
    return { body: source, metadata: [] };
  }
}
