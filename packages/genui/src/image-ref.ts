import { LIMITS } from "./limits.ts";

const FILE_ADDRESS = /^eevee:(?:p-[0-9a-hjkmnp-tv-z]{10}\/)?(?:work|ws-[1-9][0-9]{0,14})\//;
const FILE_LINK =
  /eevee:(?:p-[0-9a-hjkmnp-tv-z]{10}\/)?(?:work|ws-[1-9][0-9]{0,14})\/[^\s"'`<>\\]+/g;
const RESOURCE_LINK =
  /^eevee:(?:p-[0-9a-hjkmnp-tv-z]{10}\/)?(?:(?:a|m|t)-[1-9][0-9]{0,14}|w-[1-9][0-9]{0,14}(?:\/m-[1-9][0-9]{0,14})?|guide(?:\/[a-z-]+)*)$/;
const WEB_LINK = /^https?:\/\/[^\s/?#]/i;
const LINE_VIEW = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/;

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

const hasControl = (text: string) =>
  [...text].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);

const isStep = (part: string | undefined) =>
  !!part && part !== "." && part !== ".." && !hasControl(part) && !/[\\/]|^[a-z]:/i.test(part);

function viewProblem(query: string | undefined, hash: string | undefined): string | undefined {
  if (query !== undefined && query !== "diff") return "can only use ?diff as its query";
  if (hash === undefined) return undefined;
  if (!hash || hash.includes("#") || hash.includes("?"))
    return "has a malformed #... view; use #L18, #L18-L24 or a percent-encoded heading";
  if (/^L\d/.test(hash)) {
    const match = LINE_VIEW.exec(hash);
    const start = match?.[1] ? Number(match[1]) : 0;
    const end = match?.[2] ? Number(match[2]) : start;
    if (
      !match ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 1 ||
      start >= Number.MAX_SAFE_INTEGER ||
      end < 1 ||
      end >= Number.MAX_SAFE_INTEGER ||
      end < start
    )
      return "has an invalid line view; use positive lines in ascending order, such as #L18-L24";
    return undefined;
  }
  const heading = decode(hash);
  return heading && !hasControl(heading)
    ? undefined
    : "has a heading view that must be valid percent-encoded text";
}

function workspaceFileProblem(source: string, example: string): string | undefined {
  const prefix = FILE_ADDRESS.exec(source)?.[0];
  if (!prefix)
    return `must use a workspace address such as ${example}, with a key of work or ws-2 and an optional project id before it`;
  if (/[\s"'`<>\\]/.test(source))
    return "has a character that must be encoded, such as %20 for a space";
  const beforeHash = source.slice(prefix.length);
  const hashAt = beforeHash.indexOf("#");
  const hash = hashAt < 0 ? undefined : beforeHash.slice(hashAt + 1);
  const withQuery = hashAt < 0 ? beforeHash : beforeHash.slice(0, hashAt);
  const queryAt = withQuery.indexOf("?");
  const query = queryAt < 0 ? undefined : withQuery.slice(queryAt + 1);
  const path = queryAt < 0 ? withQuery : withQuery.slice(0, queryAt);
  if (!path) return "must name a file inside the workspace, not only the workspace root";
  const parts = path.split("/").map(decode);
  if (!parts.every(isStep))
    return "must be a path inside the workspace without traversal or encoded separators";
  if (/\.{3}|…/.test(parts.join("/"))) return "must be the real path of a file, not a placeholder";
  return viewProblem(query, hash);
}

export function linkProblem(source: string): string | undefined {
  if (source.length > LIMITS.linkChars)
    return `must be an http(s) URL or an eevee: link no longer than ${LIMITS.linkChars} characters, not ${JSON.stringify(source.slice(0, 40))}`;
  if (WEB_LINK.test(source)) return undefined;
  const example = '"eevee:work/src/main.ts" or "eevee:ws-2/src/main.ts"';
  if (!source.startsWith("eevee:"))
    return `must be an http(s) URL or an eevee: link, not ${JSON.stringify(source.slice(0, 40))}`;
  if (FILE_ADDRESS.exec(source)?.[0] === source) return undefined;
  if (RESOURCE_LINK.test(source)) return undefined;
  return workspaceFileProblem(source, example);
}

/** Why this can't be the source of an image: only whole image files of a workspace can. */
export function imageProblem(source: string): string | undefined {
  const example = '"eevee:work/shots/home.png"';
  if (source.length > LIMITS.linkChars)
    return `must be an image file in a workspace, such as ${example}, not ${JSON.stringify(source.slice(0, 40))}`;
  if (!source.startsWith("eevee:"))
    return `must be an image file in a workspace, such as ${example}, not ${JSON.stringify(source.slice(0, 40))}`;
  const problem = workspaceFileProblem(source, example);
  if (problem) return problem;
  const prefix = FILE_ADDRESS.exec(source)?.[0] ?? "";
  const queryAt = source.indexOf("?", prefix.length);
  const hashAt = source.indexOf("#", prefix.length);
  if (queryAt >= 0 || hashAt >= 0)
    return "cannot have a ?diff or #... view on an image; link to that view instead";
  const path = source.slice(prefix.length);
  const parts = path.split("/").map(decode);
  if (!IMAGE_NAME.test(parts.at(-1) ?? ""))
    return `must be an image a browser can show: ${IMAGE_TYPES.join(", ")}`;
  return undefined;
}
