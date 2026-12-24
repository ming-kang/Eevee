import { GUIDE } from "@eevee/genui";

const pages: ReadonlyMap<string, string> = new Map([
  ["genui", GUIDE.main],
  ...Object.entries(GUIDE.topics).map(([topic, text]) => [`genui/${topic}`, text] as const),
]);

export function guideText(path: string): string {
  const text = pages.get(path);
  if (text !== undefined) return text.trimEnd();
  const known = [...pages.keys()].map((page) => `eevee:guide/${page}`).join(", ");
  throw new Error(`No such guide: eevee:guide/${path}. Available: ${known}.`);
}

export const guideIndex = (tools: readonly { readonly name: string }[]) =>
  tools.some(({ name }) => name === "read") ? GUIDE.index.trim() : undefined;
