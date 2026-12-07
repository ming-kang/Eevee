import { defineTool } from "@earendil-works/pi-durable";
import { int, obj, opt, str } from "@earendil-works/pi-schema";
import { isRecord } from "@eevee/agent";

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function tokenize(text: string): string[] {
  const normalized = text
    .normalize("NFKC")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase();
  return [...segmenter.segment(normalized.replace(/_/g, " "))]
    .filter((part) => part.isWordLike)
    .map((part) => part.segment);
}

function counts(terms: readonly string[]): Map<string, number> {
  const result = new Map<string, number>();
  for (const term of terms) result.set(term, (result.get(term) ?? 0) + 1);
  return result;
}

function schemaTerms(schema: unknown, depth = 0): string[] {
  if (!isRecord(schema) || depth >= 8) return [];
  return [
    ...(typeof schema.description === "string" ? [schema.description] : []),
    ...Object.entries(isRecord(schema.properties) ? schema.properties : {}).flatMap(
      ([key, child]) => [key, ...schemaTerms(child, depth + 1)],
    ),
    ...schemaTerms(schema.items, depth + 1),
  ];
}

type Document = {
  readonly name: string;
  readonly text: string;
  readonly namespace?: string;
};

export function rankDeferredTools<T extends Document>(
  query: string,
  documents: readonly T[],
  limit: number,
): T[] {
  const terms = new Set(tokenize(query));
  if (terms.size === 0 || documents.length === 0) return [];
  const index = documents.map((document) => {
    const words = tokenize(document.text);
    return {
      document,
      name: new Set(tokenize(document.name)),
      namespace: new Set(tokenize(document.namespace ?? "")),
      counts: counts(words),
      length: words.length,
      score: 0,
    };
  });
  const average = index.reduce((total, doc) => total + doc.length, 0) / index.length || 1;
  const k1 = 1.2;
  const b = 0.75;
  for (const term of terms) {
    const matches = index.filter(
      (doc) => doc.name.has(term) || doc.namespace.has(term) || doc.counts.has(term),
    );
    const idf = Math.log1p((index.length - matches.length + 0.5) / (matches.length + 0.5));
    for (const doc of matches) {
      const tf = doc.counts.get(term) ?? 0;
      const bm25 = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.length) / average));
      doc.score +=
        idf * (bm25 + (doc.name.has(term) ? 3 : 0) + (doc.namespace.has(term) ? 0.5 : 0));
    }
  }
  return index
    .filter((doc) => doc.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((doc) => doc.document);
}

export const toolSearch = defineTool({
  name: "tool_search",
  description:
    "Search for deferred MCP tools by capability or name and load the matches for this conversation.",
  callers: ["model"],
  replay: "safe",
  parameters: obj({
    query: str({ minLength: 1, maxLength: 512 }),
    limit: opt(int({ minimum: 1, maximum: 12 })),
  }),
  execute: async ({ query, limit }, api, context) => {
    const agent = await api.agent(context);
    const namespaces = new Map(
      agent.extensions.flatMap((extension) => {
        const ns = extension.namespace;
        if (ns === undefined) return [];
        return (extension.tools ?? []).map(
          (tool) => [tool.name, [ns.name, ns.description, ns.instructions].join(" ")] as const,
        );
      }),
    );
    const matches = rankDeferredTools(
      query,
      agent.deferred.map((tool) => ({
        name: tool.name,
        text: [tool.description, ...schemaTerms(tool.parameters)].join(" "),
        namespace: namespaces.get(tool.name),
        description: tool.description,
      })),
      limit ?? 5,
    );
    return {
      output: [
        {
          type: "text",
          text:
            matches.length === 0
              ? "No deferred tools matched."
              : [
                  `Loaded ${matches.length} tools:`,
                  ...matches.map(({ name, description }) => {
                    const firstLine = description.trim().split(/\r?\n/, 1)[0];
                    return firstLine ? `- ${name}: ${firstLine}` : `- ${name}`;
                  }),
                ].join("\n"),
        },
      ],
      control: { addTools: matches.map(({ name }) => name) },
    };
  },
});
