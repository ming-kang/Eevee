import { parseFilePart } from "@eevee/protocol";

export type UserReference = { kind: "file" | "ticket"; label: string; detail?: string };

export function parseUserReferences(source: string) {
  const references = new Map<string, UserReference>();
  function add(reference: UserReference) {
    references.set(userReferenceKey(reference), reference);
  }
  const fileLabels = new Set<string>();
  let text = source.replace(
    /^(?:<file [^\n>]*>[\s\S]*?<\/file>|<ticket [^\n>]*>[\s\S]*?<\/ticket>)[ \t]*(?=\r?$)/gm,
    (envelope) => {
      const file = parseFilePart(envelope);
      if (file) {
        add({ kind: "file", label: file.name, detail: file.path });
        fileLabels.add(file.name);
        if (file.path) fileLabels.add(file.path);
        return "";
      }
      const attributes = /^<ticket ([^\n>]+)>/.exec(envelope)?.[1];
      if (!attributes) return envelope;
      const id = /(?:^|\s)id="([^"]+)"/.exec(attributes)?.[1];
      const label = /(?:^|\s)title="([^"]*)"/
        .exec(attributes)?.[1]
        ?.replace(
          /&(amp|quot|lt|gt);/g,
          (entity) => ({ "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">" })[entity] ?? entity,
        );
      const name = label || id;
      if (!name) return envelope;
      add({ kind: "ticket", label: name, ...(id ? { detail: id } : {}) });
      return "";
    },
  );
  if (!references.size) return { text: source, references: [] };
  text = text.replace(/(^|[ \t])@"([^"\r\n]+)"[ \t]*/gm, (mention, space, label) =>
    fileLabels.has(label) ? space : mention,
  );
  return { text: text.trim(), references: [...references.values()] };
}

export function userReferenceKey({ kind, label, detail }: UserReference) {
  return JSON.stringify([kind, label, detail]);
}
