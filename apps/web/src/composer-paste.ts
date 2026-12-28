import { MAX_ASSET_BYTES } from "@eevee/protocol";

type NamedFile = { readonly name: string; readonly size: number; readonly type: string };

export function filesInPaste<T extends NamedFile>(files: readonly T[], text: string): readonly T[] {
  const lines = text.split(/\r\n?|\n/).filter((line) => line.trim());
  const namesOnly = lines.every((line) =>
    files.some(({ name }) => line === name || line.endsWith(`/${name}`)),
  );
  return namesOnly ? files : [];
}

export function sortAttachments<T extends NamedFile>(files: readonly T[]) {
  const accepted: T[] = [];
  const oversized: T[] = [];
  for (const file of files) (file.size > MAX_ASSET_BYTES ? oversized : accepted).push(file);
  return { accepted, oversized };
}

export function assetRequest({ name, size, type }: NamedFile) {
  return {
    requestId: crypto.randomUUID(),
    name,
    size,
    mimeType: type || "application/octet-stream",
  };
}
