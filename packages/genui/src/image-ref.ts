import { LIMITS } from "./limits.ts";

const FILE_LINK = /eevee:file\/[^\s"'`<>\\]+/g;
const IMAGE = /^eevee:file\/([^?#]*)(?:\?([^#]*))?$/;

/** The image types a browser can show. */
export const IMAGE_TYPES = [
  "avif",
  "bmp",
  "gif",
  "ico",
  "jpeg",
  "jpg",
  "png",
  "svg",
  "webp",
] as const;
const IMAGE_NAME = new RegExp(`.\\.(?:${IMAGE_TYPES.join("|")})$`, "i");

/** File links written out whole. One that ends the source may have been cut off. */
export const fileLinks = (source: string): string[] =>
  [...source.matchAll(FILE_LINK)].flatMap(({ 0: link, index }) =>
    link.includes("${") || index + link.length === source.length ? [] : [link],
  );

function decode(text: string): string | undefined {
  try {
    return decodeURIComponent(text);
  } catch {
    return undefined;
  }
}

const isStep = (part: string | undefined) =>
  !!part && part !== "." && part !== ".." && !/[\\/\0]|^[a-z]:/i.test(part);

/** Why this can't be the source of an image: only whole image files of a workspace can. */
export function imageProblem(source: string): string | undefined {
  if (!source.startsWith("eevee:file/") || source.length > LIMITS.linkChars)
    return `must be an image file in a workspace, such as "eevee:file/shots/home.png", not ${JSON.stringify(source.slice(0, 40))}`;
  if (/[\s"'`<>\\]/.test(source))
    return "has a character that must be encoded, such as %20 for a space";
  const [, path = "", query] = IMAGE.exec(source) ?? [];
  if (!path) return "must name a whole file, without a line or heading";
  const parts = path.split("/").map(decode);
  if (!parts.every(isStep)) return "must be a path inside the workspace";
  const file = parts.join("/");
  if (/\.{3}|…/.test(file)) return "must be the real path of a file, not a placeholder";
  if (!IMAGE_NAME.test(parts.at(-1) ?? ""))
    return `must be an image a browser can show: ${IMAGE_TYPES.join(", ")}`;
  if (query === undefined) return undefined;
  const workspace = decode(/^workspace=([^&]+)$/.exec(query)?.[1] ?? "");
  return workspace?.trim() && !/[\\/\0]/.test(workspace)
    ? undefined
    : "can only be followed by ?workspace= with the name or number of a workspace";
}
