import {
  BackgroundTaskId,
  type EeveeFileRef,
  type EeveeMessageRef,
  type EeveeTicketRef,
  type EeveeWorkerRef,
  formatEeveeRef,
  type ProjectId,
  QuestionId,
  resolveWorkspaceIndex,
  TicketId,
  WorkerId,
  workspaceBaseName,
} from "@eevee/protocol";
import type { BoardSelection } from "./board.ts";
import type { RouterFocus } from "./eevee-links.ts";
import { dockedTicket, type FileSpot, type Place, START, type WorkerSpot } from "./place.ts";
import { entryIdFromKey } from "./transcript-history.ts";
import { questionIdFromKey } from "./transcript-position.ts";

export type Address = {
  readonly project?: string;
  readonly place: Place;
  readonly lost?: true;
};

type LinkedRef = EeveeTicketRef | EeveeWorkerRef | EeveeFileRef | EeveeMessageRef;

const PROJECT = /^p-[0-9a-f]{8}/;
const LINES = /^([1-9]\d{0,8})(?:-([1-9]\d{0,8}))?$/;
const COUNT = /^[1-9]\d{0,14}$/;

export const projectSlug = (id: ProjectId) => id.slice(0, 10);

export type Whereabouts = "conversation" | "ticket" | "board" | "files";

export function whereabouts(place: Place): Whereabouts {
  if (place.surface === "inspector") return dockedTicket(place) ? "ticket" : "board";
  if (place.center === "document") return "files";
  return place.center === "ticket" && place.selection ? "ticket" : "conversation";
}

function messageStep(message: RouterFocus | undefined) {
  if (!message) return [];
  if ("id" in message) return [QuestionId.parse(message.id)];
  const entryId = "key" in message ? entryIdFromKey(message.key) : message.entryId;
  if (entryId !== undefined) return [`m-${entryId}`];
  const question = "key" in message && questionIdFromKey(message.key);
  return question ? [question] : [];
}

const workerSteps = ({ workerId, view }: WorkerSpot) => [
  WorkerId.parse(workerId),
  ...(view ? [view] : []),
];

function ticketSteps({ id, delivery, resultFocus, panel, section }: BoardSelection): string[] {
  const ticket = TicketId.parse(id);
  if (panel) {
    const worker = [ticket, WorkerId.parse(panel.workerId)];
    if (panel.kind === "task") return [...worker, BackgroundTaskId.parse(panel.taskId)];
    return panel.kind === "record" ? [...worker, `m-${panel.entryId}`] : worker;
  }
  if (delivery)
    return [
      ticket,
      "delivery",
      String(delivery.revision),
      ...(delivery.item ? ["item", String(delivery.item)] : []),
    ];
  if (resultFocus) return [ticket, ...workerSteps(resultFocus)];
  return section ? [ticket, section] : [ticket];
}

function fileSteps(file: FileSpot | undefined) {
  if (!file) return "files";
  const { workspace, start, end, heading, diff } = file;
  const query = [
    workspace !== undefined && `in=${encodeURIComponent(workspace)}`,
    start !== undefined && `lines=${start}${end !== undefined && end > start ? `-${end}` : ""}`,
    heading !== undefined && `at=${encodeURIComponent(heading)}`,
    diff && "diff",
  ].filter(Boolean);
  const path = file.path.split("/").map(encodeURIComponent).join("/");
  return `files/${path}${query.length ? `?${query.join("&")}` : ""}`;
}

export function formatAddress(project: string | undefined, place: Place): string {
  if (!project) return "";
  const steps = () => {
    switch (whereabouts(place)) {
      case "conversation":
        return messageStep(place.message);
      case "ticket":
        return place.selection ? ticketSteps(place.selection) : [];
      case "files":
        return [fileSteps(place.file ?? place.folder)];
      case "board":
        return place.worker ? workerSteps(place.worker) : ["board"];
    }
  };
  return `#/${[project, ...steps()].join("/")}`;
}

const board = (place: Partial<Place> = {}): Place => ({
  ...START,
  surface: "inspector",
  ...place,
});

const inFile = (file?: FileSpot): Place => ({
  ...START,
  center: "document",
  ...(file && { file }),
});

const inTicket = (id: TicketId, selection: Omit<BoardSelection, "id"> = {}) =>
  board({ selection: { id, ...selection } });

const isView = (value: string | undefined) => value === "report" || value === "result";

function parseTicket(id: TicketId, [first, second, ...rest]: readonly string[]): Place | undefined {
  if (first === undefined) return inTicket(id);
  if (first === "delivery") {
    if (!COUNT.test(second ?? "")) return;
    const revision = Number(second);
    if (!rest.length) return inTicket(id, { delivery: { revision } });
    if (rest.length !== 2 || rest[0] !== "item" || !COUNT.test(rest[1] ?? "")) return;
    return inTicket(id, { delivery: { revision, item: Number(rest[1]) } });
  }
  if (rest.length) return;
  if (second === undefined && (first === "workers" || first === "timeline"))
    return inTicket(id, { section: first });
  if (!WorkerId.is(first)) return;
  const workerId = first;
  if (second === undefined) return inTicket(id, { panel: { kind: "run", workerId } });
  if (isView(second)) return inTicket(id, { resultFocus: { workerId, view: second } });
  if (BackgroundTaskId.is(second))
    return inTicket(id, { panel: { kind: "task", workerId, taskId: second } });
  const entryId = messageEntry(second);
  return entryId === undefined
    ? undefined
    : inTicket(id, { panel: { kind: "record", workerId, entryId } });
}

function messageEntry(step: string) {
  const serial = step.startsWith("m-") ? step.slice(2) : "";
  return COUNT.test(serial) ? Number(serial) : undefined;
}

function parseFile(steps: readonly string[], query: string): Place | undefined {
  if (!steps.length) return inFile();
  if (steps.some((step) => !step || step === "." || step === ".." || /[\\/\0]/.test(step))) return;
  const params = new URLSearchParams(query);
  const workspace = params.get("in") || undefined;
  const heading = params.get("at") || undefined;
  const lines = LINES.exec(params.get("lines") ?? "");
  const start = lines?.[1] ? Number(lines[1]) : undefined;
  const end = lines?.[2] ? Number(lines[2]) : undefined;
  return inFile({
    path: steps.join("/"),
    ...(workspace && { workspace }),
    ...(start !== undefined && { start }),
    ...(start !== undefined && end !== undefined && end > start && { end }),
    ...(heading && { heading }),
    ...(params.has("diff") && { diff: true }),
  });
}

function parsePlace(steps: readonly string[], query: string): Place | undefined {
  const [first, ...rest] = steps;
  if (!first) return START;
  if (first === "files") return parseFile(rest, query);
  if (TicketId.is(first)) return parseTicket(first, rest);
  if (WorkerId.is(first)) {
    const [view, extra] = rest;
    if (extra !== undefined || (view !== undefined && !isView(view))) return;
    return board({ worker: { workerId: first, ...(view && { view }) } });
  }
  if (rest.length) return;
  if (first === "board") return board();
  if (QuestionId.is(first)) return { ...START, message: { kind: "question", id: first } };
  const entryId = messageEntry(first);
  return entryId === undefined ? undefined : { ...START, message: { kind: "message", entryId } };
}

export const isAddress = (hash: string) => hash.startsWith("#/");

export function parseAddress(hash: string): Address {
  if (!isAddress(hash)) return { place: START };
  const [path = "", query = ""] = hash.slice(2).split("?", 2);
  if (!path) return { place: START };
  const [head = "", ...rest] = path.replace(/\/+$/, "").split("/");
  const project = PROJECT.exec(head)?.[0];
  if (!project) return { place: START, lost: true };
  try {
    const place = parsePlace(rest.map(decodeURIComponent), query);
    if (place) return { project, place };
  } catch {}
  return { project, place: START, lost: true };
}

export function workspaceHint(workspaces: readonly string[], index: number): string | undefined {
  const root = workspaces[index];
  if (root === undefined || workspaces.length < 2) return undefined;
  const name = workspaceBaseName(root);
  return resolveWorkspaceIndex(workspaces, name) === index ? name : String(index);
}

export function addressOf(
  ref: LinkedRef,
  origin: ProjectId,
  workspaces: readonly string[] = [],
): string {
  const project = projectSlug(("projectId" in ref && ref.projectId) || origin);
  switch (ref.kind) {
    case "message":
      return formatAddress(project, { ...START, message: ref });
    case "worker":
      return formatAddress(
        project,
        board({ worker: { workerId: ref.workerId, ...(ref.view && { view: ref.view }) } }),
      );
    case "ticket":
      return formatAddress(
        project,
        inTicket(ref.ticketId, {
          ...(ref.revision !== undefined && {
            delivery: { revision: ref.revision, item: ref.item },
          }),
        }),
      );
    case "file": {
      const { path, start, end, heading, diff } = ref;
      const index =
        ref.workspace === undefined ? undefined : resolveWorkspaceIndex(workspaces, ref.workspace);
      const workspace = index === undefined ? undefined : workspaceHint(workspaces, index);
      return formatAddress(project, inFile({ path, workspace, start, end, heading, diff }));
    }
  }
}

export const ticketAddress = (id: ProjectId, selection: BoardSelection) =>
  formatAddress(projectSlug(id), board({ selection }));

export const projectAddress = (id: ProjectId) => formatAddress(projectSlug(id), START);

export const webLink = (address: string, page: Pick<Location, "origin" | "pathname"> = location) =>
  `${page.origin}${page.pathname}${address}`;

const WEB_LINK = /https?:\/\/[^\s<>"'`#]+(#\/p-[0-9a-f]{8}(?:[\w\-/%=&~.?]*[\w\-/%=&~])?)/g;

function refOf(
  { project, place, lost }: Address,
  origin: ProjectId,
  projects: readonly { readonly id: ProjectId }[],
) {
  if (lost) return;
  const id = projects.find((item) => projectSlug(item.id) === project)?.id;
  if (!id) return;
  const scope = id === origin ? {} : { projectId: id };
  const { selection, worker, message, file } = place;
  if (worker) return formatEeveeRef({ kind: "worker", ...scope, ...worker });
  if (selection) {
    const { panel, resultFocus, delivery } = selection;
    if (panel) return formatEeveeRef({ kind: "worker", ...scope, workerId: panel.workerId });
    if (resultFocus) return formatEeveeRef({ kind: "worker", ...scope, ...resultFocus });
    return formatEeveeRef({ kind: "ticket", ...scope, ticketId: selection.id, ...delivery });
  }
  if (id !== origin) return;
  if (message && "entryId" in message) return formatEeveeRef(message);
  if (file) return formatEeveeRef({ kind: "file", ...file });
}

export function quoteWebLinks(
  text: string,
  origin: ProjectId,
  projects: readonly { readonly id: ProjectId }[] = [],
) {
  return text.replace(
    WEB_LINK,
    (link, hash: string) => refOf(parseAddress(hash), origin, projects) ?? link,
  );
}
