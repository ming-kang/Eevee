import { createHash, randomUUID } from "node:crypto";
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
  type AgentRef,
  annotationBlock,
  type CompactConversationRequest,
  type CompactConversationResponse,
  type CreateProjectRequest,
  type DeleteProjectResponse,
  type EntriesQuery,
  type EntryModelMessagePayload,
  type EntryRecordPayload,
  type GetProjectResponse,
  isAnnotation,
  type ListEntriesResponse,
  type ListProjectFilesResponse,
  type ListProjectsResponse,
  type ListPromptTemplatesResponse,
  type OkResponse,
  type ProjectFilesQuery,
  type ProjectFileTreeQuery,
  type ProjectFileTreeResponse,
  type ProjectId,
  type ProjectSummary,
  projectFileRoots,
  type ResolveProjectFileQuery,
  type ResolveProjectFileResponse,
  type SendMessageRequest,
  type UpdateProjectRequest,
  workspaceRoot,
} from "@eevee/protocol";
import { ProjectBlobStore } from "./conversation-blobs.ts";
import { decodeCursor, encodeCursor } from "./cursor.ts";
import {
  createProjectDirectory,
  type DataDirLayout,
  projectDirectoryExists,
  projectPaths,
} from "./data-dir.ts";
import { commitConfig } from "./engine-config.ts";
import { EngineError, guardAsync, guardSync } from "./engine-error.ts";
import { expandMessageSkills } from "./engine-skills.ts";
import { createProjectAssets } from "./project-assets.ts";
import { finishProjectDeletion } from "./project-deletion.ts";
import type { ProjectOpsDeps } from "./project-ops-deps.ts";
import { assertWorkspacesReady } from "./readiness.ts";
import { KeyedSerialQueue } from "./serial-queue.ts";
import type { EngineStore } from "./store.ts";
import { buildUserMessageContent } from "./workspace-attachments.ts";
import { createDirectoryBrowser } from "./workspace-directory.ts";
import { requireWorkspace, resolveWorkspaceRef, workspaceFileResponse } from "./workspace-files.ts";
import { isDeletedWorkspaceFile } from "./workspace-git.ts";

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
  const { text = "", attachments, annotations, mode = "steer", requestId, returnId } = input;
  if (annotations?.some((item) => !isAnnotation(item)))
    throw new EngineError("invalid_request", "Invalid message annotation.");
  if (returnId !== undefined && !requestId)
    throw new EngineError("invalid_request", "Resending a returned draft requires a request ID.");
  const original = {
    text,
    ...(attachments?.length && { attachments }),
    ...(annotations?.length && { annotations }),
    ...(input.pastes?.length ? { pastes: input.pastes } : {}),
  };
  const options = { mode, original, ...(returnId !== undefined && { returnId }) };
  const fingerprint = createHash("sha256").update(canonicalJson(options)).digest("hex");
  return { ...options, request: { requestId: requestId ?? randomUUID(), fingerprint } };
}

async function prepareMessageContent(
  deps: ProjectOpsDeps,
  assets: ReturnType<typeof createProjectAssets>,
  projectId: ProjectId,
  { original, request }: ReturnType<typeof routerSendOptions>,
) {
  const project = deps.requireProject(projectId);
  const { annotations, text: body } = original;
  const rawText = await expandPromptTemplate(
    deps.layout.root,
    project.workspaces.map((root) => root.path),
    body,
  );
  const expandedText =
    rawText.length > 0 ? await expandMessageSkills(deps.skills, projectId, rawText) : "";
  const routerModel = deps.knobs.current().modelSlots.router;
  const model = routerModel
    ? deps.models().getModel(routerModel.provider, routerModel.modelId)
    : undefined;
  const content = await buildUserMessageContent({
    annotations: annotationBlock(annotations),
    mentionText: body,
    resolveAsset: (asset) => assets.resolve(projectId, asset),
    text: expandedText,
    requestId: request.requestId,
    ...(original.attachments && { attachments: original.attachments }),
    workspaces: projectFileRoots(project),
    model,
  });
  if (deps.requireProject(projectId).workspaceRevision !== project.workspaceRevision)
    throw new EngineError(
      "revision_conflict",
      "Workspace list changed while preparing the message",
    );
  return content;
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
}

export function createProjectsHandle(deps: ProjectOpsDeps) {
  const { assertOpen, pool } = deps;
  const assets = createProjectAssets(deps);
  const inputQueue = new KeyedSerialQueue();
  const blobStores = new Map<ProjectId, ProjectBlobStore>();

  function fileRoots(projectId: ProjectId) {
    const project = deps.requireProject(projectId);
    if (!projectDirectoryExists(project.workDir))
      throw new EngineError("workspace_missing", "Project files directory is missing", {
        params: { path: project.workDir },
      });
    return projectFileRoots(project);
  }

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
      const ready = {
        ...input,
        workspaces: [...new Set(await assertWorkspacesReady(input.workspaces))],
      };
      const created = deps.store.transaction(() => {
        const project = deps.store.createProject(ready);
        createProjectDirectory(deps.layout, project.id);
        return project;
      });
      pool.notifyProjectCreated(created.id);
      return created;
    }),

    list: guardSync(
      assertOpen,
      (): ListProjectsResponse => ({
        projects: deps.store.listProjects(),
        unreadable: deps.store.unreadableProjects(),
      }),
    ),

    get: deps.requireProject,

    update: async (
      projectId: ProjectId,
      patch: UpdateProjectRequest,
    ): Promise<GetProjectResponse> => {
      deps.requireProject(projectId);
      const ready = structuredClone(patch);
      if (ready.workspaces) {
        const { roots } = ready.workspaces;
        const checked = await assertWorkspacesReady(roots.map(({ path }) => path));
        for (const [i, path] of checked.entries()) {
          const root = roots[i];
          if (root) root.path = path;
        }
      }
      return commitConfig(deps, projectId, () => {
        const updated = deps.store.updateProject(projectId, ready);
        if (updated === undefined) {
          throw new EngineError("project_not_found", `Unknown project ${projectId}`);
        }
        pool.notifyProjectUpdated(projectId);
        return { project: updated };
      });
    },

    delete: guardAsync(assertOpen, async (projectId: ProjectId): Promise<DeleteProjectResponse> => {
      await pool.deleteProject(projectId, (deletion) =>
        finishProjectDeletion(deps.layout, deps.store, deletion),
      );
      blobStores.delete(projectId);
      return { ok: true, id: projectId };
    }),

    fileRoots,

    listFiles: async (
      projectId: ProjectId,
      { workspace, q = "", limit }: ProjectFilesQuery,
    ): Promise<ListProjectFilesResponse> => {
      const workspaces = fileRoots(projectId);
      const searched =
        workspace === undefined ? workspaces : [requireWorkspace(workspaces, workspace)];
      return { files: await deps.workspaceIndex.search(projectId, searched, q, limit) };
    },

    listDirectory: createDirectoryBrowser((id) => ({ workspaces: fileRoots(id) })),

    listFileTree: async (
      projectId: ProjectId,
      query: ProjectFileTreeQuery,
    ): Promise<ProjectFileTreeResponse> =>
      deps.workspaceIndex.listTree(projectId, fileRoots(projectId), query),

    resolveFile: async (
      projectId: ProjectId,
      { origin, ...source }: ResolveProjectFileQuery,
    ): Promise<ResolveProjectFileResponse> => {
      const deleted = source.diff ? isDeletedWorkspaceFile : undefined;
      if (source.workspace !== undefined || origin === undefined)
        return resolveWorkspaceRef(fileRoots(projectId), source, deleted);
      const match = await pool.withProject(projectId, (project) =>
        project.fileTarget(origin, source),
      );
      if (!match)
        throw new EngineError("file_not_found", `Workspace file not found: ${source.path}`, {
          params: { path: source.path },
        });
      const workspaces = fileRoots(projectId);
      const { target, location } = match;
      if (location && workspaceRoot(workspaces, target.workspace)?.binding === location.binding)
        return workspaceFileResponse(workspaces, location);
      return resolveWorkspaceRef(workspaces, target, deleted);
    },

    listPromptTemplates: async (projectId: ProjectId): Promise<ListPromptTemplatesResponse> => {
      const { workspaces } = deps.requireProject(projectId);
      const templates = await discoverPromptTemplates(
        deps.layout.root,
        workspaces.map((root) => root.path),
      );
      return {
        templates: templates.map(({ name, description, argumentHint }) => ({
          name,
          description,
          ...(argumentHint === undefined ? {} : { argumentHint }),
        })),
      };
    },

    assets,

    sendRouterMessage: (projectId: ProjectId, input: SendMessageRequest) =>
      inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) => {
          const options = routerSendOptions(input);
          return router.send(
            () => prepareMessageContent(deps, assets, projectId, options),
            options,
          );
        }),
      ),

    restoreRouterInputs: (projectId: ProjectId, id?: number) =>
      inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) => router.restoreInputs(id)),
      ),

    listRouterReturns: (projectId: ProjectId) =>
      inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) => router.listReturns()),
      ),

    dismissRouterReturn: (projectId: ProjectId, id: number) =>
      inputQueue.enqueue(projectId, () =>
        pool.withProject(projectId, ({ router }) => router.dismissReturn(id)),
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
      ref: AgentRef,
      params: EntriesQuery,
    ): Promise<ListEntriesResponse> => {
      const scope = JSON.stringify([projectId, ref.kind === "router" ? ref.kind : ref.workerId]);
      const { query, limit, cursor } = prepareEntriesQuery(params, scope);
      return pool.withProject(projectId, async ({ agents }) => {
        const page = await agents.entries(ref, query, limit, cursor);
        return conversationBlobs(projectId).project(toEntriesPage(page, scope));
      });
    },
  };
}
