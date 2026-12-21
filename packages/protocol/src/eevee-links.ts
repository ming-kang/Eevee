import { MAX_SERIAL, NoteId, ProjectId, TicketId, WorkerId } from "./ids.ts";

export type EeveeTicketRef = {
  readonly kind: "ticket";
  readonly projectId?: ProjectId;
  readonly ticketId: TicketId;
  readonly revision?: number;
  readonly item?: number;
};

export type EeveeWorkerRef = {
  readonly kind: "worker";
  readonly projectId?: ProjectId;
  readonly workerId: WorkerId;
  readonly view?: "result" | "report";
};

export type EeveeFileRef = {
  readonly kind: "file";
  readonly path: string;
  readonly workspace?: string;
  readonly start?: number;
  readonly end?: number;
  readonly diff?: true;
};

export type EeveeMessageRef = {
  readonly kind: "message";
  readonly entryId: number;
};

export type EeveeNoteRef = { readonly kind: "note"; readonly noteId: NoteId };

export type EeveeRef =
  | EeveeNoteRef
  | EeveeTicketRef
  | EeveeWorkerRef
  | EeveeFileRef
  | EeveeMessageRef;

const LINE_HASH = /^L([1-9]\d*)(?:-L?([1-9]\d*))?$/;

function safePositiveInt(raw: string): number | undefined {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 1 && value < Number.MAX_SAFE_INTEGER
    ? value
    : undefined;
}

function resourceNumber(raw: string | undefined): number | undefined {
  const n = Number(raw);
  return Number.isSafeInteger(n) && n > 0 && n <= MAX_SERIAL && String(n) === raw ? n : undefined;
}

function parseResource(path: string): EeveeTicketRef | EeveeWorkerRef | undefined {
  const parts = path.split("/");
  const scope = ProjectId.is(parts[0]) ? { projectId: parts[0] } : {};
  if (scope.projectId) parts.shift();
  const [id, view, version, label, position] = parts;
  if (WorkerId.is(id)) {
    if (parts.length === 1) return { kind: "worker", ...scope, workerId: id };
    if (parts.length === 2 && (view === "result" || view === "report")) {
      return { kind: "worker", ...scope, workerId: id, view };
    }
    return;
  }
  if (!TicketId.is(id)) return;
  if (parts.length === 1) return { kind: "ticket", ...scope, ticketId: id };
  const revision = resourceNumber(version);
  if (view !== "delivery" || revision === undefined) return;
  if (parts.length === 3) return { kind: "ticket", ...scope, ticketId: id, revision };
  const item = resourceNumber(position);
  if (parts.length === 5 && label === "item" && item !== undefined) {
    return { kind: "ticket", ...scope, ticketId: id, revision, item };
  }
}

export function formatEeveeRef(
  ref: EeveeNoteRef | EeveeTicketRef | EeveeWorkerRef | EeveeMessageRef,
): string {
  if (ref.kind === "note") return `eevee:${NoteId.parse(ref.noteId)}`;
  if (ref.kind === "message") {
    if (safePositiveInt(String(ref.entryId)) !== ref.entryId)
      throw new RangeError("Invalid Router message ID");
    return `eevee:m-${ref.entryId}`;
  }
  const scope = ref.projectId === undefined ? "" : `${ProjectId.parse(ref.projectId)}/`;
  const base = `eevee:${scope}`;
  if (ref.kind === "worker") {
    return base + WorkerId.parse(ref.workerId) + (ref.view ? `/${ref.view}` : "");
  }
  const ticket = base + TicketId.parse(ref.ticketId);
  if (ref.revision === undefined && ref.item === undefined) return ticket;
  if (
    resourceNumber(String(ref.revision)) === undefined ||
    (ref.item !== undefined && resourceNumber(String(ref.item)) === undefined)
  ) {
    throw new RangeError("Invalid delivery revision or item");
  }
  const delivery = `${ticket}/delivery/${ref.revision}`;
  return ref.item === undefined ? delivery : `${delivery}/item/${ref.item}`;
}

function normalizeRelativeFilePath(raw: string): string | undefined {
  if (!raw || raw.startsWith("/") || raw.startsWith("\\")) return undefined;
  const parts = raw.replaceAll("\\", "/").split("/");
  const clean: string[] = [];
  for (const part of parts) {
    let decoded: string;
    try {
      decoded = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (!decoded || decoded === ".") continue;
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

function parseFileRef(href: string): EeveeFileRef | undefined {
  if (!href.startsWith("eevee:file/")) return undefined;
  let rest = href.slice("eevee:file/".length);
  let start: number | undefined;
  let end: number | undefined;
  const hashIndex = rest.indexOf("#");
  if (hashIndex >= 0) {
    const hash = rest.slice(hashIndex + 1);
    rest = rest.slice(0, hashIndex);
    const match = LINE_HASH.exec(hash);
    if (!match?.[1]) return undefined;
    start = safePositiveInt(match[1]);
    if (start === undefined) return undefined;
    if (match[2] !== undefined) {
      end = safePositiveInt(match[2]);
      if (end === undefined || end < start) return undefined;
    }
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
      } else if (key === "mode") {
        if (value === "diff") diff = true;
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
    ...(start !== undefined && { start }),
    ...(start !== undefined && end !== undefined && end > start && { end }),
    ...(diff && { diff }),
  };
}

export function parseEeveeRef(href: string): EeveeRef | undefined {
  if (!href.startsWith("eevee:")) return undefined;
  const path = href.slice("eevee:".length);
  if (NoteId.is(path)) return { kind: "note", noteId: path };
  const message = /^eevee:m-([1-9]\d*)$/.exec(href);
  if (message?.[1]) {
    const entryId = safePositiveInt(message[1]);
    return entryId === undefined ? undefined : { kind: "message", entryId };
  }
  return href.startsWith("eevee:file/") ? parseFileRef(href) : parseResource(path);
}

export function workspaceBaseName(root: string): string {
  const trimmed = root.replace(/[\\/]+$/, "");
  const parts = trimmed.split(/[\\/]/);
  return parts.at(-1) ?? trimmed;
}

export function resolveWorkspaceIndex(
  workspaces: readonly string[],
  hint: string,
): number | undefined {
  if (/^\d+$/.test(hint)) {
    const index = Number(hint);
    return index >= 0 && index < workspaces.length ? index : undefined;
  }
  const exact = workspaces.indexOf(hint);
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
