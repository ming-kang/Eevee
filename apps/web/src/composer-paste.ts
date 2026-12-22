import { MAX_ATTACHMENT_BYTES } from "@eevee/protocol";

type NamedFile = { readonly name: string; readonly size: number; readonly type: string };

export function filesInPaste<T extends NamedFile>(files: readonly T[], text: string): readonly T[] {
  const lines = text.split(/\r\n?|\n/).filter((line) => line.trim());
  const namesOnly = lines.every((line) =>
    files.some(({ name }) => line === name || line.endsWith(`/${name}`)),
  );
  return namesOnly ? files : [];
}

export const isPhoto = ({ type }: Pick<NamedFile, "type">) =>
  type === "image/jpeg" || type === "image/webp";

export function sortAttachments<T extends NamedFile>(files: readonly T[], room: number) {
  const fits = files.filter((file) => file.size <= MAX_ATTACHMENT_BYTES || isPhoto(file));
  return {
    accepted: fits.slice(0, Math.max(0, room)),
    overLimit: fits.slice(Math.max(0, room)),
    oversized: files.filter((file) => !fits.includes(file)),
  };
}
