import { createHash } from "node:crypto";
import type { Message } from "@earendil-works/pi-ai";
import type {
  ContextEdit,
  Cursor,
  EntryId,
  EntryQuery,
  EntryRecord,
  Page,
} from "@earendil-works/pi-durable";
import { canonicalJson, discoverPromptTemplates, expandPromptTemplate } from "@eevee/agent";
import {
  annotationBlock,
  type CompactConversationRequest,
  type CompactConversationResponse,
  type CreateProjectRequest,
  type DeleteProjectResponse,
  type EntriesQuery,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type GetProjectResponse,
  type ListEntriesResponse,
  type ListProjectFilesResponse,
  type ListPromptTemplatesResponse,
  type OkResponse,
  type ProjectFilesQuery,
  type ProjectFileTreeQuery,
  type ProjectFileTreeResponse,
  type ProjectId,
  type ProjectSummary,
  type ResolveProjectFileQuery,
  type ResolveProjectFileResponse,
  type SendMessageRequest,
  splitAnnotations,
  type TicketId,
  type UpdateProjectRequest,
  type WorkerId,
} from "@eevee/protocol";
import { ProjectBlobStore } from "./conversation-blobs.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  type DataDirLayout,
  prepareProjectDirectory,
  projectPaths,
  removeTrash,
  trashProjectDirectory,
} from "./data-dir.ts";
import { commitConfig } from "./engine-config.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import { expandMessageSkills } from "./engine-skills.ts";
import type { ProjectOpsDeps } from "./project-ops-deps.ts";
import { assertWorkspacesReady } from "./readiness.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore, ProjectDeletion } from "./store.ts";
import { buildUserMessageContent } from "./workspace-attachments.ts";
import { resolveWorkspaceRef } from "./workspace-files.ts";

export type ProjectsHandle = ReturnType<typeof createProjectsHandle>;

function toEntryModelMessage(message: Message): EntryModelMessagePayload {
  return { ...message };
}

function toEntryEdit(edit: ContextEdit): Record<string, unknown> {
  return { ...edit };
}

function toEntryRecordPayload(entry: EntryRecord): EntryRecordPayload {
  return {
    id: entry.id,
    conversationId: entry.conversationId,
    kind: entry.kind,
    ...(entry.model === undefined ? {} : { model: entry.model.map(toEntryModelMessage) }),
    ...(entry.data === undefined ? {} : { data: entry.data }),
    ...(entry.head === undefined ? {} : { head: entry.head }),
    ...(entry.edits === undefined ? {} : { edits: entry.edits.map(toEntryEdit) }),
    ...(entry.byTaskId === undefined ? {} : { byTaskId: entry.byTaskId }),
  };
}

function toEntriesPage(page: Page<EntryRecord, Cursor>, scope: string): ListEntriesResponse {
  return {
    entries: page.items.map(toEntryRecordPayload),
    ...(page.next === undefined ? {} : { nextCursor: encodeCursor(page.next, scope) }),
  };
}

function prepareEntriesQuery(
  params: EntriesQuery,
  scope: string,
): {
  readonly query: Omit<EntryQuery, "conversationId">;
  readonly limit: number;
  readonly cursor: ReturnType<typeof decodeCursor> | undefined;
} {
  const { order, minEntryId, maxEntryId, limit = 50 } = params;
  const cursor = params.cursor === undefined ? undefined : decodeCursor(params.cursor, scope);
  const query: Omit<EntryQuery, "conversationId"> = {
    ...(order === undefined ? {} : { order }),
    ...(minEntryId === undefined ? {} : { minEntryId: minEntryId as EntryId }),
    ...(maxEntryId === undefined ? {} : { maxEntryId: maxEntryId as EntryId }),
  };
  return { query, limit, cursor };
}

function routerSendOptions(input: SendMessageRequest) {
  const { text = "", attachments = [], mode = "steer", requestId, replaces } = input;
  const original = { text, ...(attachments.length && { attachments }) };
  const options = { mode, original, ...(replaces !== undefined && { replaces }) };
  if (requestId === undefined) return options;
  const fingerprint = createHash("sha256")
    .update(canonicalJson({ text, attachments, mode }))
    .digest("hex");
  return { ...options, request: { requestId, fingerprint } };
}

async function prepareMessageContent(
  deps: ProjectOpsDeps,
  projectId: ProjectId,
  input: SendMessageRequest,
) {
  const project = deps.requireProject(projectId);
  const { annotations, body } = splitAnnotations(input.text ?? "");
  const rawText = await expandPromptTemplate(deps.layout.root, project.workspaces, body);
  const expandedText =
    rawText.length > 0 ? await expandMessageSkills(deps.skills, projectId, rawText) : "";
  const routerModel = deps.knobs.current().modelSlots.router;
  const model = routerModel
    ? deps.models().getModel(routerModel.provider, routerModel.modelId)
    : undefined;
  const content = await buildUserMessageContent({
    annotations: annotationBlock(annotations),
    text: expandedText,
    ...(input.attachments === undefined ? {} : { attachments: input.attachments }),
    workspaces: project.workspaces,
    model,
  });
  deps.requireProject(projectId);
  return content;
}

async function finishProjectDeletion(
  layout: DataDirLayout,
  store: EngineStore,
  deletion: ProjectDeletion,
): Promise<string | undefined> {
  const trash = await trashProjectDirectory(layout, deletion);
  store.finishProjectDeletion(deletion);
  return trash;
}

export async function sweepDeletedProjects(
  layout: DataDirLayout,
  store: EngineStore,
): Promise<void> {
  for (const deletion of store.listDeletingProjects()) {
    try {
      await finishProjectDeletion(layout, store, deletion);
    } catch (error) {
      console.warn(`Could not finish deletion of project "${deletion.id}":`, error);
    }
  }
  await removeTrash(layout.trashDir);
}

export function createProjectsHandle(deps: ProjectOpsDeps) {
  const { assertOpen, pool } = deps;
  const inputQueue = new KeyedSerialQueue();
  const blobStores = new Map<ProjectId, ProjectBlobStore>();

  function conversationBlobs(projectId: ProjectId): ProjectBlobStore {
    deps.requireProject(projectId);
    const cached = blobStores.get(projectId);
    if (cached) return cached;
    const blobs = new ProjectBlobStore(projectPaths(deps.layout, projectId).dir, projectId);
    blobStores.set(projectId, blobs);
    return blobs;
  }

  return {
    create: guardAsync(assertOpen, async (input: CreateProjectRequest): Promise<ProjectSummary> => {
      const ready = { ...input, workspaces: await assertWorkspacesReady(input.workspaces) };
      const created = deps.store.transaction(() => {
        const project = deps.store.createProject(ready);
        prepareProjectDirectory(deps.layout, project.id, "create");
        return project;
      });
      pool.notifyProjectCreated(created.id);
      return created;
    }),

    list: guardSync(assertOpen, () => deps.store.listProjects()),

    get: deps.requireProject,

    update: async (
      projectId: ProjectId,
      patch: UpdateProjectRequest,
    ): Promise<GetProjectResponse> => {
      deps.requireProject(projectId);
      const ready = {
        ...patch,
        workspaces: patch.workspaces && (await assertWorkspacesReady(patch.workspaces)),
      };
      return commitConfig(deps, projectId, () => {
        const updated = deps.store.updateProject(projectId, ready);
        if (updated === undefined) {
          throw new EngineError("project_not_found", `Unknown project ${projectId}`);
        }
        return { project: updated };
      });
    },

    delete: guardAsync(assertOpen, async (projectId: ProjectId): Promise<DeleteProjectResponse> => {
      const trash = await pool.deleteProject(projectId, (deletion) =>
        finishProjectDeletion(deps.layout, deps.store, deletion),
      );
      blobStores.delete(projectId);
      if (trash !== undefined) await removeTrash(trash);
      return { ok: true, id: projectId };
    }),

    listFiles: async (
      projectId: ProjectId,
      { workspace, q = "", limit }: ProjectFilesQuery,
    ): Promise<ListProjectFilesResponse> => {
      const { workspaces } = deps.requireProject(projectId);
      const root = workspace === undefined ? undefined : workspaces[workspace];
      if (workspace !== undefined && root === undefined) {
        throw new EngineError("workspace_not_found", `Unknown workspace index ${workspace}`);
      }
      const files = await deps.workspaceIndex.search(
        root === undefined ? workspaces : [root],
        q,
        limit,
      );
      return {
        files: workspace === undefined ? files : files.map((file) => ({ ...file, workspace })),
      };
    },

    listFileTree: async (
      projectId: ProjectId,
      query: ProjectFileTreeQuery,
    ): Promise<ProjectFileTreeResponse> =>
      deps.workspaceIndex.listTree(deps.requireProject(projectId).workspaces, query),

    resolveFile: async (
      projectId: ProjectId,
      { routerEntryId, ...source }: ResolveProjectFileQuery,
    ): Promise<ResolveProjectFileResponse> => {
      const target =
        routerEntryId === undefined
          ? source
          : await pool.withProject(projectId, ({ router }) =>
              router.fileTarget(routerEntryId, source),
            );
      if (!target)
        throw new EngineError("file_not_found", `Workspace file not found: ${source.path}`, {
          params: { path: source.path },
        });
      const { workspaces } = deps.requireProject(projectId);
      return resolveWorkspaceRef(workspaces, target);
    },

    listPromptTemplates: async (projectId: ProjectId): Promise<ListPromptTemplatesResponse> => {
      const { workspaces } = deps.requireProject(projectId);
      const templates = await discoverPromptTemplates(deps.layout.root, workspaces);
      return {
        templates: templates.map(({ name, description, argumentHint }) => ({
          name,
          description,
          ...(argumentHint === undefined ? {} : { argumentHint }),
        })),
      };
    },

    sendRouterMessage: (projectId: ProjectId, input: SendMessageRequest) =>
      inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) =>
          router.send(
            () => prepareMessageContent(deps, projectId, input),
            routerSendOptions(input),
          ),
        ),
      ),

    restoreRouterInputs: (projectId: ProjectId, id?: number) =>
      inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) => router.restoreInputs(id)),
      ),

    retryRouter: async (projectId: ProjectId): Promise<OkResponse> => {
      await inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) => router.retry()),
      );
      return { ok: true };
    },

    compactRouter: async (
      projectId: ProjectId,
      { instructions }: CompactConversationRequest,
    ): Promise<CompactConversationResponse> => {
      using leases = new DisposableStack();
      const wait = await inputQueue.enqueue(projectId, async () => {
        const project = leases.use(await pool.acquireProject(projectId));
        return project.handle.router.startCompaction(instructions?.trim() || undefined);
      });
      return await wait();
    },

    conversationBlobs,

    listEntries: async (
      projectId: ProjectId,
      params: EntriesQuery,
      worker?: { readonly ticketId: TicketId; readonly workerId: WorkerId },
    ): Promise<ListEntriesResponse> => {
      const scope = JSON.stringify([projectId, worker?.workerId ?? "router"]);
      const { query, limit, cursor } = prepareEntriesQuery(params, scope);
      return pool.withProject(projectId, async ({ router, tickets }) => {
        const page = worker
          ? await tickets.entries(worker.ticketId, worker.workerId, query, limit, cursor)
          : await router.entries(query, limit, cursor);
        return conversationBlobs(projectId).project(toEntriesPage(page, scope));
      });
    },
  };
}
