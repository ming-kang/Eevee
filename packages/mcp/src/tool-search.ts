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

type TokenizedDoc = {
  readonly name: ReadonlySet<string>;
  readonly namespace: ReadonlySet<string>;
  readonly counts: ReadonlyMap<string, number>;
  readonly length: number;
};

const schemaTermsCache = new WeakMap<object, readonly string[]>();
const tokenizedDocCache = new WeakMap<
  object,
  {
    readonly text: string;
    readonly name: string;
    readonly namespace: string;
    readonly indexed: TokenizedDoc;
  }
>();

function schemaTerms(schema: unknown, depth = 0): readonly string[] {
  if (!isRecord(schema) || depth >= 8) return [];
  if (depth === 0) {
    const cached = schemaTermsCache.get(schema);
    if (cached !== undefined) return cached;
  }
  const out: string[] = [];
  if (typeof schema.description === "string") out.push(schema.description);
  if (isRecord(schema.properties)) {
    for (const [key, child] of Object.entries(schema.properties)) {
      out.push(key, ...schemaTerms(child, depth + 1));
    }
  }
  if (schema.items !== undefined) {
    out.push(...schemaTerms(schema.items, depth + 1));
  }
  if (depth === 0) schemaTermsCache.set(schema, out);
  return out;
}

function tokenizeDoc(document: Document): TokenizedDoc {
  const ns = document.namespace ?? "";
  const cached = tokenizedDocCache.get(document);
  if (
    cached !== undefined &&
    cached.name === document.name &&
    cached.text === document.text &&
    cached.namespace === ns
  ) {
    return cached.indexed;
  }
  const words = tokenize(document.text);
  const indexed: TokenizedDoc = {
    name: new Set(tokenize(document.name)),
    namespace: new Set(tokenize(ns)),
    counts: counts(words),
    length: words.length,
  };
  tokenizedDocCache.set(document, {
    name: document.name,
    text: document.text,
    namespace: ns,
    indexed,
  });
  return indexed;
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
  let totalLength = 0;
  const index = documents.map((document) => {
    const indexed = tokenizeDoc(document);
    totalLength += indexed.length;
    return { document, indexed, score: 0 };
  });
  const average = totalLength / index.length || 1;
  const k1 = 1.2;
  const b = 0.75;
  for (const term of terms) {
    const matches: typeof index = [];
    for (let i = 0; i < index.length; i++) {
      const doc = index[i] as (typeof index)[number];
      if (
        doc.indexed.name.has(term) ||
        doc.indexed.namespace.has(term) ||
        doc.indexed.counts.has(term)
      ) {
        matches.push(doc);
      }
    }
    if (matches.length === 0) continue;
    const idf = Math.log1p((index.length - matches.length + 0.5) / (matches.length + 0.5));
    for (let i = 0; i < matches.length; i++) {
      const doc = matches[i] as (typeof index)[number];
      const tf = doc.indexed.counts.get(term) ?? 0;
      const bm25 = (tf * (k1 + 1)) / (tf + k1 * (1 - b + (b * doc.indexed.length) / average));
      doc.score +=
        idf *
        (bm25 + (doc.indexed.name.has(term) ? 3 : 0) + (doc.indexed.namespace.has(term) ? 0.5 : 0));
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
