import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineDocFamily,
  type EntryRecord,
  type Harness,
  LiveDoc,
  ROOT_CONVERSATION_ID,
} from "@earendil-works/pi-durable";
import {
  extractContentText,
  publicWorkspaceHint,
  type RouterFileSource,
  resolveWorkspaceIndex,
  routerGeneration,
  type Workspace,
  workspaceBaseName,
  workspaceRoot,
} from "@eevee/protocol";
import { extractBlockFileRefs, extractImageRefs, extractMarkdownRefs } from "./markdown-refs.ts";
import type { OpenProjectDeps } from "./project.ts";
import { SerialPass } from "./serial-pass.ts";
import {
  resolveUniqueWorkspacePath,
  type WorkspaceFileRef,
  type WorkspacePath,
} from "./workspace-paths.ts";

export type RouterFileRef = WorkspaceFileRef & { readonly diff?: boolean };
type FileOptions = Pick<OpenProjectDeps, "onError" | "isDeletedWorkspaceFile">;

type RouterRequest = {
  generation: string;
  workspaces: Workspace[];
  shown: Record<string, WorkspacePath>;
};

const RouterRequestDoc = defineDoc<RouterRequest>({
  kind: "eevee.router-request",
  version: 1,
  scope: "session",
  initial: () => ({ generation: "", workspaces: [], shown: {} }),
  checkpointWhen: () => true,
});

type RouterFilesState = { targets?: Record<string, WorkspacePath | null>; entryId?: number };

const RouterFilesDoc = defineDocFamily<RouterFilesState, null>({
  kind: "eevee.router-files",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({}),
  checkpointWhen: () => true,
});

function keyOf(ref: WorkspaceFileRef): string {
  return JSON.stringify([ref.path, publicWorkspaceHint(ref.workspace)]);
}

function fileRefs(entry: EntryRecord): Map<string, RouterFileRef> {
  const refs = new Map<string, RouterFileRef>();
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant" || message.stopReason === "error") continue;
    const text = extractContentText(message.content);
    const found = extractImageRefs(text);
    if (message.stopReason !== "aborted")
      found.push(...extractMarkdownRefs(text), ...extractBlockFileRefs(text));
    for (const ref of found) {
      if (ref.kind !== "file") continue;
      const key = keyOf(ref);
      if (!refs.has(key) || ref.diff) refs.set(key, ref);
    }
  }
  return refs;
}

type Pending = {
  id: number;
  refs: ReadonlyMap<string, RouterFileRef>;
  workspaces: readonly Workspace[];
  generation?: string;
  shown?: RouterRequest["shown"];
};

export class RouterFiles {
  readonly #harness: Harness;
  readonly #workspaces: () => readonly Workspace[];
  readonly #isDeleted: FileOptions["isDeletedWorkspaceFile"];
  readonly #pending: Pending[] = [];
  readonly #pass: SerialPass;

  #request?: RouterRequest;

  static async open(
    harness: Harness,
    workspaces: () => readonly Workspace[],
    options: FileOptions,
  ) {
    const files = new RouterFiles(harness, workspaces, options);
    const live = await harness.snapshot(LiveDoc, ROOT_CONVERSATION_ID, BACKGROUND_CONTEXT);
    if (live?.run && live.generation) {
      const saved = await harness.snapshot(RouterRequestDoc, BACKGROUND_CONTEXT);
      if (saved?.generation === routerGeneration(live.run.taskId, live.generation.attempt))
        files.#request = { ...saved, shown: { ...saved.shown } };
    }
    return files;
  }

  private constructor(
    harness: Harness,
    workspaces: () => readonly Workspace[],
    options: FileOptions,
  ) {
    this.#harness = harness;
    this.#workspaces = workspaces;
    this.#isDeleted = options.isDeletedWorkspaceFile;
    this.#pass = new SerialPass(async () => {
      for (const item of this.#pending.splice(0)) {
        try {
          await this.#persist(item);
        } catch (error) {
          options.onError?.(error);
        }
      }
    });
  }

  async begin(workspaces: readonly Workspace[], context: Context) {
    this.#request = undefined;
    this.#request = await this.#harness.commit(async (tx) => {
      const live = await tx.doc(LiveDoc, ROOT_CONVERSATION_ID);
      if (!live.run || !live.generation) return;
      const request = {
        generation: routerGeneration(live.run.taskId, live.generation.attempt),
        workspaces: [...workspaces],
      };
      Object.assign(await tx.doc(RouterRequestDoc), request, { shown: {} });
      return { ...request, shown: {} };
    }, context);
  }

  capture(entry: EntryRecord): void {
    const request = this.#request;
    this.#request = undefined;
    const refs = fileRefs(entry);
    if (!refs.size) return;
    this.#pending.push({
      id: entry.id,
      refs,
      ...(request ?? { workspaces: [...this.#workspaces()] }),
    });
    this.#pass.request();
  }

  get active(): boolean {
    return this.#pass.active || this.#pending.length > 0;
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  async #resolve(
    workspaces: readonly Workspace[],
    ref: RouterFileRef,
  ): Promise<WorkspacePath | undefined> {
    let source: WorkspaceFileRef = ref;
    if (ref.workspace !== undefined) {
      const index = resolveWorkspaceIndex(workspaces, ref.workspace);
      const workspace = index === undefined ? undefined : workspaces[index];
      if (workspace === undefined) return;
      source = { workspace: workspace.key, path: ref.path };
    }
    const match = await resolveUniqueWorkspacePath(
      this.#workspaces(),
      source,
      ref.diff ? this.#isDeleted : undefined,
      workspaces,
    ).catch(() => undefined);
    return match?.target;
  }

  async #persist({ id, refs, workspaces, generation, shown }: Pending): Promise<void> {
    const targets: Record<string, WorkspacePath | null> = {};
    for (const [key, ref] of refs)
      targets[key] = shown?.[key] ?? (await this.#resolve(workspaces, ref)) ?? null;
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(RouterFilesDoc, String(id), null);
      doc.targets ??= targets;
      if (generation) (await tx.doc(RouterFilesDoc, generation, null)).entryId = id;
    }, BACKGROUND_CONTEXT);
  }

  async #show(request: RouterRequest, key: string, ref: RouterFileRef, context: Context) {
    if (request.shown[key]) return;
    const hint = ref.workspace;
    if (hint && /^hint-[0-9a-z]+$/.test(hint)) {
      const matches = request.workspaces.filter(({ path }) => publicWorkspaceHint(path) === hint);
      const [root] = matches;
      if (!root || matches.length !== 1) return;
      if (request.workspaces.some(({ path }) => workspaceBaseName(path).toLowerCase() === hint))
        return;
      ref = { ...ref, workspace: root.key };
    }
    const found = await this.#resolve(request.workspaces, ref);
    if (!found || request !== this.#request || request.shown[key]) return;
    request.shown[key] = found;
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(RouterRequestDoc);
      if (doc.generation === request.generation) doc.shown[key] = found;
    }, context);
  }

  async target(
    source: RouterFileSource,
    ref: RouterFileRef,
    context: Context,
  ): Promise<WorkspacePath | undefined> {
    const request = this.#request;
    const key = keyOf(ref);
    if (request && request.generation === source) {
      await this.#show(request, key, ref, context);
      if (request === this.#request) {
        const target = request.shown[key];
        return target && workspaceRoot(this.#workspaces(), target.workspace) ? target : undefined;
      }
    }
    await this.idle();
    const entryId =
      typeof source === "number"
        ? source
        : (await this.#harness.snapshot(RouterFilesDoc, source, context))?.entryId;
    if (!entryId || !Number.isSafeInteger(entryId) || entryId < 1) return;
    const doc = await this.#harness.snapshot(RouterFilesDoc, String(entryId), context);
    const target = doc?.targets?.[key];
    if (!target || !workspaceRoot(this.#workspaces(), target.workspace)) return undefined;
    return ref.diff
      ? target
      : (await resolveUniqueWorkspacePath(this.#workspaces(), target))?.target;
  }
}
