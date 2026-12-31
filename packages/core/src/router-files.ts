import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  AssistantEntry,
  type ConversationId,
  defineDocFamily,
  type EntryRecord,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
  type SubmissionId,
  type SubmissionRecord,
  type Tx,
} from "@earendil-works/pi-durable";
import {
  extractContentText,
  formatEeveeRef,
  type LinkOrigin,
  type Workspace,
  workspaceRoot,
} from "@eevee/protocol";
import type { TicketRecord } from "./docs.ts";
import { extractBlockFileRefs, extractImageRefs, extractMarkdownRefs } from "./markdown-refs.ts";
import { logOperation } from "./operational-log.ts";
import type { OpenProjectDeps } from "./project.ts";
import { reportTask } from "./worker-message-window.ts";
import {
  locateWorkspacePath,
  type WorkspaceLocation,
  type WorkspacePath,
  WorkspacePathError,
} from "./workspace-paths.ts";

export type FileQuery = { readonly path: string; readonly diff?: boolean };
export type FileTargets = Record<string, WorkspacePath | null>;
type Match = { target: WorkspacePath; location?: WorkspaceLocation };
type FileOptions = Pick<OpenProjectDeps, "onError" | "isDeletedWorkspaceFile">;

type RequestState = { generation?: string; workspaces: Workspace[]; shown: FileTargets };
const RequestDoc = defineDocFamily<RequestState, null>({
  kind: "eevee.file-request",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ workspaces: [], shown: {} }),
  checkpointWhen: () => true,
});

const FilesDoc = defineDocFamily<{ targets?: FileTargets; source?: string }, null>({
  kind: "eevee.file-links",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

function sourceKey(origin: LinkOrigin) {
  if ("entryId" in origin) return `entry:${origin.entryId}`;
  if ("ticketId" in origin) return `${origin.ticketId}:${origin.revision}`;
  return `generation:${origin.conversationId}:${origin.taskId}:${origin.attempt}`;
}

function shortLinks(text: string, imagesOnly = false) {
  const refs = new Map<string, FileQuery>();
  if (!text.includes("eevee:file/") && !text.includes("](") && !text.includes("]:")) return refs;
  const found = extractImageRefs(text);
  if (!imagesOnly) found.push(...extractMarkdownRefs(text), ...extractBlockFileRefs(text));
  for (const ref of found) {
    if (ref.kind !== "file" || ref.workspace !== undefined) continue;
    if (!refs.has(ref.path) || ref.diff) refs.set(ref.path, ref);
  }
  return refs;
}

const pathKey = (path: string) => `/${path}`;

export function fileHints(
  targets: FileTargets | undefined,
  paths: Iterable<string> = Object.keys(targets ?? {}).map((key) => key.slice(1)),
) {
  let note = "";
  for (const path of paths) {
    const target = targets?.[pathKey(path)];
    const from = formatEeveeRef({ kind: "file", path });
    const to = target ? formatEeveeRef({ kind: "file", ...target }) : "unavailable";
    const line = `\n${from} → ${to}`;
    if (Buffer.byteLength(note + line) > 800) {
      note += "\n… More references omitted. Read a smaller range.";
      break;
    }
    note += line;
  }
  return note
    ? `\n\n[File references: use these targets with the original line ranges]${note}`
    : "";
}

export async function sourceHints(tx: Tx, origin: LinkOrigin, text: string) {
  const refs = shortLinks(text);
  if (!refs.size) return "";
  const doc = await tx.doc(FilesDoc, sourceKey(origin), null);
  const data = doc.source ? await tx.doc(FilesDoc, doc.source, null) : doc;
  return fileHints(data.targets, refs.keys());
}

export async function sourcePage<
  T extends { structuredOutput: string; output: { type: "text"; text: string }[] },
>(tx: Tx, origin: LinkOrigin, page: T, end = page.structuredOutput.length) {
  const text = page.structuredOutput;
  const hints = await sourceHints(tx, origin, text.slice(0, end));
  if (!hints) return page;
  const content = text.slice(0, end) + hints + text.slice(end);
  return { ...page, structuredOutput: content, output: [{ type: "text" as const, text: content }] };
}

export async function saveInputTargets(tx: Tx, id: SubmissionId, targets?: FileTargets) {
  if (targets) (await tx.doc(FilesDoc, `input:${id}`, null)).targets = targets;
}

export async function saveDispatchTargets(
  tx: Tx,
  requestId: string,
  targets?: FileTargets,
  entryId?: number,
) {
  if (!targets) return;
  const source = `dispatch:${requestId}`;
  (await tx.doc(FilesDoc, source, null)).targets = targets;
  if (entryId !== undefined) (await tx.doc(FilesDoc, sourceKey({ entryId }), null)).source = source;
}

export async function dispatchHints(tx: Tx, requestId: string, text: string) {
  if (!shortLinks(text).size) return "";
  return fileHints((await tx.doc(FilesDoc, `dispatch:${requestId}`, null)).targets);
}

export class ProjectFiles {
  readonly #harness: Harness;
  readonly #workspaces: () => readonly Workspace[];
  readonly #options: FileOptions;
  #pending?: Promise<void>;

  constructor(harness: Harness, workspaces: () => readonly Workspace[], options: FileOptions) {
    this.#harness = harness;
    this.#workspaces = workspaces;
    this.#options = options;
  }

  get active() {
    return !!this.#pending;
  }
  idle() {
    return this.#pending ?? Promise.resolve();
  }

  #enqueue<T>(run: () => Promise<T>) {
    const result = this.idle().then(run);
    const pending = result
      .then(
        () => {},
        (error) => {
          if (this.#options.onError) this.#options.onError(error);
          else logOperation("file.capture.failed");
        },
      )
      .finally(() => {
        if (this.#pending === pending) this.#pending = undefined;
      });
    this.#pending = pending;
    return result;
  }

  async begin(conversationId: ConversationId, workspaces: readonly Workspace[], context: Context) {
    await this.#enqueue(() =>
      this.#harness.commit(async (tx) => {
        const live = await tx.doc(LiveDoc, conversationId);
        if (!live.run || !live.generation) return;
        const generation = sourceKey({
          conversationId,
          taskId: live.run.taskId,
          attempt: live.generation.attempt,
        });
        const doc = await tx.doc(RequestDoc, String(conversationId), null);
        if (doc.generation !== generation)
          Object.assign(doc, { generation, workspaces: [...workspaces], shown: {} });
      }, context),
    );
  }

  async #locate(snapshot: readonly Workspace[], ref: FileQuery) {
    try {
      return await locateWorkspacePath(
        this.#workspaces(),
        { path: ref.path },
        { snapshot, isDeleted: ref.diff ? this.#options.isDeletedWorkspaceFile : undefined },
      );
    } catch (error) {
      if (!(error instanceof WorkspacePathError)) throw error;
      return undefined;
    }
  }

  async #resolve(
    refs: ReadonlyMap<string, FileQuery>,
    snapshot: readonly Workspace[],
    prior: FileTargets = {},
  ) {
    const targets: FileTargets = {};
    for (const ref of refs.values()) {
      const key = pathKey(ref.path);
      targets[key] = Object.hasOwn(prior, key)
        ? (prior[key] ?? null)
        : ((await this.#locate(snapshot, ref))?.target ?? null);
    }
    return targets;
  }

  async prepare(text: string) {
    const refs = shortLinks(text);
    return refs.size ? this.#resolve(refs, this.#workspaces()) : undefined;
  }

  captureTicket(ticket: TicketRecord, previous?: TicketRecord) {
    const { id: ticketId, revision, content } = ticket;
    const refs = shortLinks(content);
    if (!refs.size) return;
    const snapshot = this.#workspaces();
    void this.#enqueue(async () => {
      const prior =
        revision > 1
          ? await this.#harness.snapshot(
              FilesDoc,
              sourceKey({ ticketId, revision: revision - 1 }),
              BACKGROUND_CONTEXT,
            )
          : undefined;
      const inherited = prior?.targets ?? {};
      if (!prior?.targets && previous) {
        for (const path of shortLinks(previous.content).keys()) inherited[pathKey(path)] = null;
      }
      const targets = await this.#resolve(refs, snapshot, inherited);
      await this.#harness.commit(async (tx) => {
        (await tx.doc(FilesDoc, sourceKey({ ticketId, revision }), null)).targets = targets;
      }, BACKGROUND_CONTEXT);
    });
  }

  captureSubmission(item: SubmissionRecord) {
    if (
      item.type === "input" &&
      item.status === "placed" &&
      item.conversationId === ROOT_CONVERSATION_ID
    ) {
      void this.#enqueue(() => this.#aliasInput(`input:${item.id}`, item.entry));
    } else if (
      ((item.type === "input" && item.status === "placed") ||
        (item.type === "write" && item.status === "done")) &&
      item.requestId &&
      (item.requestId.startsWith("eevee.worker-input:") ||
        item.requestId.startsWith("eevee.guidance:"))
    ) {
      void this.#enqueue(() => this.#aliasInput(`dispatch:${item.requestId}`, item.entry));
    }
  }

  async #aliasInput(source: string, entryId: number) {
    if (!(await this.#harness.snapshot(FilesDoc, source, BACKGROUND_CONTEXT))) return;
    await this.#harness.commit(async (tx) => {
      (await tx.doc(FilesDoc, sourceKey({ entryId }), null)).source = source;
    }, BACKGROUND_CONTEXT);
  }

  capture(entry: EntryRecord) {
    const task = reportTask(entry);
    if (task) {
      void this.#enqueue(async () => {
        const notice = await this.#harness.commit(
          (tx) => tx.submissionByRequest(ROOT_CONVERSATION_ID, `eevee.ticket.message:${task}`),
          BACKGROUND_CONTEXT,
        );
        if (notice) await this.#aliasInput(`input:${notice.id}`, entry.id);
      });
      return;
    }
    if (!AssistantEntry.is(entry)) return;
    const message = entry.model?.[0];
    const text =
      message?.role === "assistant" && message.stopReason !== "error"
        ? extractContentText(message.content)
        : "";
    const refs = shortLinks(
      text,
      message?.role === "assistant" && message.stopReason === "aborted",
    );
    const snapshot = this.#workspaces();
    const source = sourceKey({ entryId: entry.id });
    const conversation = String(entry.conversationId);
    void this.#enqueue(async () => {
      const request = await this.#harness.snapshot(RequestDoc, conversation, BACKGROUND_CONTEXT);
      const generation = request?.generation;
      if (!generation && (!refs.size || entry.byTaskId !== undefined)) return;
      const targets = await this.#resolve(
        refs,
        generation && request ? request.workspaces : snapshot,
        request?.shown,
      );
      if (generation) Object.assign(targets, request?.shown);
      await this.#harness.commit(async (tx) => {
        if (generation) {
          await tx.retireDoc(RequestDoc, conversation);
          if (Object.keys(targets).length)
            (await tx.doc(FilesDoc, generation, null)).source = source;
        }
        if (Object.keys(targets).length) (await tx.doc(FilesDoc, source, null)).targets = targets;
      }, BACKGROUND_CONTEXT);
    });
  }

  async target(origin: LinkOrigin, ref: FileQuery, context: Context): Promise<Match | undefined> {
    const key = pathKey(ref.path);
    const source = sourceKey(origin);
    const lookup = async (): Promise<Match | undefined> => {
      if ("conversationId" in origin) {
        const conversation = String(origin.conversationId);
        const request = await this.#harness.snapshot(RequestDoc, conversation, context);
        if (request?.generation === source) {
          if (Object.hasOwn(request.shown, key)) return this.#match(request.shown[key]);
          const live = await this.#harness.snapshot(
            LiveDoc,
            origin.conversationId as ConversationId,
            context,
          );
          if (
            live?.run?.taskId !== origin.taskId ||
            live.generation?.attempt !== origin.attempt ||
            !live.generation.message
          )
            return;
          const printed = shortLinks(extractContentText(live.generation.message.content)).get(
            ref.path,
          );
          if (!printed) return;
          const location = await this.#locate(request.workspaces, printed);
          await this.#harness.commit(async (tx) => {
            const doc = await tx.doc(RequestDoc, conversation, null);
            doc.shown[key] = location?.target ?? null;
          }, context);
          if (location && !location.stats && !ref.diff) return;
          return this.#match(location?.target, location);
        }
      }
      const doc = await this.#harness.snapshot(FilesDoc, source, context);
      const data = doc?.source ? await this.#harness.snapshot(FilesDoc, doc.source, context) : doc;
      return this.#match(data?.targets?.[key]);
    };
    if ("conversationId" in origin) return this.#enqueue(lookup);
    await this.idle();
    return lookup();
  }

  #match(
    target: WorkspacePath | null | undefined,
    location?: WorkspaceLocation,
  ): Match | undefined {
    if (!target || !workspaceRoot(this.#workspaces(), target.workspace)) return;
    return { target, location };
  }
}
