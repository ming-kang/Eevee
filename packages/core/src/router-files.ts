import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { defineDocFamily, type EntryRecord, type Harness } from "@earendil-works/pi-durable";
import { extractContentText, resolveWorkspaceIndex } from "@eevee/protocol";
import { extractMarkdownRefs } from "./markdown-refs.ts";
import { SerialPass } from "./serial-pass.ts";
import { pinWorkspaceFile, type WorkspaceFileRef, type WorkspacePath } from "./workspace-paths.ts";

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

function fileTexts(entry: EntryRecord): string[] {
  const texts: string[] = [];
  for (const message of entry.model ?? []) {
    if (
      message.role !== "assistant" ||
      message.stopReason === "error" ||
      message.stopReason === "aborted"
    )
      continue;
    const text = extractContentText(message.content);
    if (text.includes("eevee:file/")) texts.push(text);
  }
  return texts;
}

function fileRefs(texts: string[]): Map<string, WorkspaceFileRef> {
  const refs = new Map<string, WorkspaceFileRef>();
  for (const text of texts) {
    for (const ref of extractMarkdownRefs(text)) {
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
  return pinWorkspaceFile(workspaces, ref.path).catch(() => undefined);
}

type Pending = { id: number; texts: string[]; workspaces: readonly string[] };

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
    const texts = fileTexts(entry);
    if (!texts.length) return;
    this.#pending.push({ id: entry.id, texts, workspaces: [...this.#workspaces()] });
    this.#pass.request();
  }

  get active(): boolean {
    return this.#pass.active || this.#pending.length > 0;
  }

  idle(): Promise<void> {
    return this.#pass.idle();
  }

  async #persist({ id, texts, workspaces }: Pending): Promise<void> {
    const refs = fileRefs(texts);
    if (!refs.size) return;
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
    return pinWorkspaceFile([target.workspace], target.path).catch(() => undefined);
  }
}
