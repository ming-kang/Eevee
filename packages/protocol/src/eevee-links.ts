import { ProjectId, TicketId, WorkerId } from "./ids.ts";

export type EeveeTicketRef = {
  readonly kind: "ticket";
  readonly projectId?: ProjectId;
  readonly ticketId: TicketId;
};

export type EeveeWorkerRef = {
  readonly kind: "worker";
  readonly projectId?: ProjectId;
  readonly workerId: WorkerId;
};

export type EeveeFileRef = {
  readonly kind: "file";
  readonly path: string;
  readonly workspace?: string;
  readonly start?: number;
  readonly end?: number;
  readonly heading?: string;
  readonly diff?: true;
};

export type EeveeMessageRef = {
  readonly kind: "message";
  readonly projectId?: ProjectId;
  readonly entryId: number;
  readonly workerId?: WorkerId;
};

export type EeveeRef = EeveeTicketRef | EeveeWorkerRef | EeveeFileRef | EeveeMessageRef;

const LINE_HASH = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/;
const LINE_LIKE = /^L\d/;
const LINE_SUFFIX = /:([1-9]\d*)(?:-([1-9]\d*)|:\d+)?$/;
const URL_SCHEME = /^[a-z][a-z\d+.-]*:/i;
const MESSAGE_SEGMENT = /^m-([1-9]\d*)$/;

function safePositiveInt(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

function messageEntryId(segment: string | undefined): number | undefined {
  const match = segment === undefined ? undefined : MESSAGE_SEGMENT.exec(segment);
  return match?.[1] === undefined ? undefined : safePositiveInt(match[1]);
}

function parseResource(
  path: string,
): EeveeTicketRef | EeveeWorkerRef | EeveeMessageRef | undefined {
  const parts = path.split("/");
  const scope = ProjectId.is(parts[0]) ? { projectId: parts[0] } : {};
  if (scope.projectId) parts.shift();
  const [id, child] = parts;
  if (WorkerId.is(id)) {
    if (parts.length === 1) return { kind: "worker", ...scope, workerId: id };
    const entryId = parts.length === 2 ? messageEntryId(child) : undefined;
    if (entryId !== undefined) return { kind: "message", ...scope, workerId: id, entryId };
    return;
  }
  if (parts.length !== 1) return;
  if (TicketId.is(id)) return { kind: "ticket", ...scope, ticketId: id };
  const entryId = messageEntryId(id);
  return entryId === undefined ? undefined : { kind: "message", ...scope, entryId };
}

function formatFileRef({ path, workspace, start, end, heading, diff }: EeveeFileRef): string {
  const query = [
    ...(workspace === undefined ? [] : [`workspace=${encodeURIComponent(workspace)}`]),
    ...(diff ? ["diff"] : []),
  ].join("&");
  const spot = heading === undefined ? "" : `#${encodeURIComponent(heading)}`;
  const lines = start === undefined ? spot : `#L${start}${end === undefined ? "" : `-L${end}`}`;
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `eevee:file/${encoded}${query && `?${query}`}${lines}`;
}

export function formatEeveeRef(ref: EeveeRef): string {
  if (ref.kind === "file") return formatFileRef(ref);
  const scope = ref.projectId === undefined ? "" : `${ProjectId.parse(ref.projectId)}/`;
  const base = `eevee:${scope}`;
  if (ref.kind === "message") {
    if (safePositiveInt(String(ref.entryId)) !== ref.entryId)
      throw new RangeError("Invalid message ID");
    const target = ref.workerId === undefined ? "" : `${WorkerId.parse(ref.workerId)}/`;
    return `${base}${target}m-${ref.entryId}`;
  }
  if (ref.kind === "worker") {
    return base + WorkerId.parse(ref.workerId);
  }
  return base + TicketId.parse(ref.ticketId);
}

function normalizeRelativeFilePath(raw: string, base?: readonly string[]): string | undefined {
  if (!raw || raw.startsWith("/") || raw.startsWith("\\")) return undefined;
  const parts = raw.replaceAll("\\", "/").split("/");
  const clean = [...(base ?? [])];
  for (const part of parts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (!decoded || decoded === ".") continue;
    if (decoded === ".." && base && clean.pop() !== undefined) continue;
    if (
      decoded === ".." ||
      decoded.includes("\0") ||
      decoded.includes("/") ||
      decoded.includes("\\")
    ) {
      return undefined;
    }
    if (clean.length === 0 && /^[a-zA-Z]:/.test(decoded)) return undefined;
    clean.push(decoded);
  }
  return clean.length ? clean.join("/") : undefined;
}

type LineRange = Pick<EeveeFileRef, "start" | "end">;
type Spot = LineRange & Pick<EeveeFileRef, "heading">;

function parseLines(match: RegExpExecArray | null): LineRange | undefined {
  if (!match?.[1]) return undefined;
  const start = safePositiveInt(match[1]);
  if (start === undefined) return undefined;
  if (match[2] === undefined) return { start };
  const end = safePositiveInt(match[2]);
  if (end === undefined || end < start) return undefined;
  return end > start ? { start, end } : { start };
}

function parseSpot(hash: string): Spot | undefined {
  if (LINE_LIKE.test(hash)) return parseLines(LINE_HASH.exec(hash));
  try {
    return hash ? { heading: decodeURIComponent(hash) } : undefined;
  } catch {
    return undefined;
  }
}

function parseFileRef(href: string): EeveeFileRef | undefined {
  if (!href.startsWith("eevee:file/")) return undefined;
  let rest = href.slice("eevee:file/".length);
  let spot: Spot | undefined;
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    spot = parseSpot(rest.slice(hashIndex + 1));
    if (!spot) return undefined;
    rest = rest.slice(0, hashIndex);
  }
  let workspace: string | undefined;
  let diff: true | undefined;
  const queryIndex = rest.indexOf("?");
  if (queryIndex >= 0) {
    const query = rest.slice(queryIndex + 1);
    rest = rest.slice(0, queryIndex);
    const params = new URLSearchParams(query);
    for (const [key, value] of params.entries()) {
      if (key === "diff") {
        if (value === "" || value === "1" || value === "true") diff = true;
        else return undefined;
      } else if (key === "workspace") {
        if (!value || value.includes("\0")) return undefined;
        workspace = value;
      } else {
        return undefined;
      }
    }
  }
  const path = normalizeRelativeFilePath(rest);
  if (!path) return undefined;
  return {
    kind: "file",
    path,
    ...(workspace !== undefined && { workspace }),
    ...spot,
    ...(diff && { diff }),
  };
}

export function parseFileLink(href: string, from?: string): EeveeFileRef | undefined {
  const [target = "", hash = ""] = href.split("#", 2);
  const location = target.split("?", 1)[0] ?? "";
  const suffix = LINE_SUFFIX.exec(location);
  const raw = suffix ? location.slice(0, suffix.index) : location;
  if (URL_SCHEME.test(raw) || raw.startsWith("//") || (suffix && !/[./\\]/.test(raw)))
    return undefined;
  const rooted = from !== undefined && raw.startsWith("/");
  const base = rooted ? [] : from?.split("/").slice(0, -1);
  const path = normalizeRelativeFilePath(rooted ? raw.slice(1) : raw, base);
  if (!path) return undefined;
  return { kind: "file", path, ...(suffix ? parseLines(suffix) : parseSpot(hash)) };
}

export function parseEeveeRef(href: string): EeveeRef | undefined {
  if (!href.startsWith("eevee:")) return parseFileLink(href);
  if (href.startsWith("eevee:file/")) return parseFileRef(href);
  return parseResource(href.slice("eevee:".length));
}

export function workspaceBaseName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) ?? trimmed;
}

/** The entry number after publication, or task.attempt for a link read while the reply streams. */
export type RouterFileSource = number | string;

export const routerGeneration = (taskId: number, attempt: number) => `${taskId}.${attempt}`;

export type WorkspaceKey = `ws-${string}`;

/** Names a workspace by its folder, not its place in a list that can change, and without telling the path. */
export function workspaceKey(root: string): WorkspaceKey {
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < root.length; index += 1)
    hash = BigInt.asUintN(64, (hash ^ BigInt(root.charCodeAt(index))) * 0x100000001b3n);
  return `ws-${hash.toString(36)}`;
}

export const publicWorkspaceHint = (hint: string | undefined) =>
  hint && /[\\/]/.test(hint) ? workspaceKey(hint) : hint;

export const workspaceRoot = (workspaces: readonly string[], key: string) =>
  workspaces.find((root) => workspaceKey(root) === key);

export function resolveWorkspaceIndex(
  workspaces: readonly string[],
  hint: string,
): number | undefined {
  if (/^\d+$/.test(hint)) {
    const index = Number(hint);
    return index >= 0 && index < workspaces.length ? index : undefined;
  }
  const exact = workspaces.findIndex((root) => root === hint || workspaceKey(root) === hint);
  if (exact >= 0) return exact;
  const named = workspaces.flatMap((root, index) =>
    workspaceBaseName(root) === hint ? [index] : [],
  );
  if (named.length === 1) return named[0];
  const insensitive = workspaces.flatMap((root, index) =>
    workspaceBaseName(root).toLowerCase() === hint.toLowerCase() ? [index] : [],
  );
  return insensitive.length === 1 ? insensitive[0] : undefined;
}
