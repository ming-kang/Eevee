import { AssetId, ProjectId, TicketId, WorkerId, WorkspaceId } from "./ids.ts";
import type { Workspace } from "./schemas/project.ts";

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
  readonly projectId?: ProjectId;
  readonly path: string;
  readonly workspace?: WorkspaceKey;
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

export type EeveeAssetRef = {
  readonly kind: "asset";
  readonly projectId?: ProjectId;
  readonly assetId: AssetId;
};

export type EeveeRef =
  EeveeTicketRef | EeveeWorkerRef | EeveeFileRef | EeveeMessageRef | EeveeAssetRef;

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

function parseResource(path: string): EeveeRef | undefined {
  const parts = path.split("/");
  const scope = ProjectId.is(parts[0]) ? { projectId: parts[0] } : {};
  if (scope.projectId) parts.shift();
  const [id, child] = parts;
  if (isWorkspaceKey(id) && parts.length > 1) {
    const file = parseFileRef(id, parts.slice(1).join("/"));
    return file && { ...file, ...scope };
  }
  if (WorkerId.is(id)) {
    if (parts.length === 1) return { kind: "worker", ...scope, workerId: id };
    const entryId = parts.length === 2 ? messageEntryId(child) : undefined;
    if (entryId !== undefined) return { kind: "message", ...scope, workerId: id, entryId };
    return;
  }
  if (parts.length !== 1) return;
  if (AssetId.is(id)) return { kind: "asset", ...scope, assetId: id };
  if (TicketId.is(id)) return { kind: "ticket", ...scope, ticketId: id };
  const entryId = messageEntryId(id);
  return entryId === undefined ? undefined : { kind: "message", ...scope, entryId };
}

function encodeFileComponent(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]|\.$/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function formatFileRef({
  path,
  workspace,
  projectId,
  start,
  end,
  heading,
  diff,
}: EeveeFileRef): string {
  if (workspace !== undefined && !isWorkspaceKey(workspace))
    throw new RangeError("Invalid workspace key");
  if (workspace === undefined && (projectId || diff))
    throw new RangeError("Expected a workspace key");
  if (!path && (!workspace || start !== undefined || heading !== undefined || diff))
    throw new RangeError("Expected a workspace root without a view");
  if (
    (start !== undefined && (safePositiveInt(String(start)) !== start || heading !== undefined)) ||
    (end !== undefined &&
      (start === undefined || safePositiveInt(String(end)) !== end || end < start)) ||
    heading === ""
  )
    throw new RangeError("Invalid file view");
  const spot =
    heading === undefined ? "" : `#${encodeFileComponent(heading).replace(/^L(?=\d)/, "%4C")}`;
  const lines = start === undefined ? spot : `#L${start}${end === undefined ? "" : `-L${end}`}`;
  const encoded = path.split("/").map(encodeFileComponent).join("/");
  if (path && explicitPath(encoded) !== path) throw new RangeError("Invalid file path");
  const scope = projectId === undefined ? "" : `${ProjectId.parse(projectId)}/`;
  const base = workspace ? `eevee:${scope}${workspace}/` : "";
  return `${base}${encoded}${diff ? "?diff" : ""}${lines}`;
}

export function formatEeveeRef(ref: EeveeRef): string {
  if (ref.kind === "file") return formatFileRef(ref);
  const scope = ref.projectId === undefined ? "" : `${ProjectId.parse(ref.projectId)}/`;
  const base = `eevee:${scope}`;
  if (ref.kind === "asset") return base + AssetId.parse(ref.assetId);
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
    if (/^[a-zA-Z]:/.test(decoded)) return undefined;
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

function explicitPath(raw: string) {
  const path = raw.endsWith("/") ? raw.slice(0, -1) : raw;
  if (
    path.includes("\\") ||
    path.split("/").some((part) => !part || part === "." || /^%2e$/i.test(part))
  )
    return undefined;
  return normalizeRelativeFilePath(path);
}

function parseFileRef(workspace: WorkspaceKey, target: string): EeveeFileRef | undefined {
  if (!target) return { kind: "file", workspace, path: "" };
  if (/\s/u.test(target)) return;
  const match = /^([^?#]+)(\?diff)?(?:#([^?#]+))?$/.exec(target);
  if (!match?.[1]) return;
  const path = explicitPath(match[1]);
  const spot = match[3] === undefined ? {} : parseSpot(match[3]);
  if (!path || !spot) return;
  return { kind: "file", workspace, path, ...spot, ...(match[2] && { diff: true }) };
}

export function parseFileLink(href: string, from?: string): EeveeFileRef | undefined {
  const [target = "", hash = ""] = href.split("#", 2);
  if (/[?&](?:workspace|diff)(?:=|&|$)/.test(target)) return;
  const location = target.split("?", 1)[0] ?? "";
  const suffix = LINE_SUFFIX.exec(location);
  const raw = suffix ? location.slice(0, suffix.index) : location;
  if (URL_SCHEME.test(raw) || raw.startsWith("//") || (suffix && !/[./\\]/.test(raw)))
    return undefined;
  const rooted = from !== undefined && raw.startsWith("/");
  const base = rooted ? [] : from?.split("/").slice(0, -1);
  const path = normalizeRelativeFilePath(rooted ? raw.slice(1) : raw, base);
  if (!path) return undefined;
  const spot = suffix ? parseLines(suffix) : parseSpot(hash);
  if ((suffix && hash) || ((suffix || hash) && !spot)) return;
  return { kind: "file", path, ...spot };
}

export function bareEeveeLink(source: string): string | undefined {
  const raw = /^eevee:[^\s<>()[\]`"'，。；！？）】]+/u.exec(source)?.[0].replace(/[.,;!]+$/u, "");
  return raw && parseEeveeRef(raw) ? raw : undefined;
}

export function parseEeveeRef(href: string): EeveeRef | undefined {
  if (!href.startsWith("eevee:")) return parseFileLink(href);
  return parseResource(href.slice("eevee:".length));
}

export function workspaceBaseName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) ?? trimmed;
}

export function projectFileRoots(project: {
  readonly workDir: string;
  readonly workspaces: readonly Workspace[];
}): Workspace[] {
  return [...project.workspaces, { key: "work", path: project.workDir, binding: 1 }];
}

export type WorkspaceKey = "work" | `ws-${string}`;
export const WORKSPACE_KEY = new RegExp(`^(?:work|${WorkspaceId.source})$`);
export const isWorkspaceKey = (value: unknown): value is WorkspaceKey =>
  typeof value === "string" && WORKSPACE_KEY.test(value);

export const workspaceRoot = (workspaces: readonly Workspace[], key: string) =>
  workspaces.find((root) => root.key === key);
