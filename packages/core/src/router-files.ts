import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDocFamily, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import { extractContentText, resolveWorkspaceIndex } from "@eevee/protocol";
import {
  extractBlockFileRefs,
  extractBlockImageRefs,
  extractMarkdownRefs,
} from "./markdown-refs.ts";
import { SerialPass } from "./serial-pass.ts";
import { pinWorkspacePath, type WorkspaceFileRef, type WorkspacePath } from "./workspace-paths.ts";

const RouterFilesDoc = defineDocFamily<{ targets: Record<string, WorkspacePath | null> }, null>({
  kind: "eevee.router-files",
  version: 1,
  scope: "session",
  family: true,
  initial: () => ({ targets: {} }),
  checkpointWhen: () => true,
});

function keyOf(ref: WorkspaceFileRef): string {
  return JSON.stringify([ref.path, ref.workspace]);
}

function fileRefs(entry: EntryRecord): Map<string, WorkspaceFileRef> {
  const refs = new Map<string, WorkspaceFileRef>();
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant" || message.stopReason === "error") continue;
    const text = extractContentText(message.content);
    const found =
      message.stopReason === "aborted"
        ? extractBlockImageRefs(text)
        : [...extractMarkdownRefs(text), ...extractBlockFileRefs(text)];
    for (const ref of found) {
      if (ref.kind === "file") refs.set(keyOf(ref), ref);
    }
  }
  return refs;
}

async function resolveRef(
  workspaces: readonly string[],
  ref: WorkspaceFileRef,
): Promise<WorkspacePath | undefined> {
  if (ref.workspace !== undefined) {
    const index = resolveWorkspaceIndex(workspaces, ref.workspace);
    const root = index === undefined ? undefined : workspaces[index];
    if (root === undefined) return undefined;
    workspaces = [root];
  }
  return pinWorkspacePath(workspaces, ref.path);
}

type Pending = {
  id: number;
  refs: ReadonlyMap<string, WorkspaceFileRef>;
  workspaces: readonly string[];
};

export class RouterFiles {
  readonly #harness: Harness;
  readonly #workspaces: () => readonly string[];
  readonly #pending: Pending[] = [];
  readonly #pass: SerialPass;

  constructor(
    harness: Harness,
    workspaces: () => readonly string[],
    onError?: (error: unknown) => void,
  ) {
    this.#harness = harness;
    this.#workspaces = workspaces;
    this.#pass = new SerialPass(async () => {
      for (const item of this.#pending.splice(0)) {
        try {
          await this.#persist(item);
        } catch (error) {
          onError?.(error);
        }
      }
    });
  }

  capture(entry: EntryRecord): void {
    const refs = fileRefs(entry);
    if (!refs.size) return;
    this.#pending.push({ id: entry.id, refs, workspaces: [...this.#workspaces()] });
    this.#pass.request();
  }

  get active(): boolean {
    return this.#pass.active || this.#pending.length > 0;
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  async #persist({ id, refs, workspaces }: Pending): Promise<void> {
    const targets: Record<string, WorkspacePath | null> = {};
    for (const [key, ref] of refs) targets[key] = (await resolveRef(workspaces, ref)) ?? null;
    await this.#harness.commit(async (tx) => {
      const doc = await tx.doc(RouterFilesDoc, String(id), null);
      if (!Object.keys(doc.targets).length) doc.targets = targets;
    }, BACKGROUND_CONTEXT);
  }

  async target(
    entryId: number,
    ref: WorkspaceFileRef,
    context: Context,
  ): Promise<WorkspacePath | undefined> {
    if (!Number.isSafeInteger(entryId) || entryId < 1) return undefined;
    await this.idle();
    const doc = await this.#harness.snapshot(RouterFilesDoc, String(entryId), context);
    const target = doc?.targets[keyOf(ref)];
    if (!target || !this.#workspaces().includes(target.workspace)) return undefined;
    return pinWorkspacePath([target.workspace], target.path);
  }
}
