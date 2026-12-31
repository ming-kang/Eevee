import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import {
  type ConversationId,
  defineDoc,
  type EntryId,
  type EntryQuery,
  ResetEntry,
  type ToolExecutionApi,
  type ToolRegistration,
  type Tx,
  type Wrap,
  wrapTool,
} from "@earendil-works/pi-durable";
import { type BinaryReader, type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type {
  createEditTool,
  createReadTool,
  createWriteTool,
} from "@earendil-works/pi-durable/tools";
import { isCompactionEntry, type Workspace } from "@eevee/protocol";

type GuardDoc = {
  versions: Record<string, string>;
  since?: EntryId;
};

const WriteGuardDoc = defineDoc<GuardDoc>({
  kind: "eevee.write-guard",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ versions: {} }),
  checkpointWhen: () => true,
});

const MAX_TRACKED_PATHS = 512;

function workspaceGeneration(workspaces?: () => readonly Workspace[]) {
  let previous: readonly Workspace[] | undefined;
  let generation = "";
  return () => {
    const roots = workspaces?.();
    if (roots && roots !== previous) {
      const bindings = roots.map(({ key, binding }) => `${key}:${binding}`).sort();
      generation = createHash("sha256").update(JSON.stringify(bindings)).digest("base64url");
      previous = roots;
    }
    return generation;
  };
}

async function canonicalFile(
  env: ExecutionEnv,
  path: string,
  context: Context,
  generation: string,
) {
  const resolved = await env.canonicalPath(path, context);
  const canonical = resolved.ok ? resolved.value : path;
  const key = JSON.stringify([
    env.id,
    generation,
    env instanceof NodeExecutionEnv && process.platform === "win32"
      ? canonical.toLowerCase()
      : canonical,
  ]);
  return { key, path: canonical };
}

async function revision(reader: BinaryReader, context: Context): Promise<string> {
  const { size } = getOrThrow(await reader.info(context));
  const hash = createHash("sha256");
  for (let offset = 0; offset < size; ) {
    const chunk = getOrThrow(
      await reader.read(offset, Math.min(256 * 1024, size - offset), context),
    );
    if (!chunk.length) throw new Error("The file changed while its version was being verified.");
    hash.update(chunk);
    offset += chunk.length;
  }
  return hash.digest("hex");
}

function overrideEnv<K extends keyof ExecutionEnv>(
  env: ExecutionEnv,
  key: K,
  replacement: ExecutionEnv[K],
): ExecutionEnv {
  return new Proxy(env, {
    get(target, property) {
      if (property === key) return replacement;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export function exactFileEnv(env: ExecutionEnv, path: string) {
  return overrideEnv(env, "absolutePath", async (candidate) => {
    if (candidate !== path) throw new Error(`Workspace path is no longer available: ${path}`);
    return { ok: true, value: path };
  });
}

const preview = Symbol("preview");
type ReadTool = ReturnType<typeof createReadTool>;

export async function readPreview(
  files: ReadTool,
  reader: BinaryReader,
  ...[args, api, context]: Parameters<ReadTool["execute"]>
) {
  let opened = false;
  try {
    if (!api.env) throw new Error("No execution environment available.");
    const env = overrideEnv(exactFileEnv(api.env, args.path), "openBinaryReader", async () => {
      opened = true;
      return { ok: true, value: reader };
    });
    const input = { ...args, [preview]: true };
    return await files.execute(input, { ...api, env }, context);
  } finally {
    if (!opened) await reader.close(context);
  }
}

function usesSessionDoc(api: ToolExecutionApi): boolean {
  return (
    api.conversationId !== undefined &&
    typeof api.commit === "function" &&
    typeof api.snapshot === "function"
  );
}

async function syncDocVersions(
  tx: Tx,
  conversationId: ConversationId,
  doc: { versions: Record<string, string>; since?: EntryId },
): Promise<void> {
  const since = doc.since;
  let invalidated = false;
  if (since !== undefined && Object.keys(doc.versions).length > 0) {
    const query: EntryQuery = { conversationId, minEntryId: since };
    let page = await tx.scanEntries(query, 64, undefined);
    for (;;) {
      if (
        page.items.some(
          (entry) => entry.id !== since && (isCompactionEntry(entry) || ResetEntry.is(entry)),
        )
      ) {
        invalidated = true;
        break;
      }
      if (page.next === undefined) break;
      page = await tx.scanEntries(query, 64, page.next);
    }
  }
  const next = invalidated ? {} : { ...doc.versions };
  const latest = await tx.latestEntryId(conversationId);
  if (invalidated || latest !== doc.since) {
    doc.versions = next;
    doc.since = latest;
  }
}

function trimVersions(versions: Record<string, string>): Record<string, string> {
  const keys = Object.keys(versions);
  for (const key of keys.slice(0, Math.max(0, keys.length - MAX_TRACKED_PATHS))) {
    delete versions[key];
  }
  return versions;
}

export function createWriteGuard(
  workspaces?: () => readonly Workspace[],
  onFileWritten?: (path: string) => void,
) {
  const generation = workspaceGeneration(workspaces);
  const assertCurrent = (binding: string) => {
    if (binding !== generation())
      throw new Error("Workspace bindings changed. Earlier file versions are no longer valid.");
  };
  const localReads = new Map<ConversationId, Map<string, string>>();

  const localState = (api: ToolExecutionApi): Map<string, string> => {
    const id = api.conversationId;
    let state = localReads.get(id);
    if (state === undefined) {
      if (localReads.size >= 64) {
        const oldest = localReads.keys().next().value;
        if (oldest !== undefined) localReads.delete(oldest);
      }
      state = new Map();
      localReads.set(id, state);
    }
    return state;
  };

  const loadVersions = async (
    api: ToolExecutionApi,
    context: Context,
  ): Promise<Map<string, string>> => {
    if (!usesSessionDoc(api)) return new Map(localState(api));
    const conversationId = api.conversationId as ConversationId;
    const versions = await api.commit(async (tx) => {
      const doc = await tx.doc(WriteGuardDoc, conversationId);
      await syncDocVersions(tx, conversationId, doc);
      return { ...doc.versions };
    }, context);
    return new Map(Object.entries(versions));
  };

  const recordVersions = async (
    api: ToolExecutionApi,
    entries: readonly (readonly [string, string])[],
    context: Context,
  ): Promise<void> => {
    if (entries.length === 0) return;
    if (!usesSessionDoc(api)) {
      const state = localState(api);
      for (const [key, value] of entries) {
        state.delete(key);
        state.set(key, value);
      }
      const all = Array.from(state.entries()).slice(-MAX_TRACKED_PATHS);
      state.clear();
      for (const [key, value] of all) state.set(key, value);
      return;
    }
    const conversationId = api.conversationId as ConversationId;
    await api.commit(async (tx) => {
      const doc = await tx.doc(WriteGuardDoc, conversationId);
      await syncDocVersions(tx, conversationId, doc);
      const next = { ...doc.versions };
      for (const [key, value] of entries) {
        delete next[key];
        next[key] = value;
      }
      doc.versions = trimVersions(next);
    }, context);
  };

  const applyWrap = <T extends ToolRegistration>(tool: T, wrap: Wrap<T>): T =>
    wrap.kind === "tool" ? wrap.wrap(tool) : tool;

  const read = (tool: ReturnType<typeof createReadTool>): ReturnType<typeof createReadTool> =>
    applyWrap(
      tool,
      wrapTool(tool, (base) => ({
        ...base,
        async execute(args, api, context) {
          const env = api.env;
          if (env === undefined || preview in args) return base.execute(args, api, context);
          const binding = generation();
          let snapshot: [string, string] | undefined;
          const observed = overrideEnv(env, "openBinaryReader", async (path, options, ctx) => {
            const opened = await env.openBinaryReader(path, options, ctx);
            if (opened.ok) {
              try {
                snapshot = await Promise.all([
                  canonicalFile(env, path, ctx, binding).then((file) => file.key),
                  revision(opened.value, ctx),
                ]);
              } catch (error) {
                await opened.value.close(ctx);
                throw error;
              }
            }
            return opened;
          });
          const result = await base.execute(args, { ...api, env: observed }, context);
          if (result.kind === undefined && !result.isError && snapshot !== undefined) {
            await recordVersions(api, [snapshot], context);
          }
          return result;
        },
      })),
    );

  const write = (tool: ReturnType<typeof createWriteTool>): ReturnType<typeof createWriteTool> =>
    applyWrap(
      tool,
      wrapTool(tool, (base) => ({
        ...base,
        description:
          "Create a file and its parent directories, or overwrite a file if its version still matches a read, edit or write in this context. Previews and shell output do not record versions.",
        async execute(args, api, context) {
          const env = api.env;
          if (env === undefined) return base.execute(args, api, context);
          const binding = generation();
          const versions = await loadVersions(api, context);
          const written: [string, string][] = [];
          const guarded = overrideEnv(env, "writeFile", async (path, content, ctx) => {
            const file = await canonicalFile(env, path, ctx, binding);
            const expected = versions.get(file.key);
            const writeAndTrack = async () => {
              assertCurrent(binding);
              const result = await env.writeFile(path, content, ctx);
              if (result.ok) {
                const hash = createHash("sha256").update(content).digest("hex");
                const saved =
                  expected === undefined ? await canonicalFile(env, path, ctx, binding) : file;
                onFileWritten?.(saved.path);
                versions.set(saved.key, hash);
                written.push([saved.key, hash]);
              }
              return result;
            };
            if (expected === undefined) {
              if (getOrThrow(await env.exists(path, ctx))) {
                const canRead = (await api.agent(context)).tools.some(
                  (tool) => tool.name === "read",
                );
                throw new Error(
                  canRead
                    ? `Cannot overwrite "${args.path}": read the file first in the current context, then retry write.`
                    : `Cannot overwrite "${args.path}": no verified version in this context. The read tool is disabled.`,
                );
              }
              return writeAndTrack();
            }
            const current = await env.openBinaryReader(path, undefined, ctx);
            if (!current.ok) {
              if (current.error.code !== "not_found") throw current.error;
              versions.delete(file.key);
              throw new Error(
                `Cannot overwrite "${args.path}": it was removed after its version was recorded. Check whether to recreate it before retrying.`,
              );
            }
            try {
              if ((await revision(current.value, ctx)) !== expected) {
                throw new Error(
                  `Cannot overwrite "${args.path}": the file changed since your read or last change. Merge with the current contents before replacing it.`,
                );
              }
            } finally {
              await current.value.close(ctx);
            }
            return writeAndTrack();
          });
          const result = await base.execute(args, { ...api, env: guarded }, context);
          if (result.kind === undefined && !result.isError) {
            await recordVersions(api, written, context);
          }
          return result;
        },
      })),
    );

  const edit = (tool: ReturnType<typeof createEditTool>): ReturnType<typeof createEditTool> =>
    applyWrap(
      tool,
      wrapTool(tool, (base) => ({
        ...base,
        async execute(args, api, context) {
          const env = api.env;
          if (env === undefined) return base.execute(args, api, context);
          const written: [string, string][] = [];
          const binding = generation();
          const tracked = overrideEnv(env, "writeFile", async (path, content, ctx) => {
            assertCurrent(binding);
            const result = await env.writeFile(path, content, ctx);
            if (result.ok) {
              const file = await canonicalFile(env, path, ctx, binding);
              onFileWritten?.(file.path);
              written.push([file.key, createHash("sha256").update(content).digest("hex")]);
            }
            return result;
          });
          const result = await base.execute(args, { ...api, env: tracked }, context);
          if (result.kind === undefined && !result.isError) {
            await recordVersions(api, written, context);
          }
          return result;
        },
      })),
    );

  return { read, write, edit };
}
