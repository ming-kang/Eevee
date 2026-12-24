import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type EntryId, hook, ToolTask } from "@earendil-works/pi-durable";
import { type BinaryReader, type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";
import { ROUTER_RETRY_ENTRY_KIND } from "@eevee/protocol";

type ReadState = {
  checked: EntryId | undefined;
  versions: Map<string, string>;
};

async function canonicalKey(env: ExecutionEnv, path: string, context: Context): Promise<string> {
  const resolved = await env.canonicalPath(path, context);
  const canonical = resolved.ok ? resolved.value : path;
  return JSON.stringify([
    env.id,
    env instanceof NodeExecutionEnv && process.platform === "win32"
      ? canonical.toLowerCase()
      : canonical,
  ]);
}

async function revision(reader: BinaryReader, context: Context): Promise<string> {
  const { size } = getOrThrow(await reader.info(context));
  const hash = createHash("sha256");
  for (let offset = 0; offset < size; ) {
    const chunk = getOrThrow(
      await reader.read(offset, Math.min(256 * 1024, size - offset), context),
    );
    if (!chunk.length) throw new Error("The file changed during the read. Read it again.");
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

export function createWriteGuard() {
  const reads = new Map<ConversationId, ReadState>();
  const syncContext = hook(ToolTask, {
    async beforeTool(call, api, context) {
      if (call.name !== "read" && call.name !== "write") return;
      let state = reads.get(api.conversationId);
      if (state === undefined) {
        state = { checked: undefined, versions: new Map() };
        reads.set(api.conversationId, state);
      }
      const { checked } = state;
      const query = checked === undefined ? {} : { minEntryId: checked };
      let page = await api.entries(query, 64, undefined, context);
      const newest = page.items[0]?.id;
      if (state.versions.size > 0 && checked !== undefined) {
        while (true) {
          if (
            page.items.some(
              (entry) =>
                entry.id !== checked &&
                (entry.kind === "pi.compaction" ||
                  entry.kind === "pi.reset" ||
                  entry.kind === ROUTER_RETRY_ENTRY_KIND),
            )
          ) {
            state.versions = new Map();
            break;
          }
          if (page.next === undefined) break;
          page = await api.entries(query, 64, page.next, context);
        }
      }
      state.checked = newest ?? checked;
    },
  });

  const read = (tool: ReturnType<typeof createReadTool>): ReturnType<typeof createReadTool> => ({
    ...tool,
    async execute(args, api, context) {
      const env = api.env;
      const state = reads.get(api.conversationId);
      if (env === undefined || state === undefined) return tool.execute(args, api, context);
      const versions = state.versions;
      let snapshot: readonly [string, string] | undefined;
      const observed = overrideEnv(env, "openBinaryReader", async (path, options, ctx) => {
        const opened = await env.openBinaryReader(path, options, ctx);
        if (opened.ok) {
          try {
            snapshot = await Promise.all([
              canonicalKey(env, path, ctx),
              revision(opened.value, ctx),
            ]);
          } catch (error) {
            await opened.value.close(ctx);
            throw error;
          }
        }
        return opened;
      });
      const result = await tool.execute(args, { ...api, env: observed }, context);
      if (!result.isError && snapshot !== undefined) versions.set(...snapshot);
      return result;
    },
  });

  const write = (tool: ReturnType<typeof createWriteTool>): ReturnType<typeof createWriteTool> => ({
    ...tool,
    description:
      "Create a file or rewrite one you have opened with read in this context; cat output does not count. If it changed, reread and merge first. Parent directories are created automatically.",
    async execute(args, api, context) {
      const env = api.env;
      if (env === undefined) return tool.execute(args, api, context);
      // Pi calls writeFile inside its per-file mutation queue, so no edit lands between check and write.
      const guarded = overrideEnv(env, "writeFile", async (path, content, ctx) => {
        const versions = reads.get(api.conversationId)?.versions;
        const key = await canonicalKey(env, path, ctx);
        const expected = versions?.get(key);
        const writeAndTrack = async () => {
          const result = await env.writeFile(path, content, ctx);
          if (result.ok) versions?.set(key, createHash("sha256").update(content).digest("hex"));
          return result;
        };
        if (expected === undefined) {
          if (getOrThrow(await env.exists(path, ctx))) {
            throw new Error(
              `Cannot overwrite "${args.path}": read the file first in the current context, then retry write.`,
            );
          }
          return writeAndTrack();
        }
        const current = await env.openBinaryReader(path, undefined, ctx);
        if (!current.ok) {
          if (current.error.code !== "not_found") throw current.error;
          versions?.delete(key);
          throw new Error(
            `Cannot overwrite "${args.path}": it was removed since your read. Check whether to recreate it before retrying.`,
          );
        }
        try {
          if ((await revision(current.value, ctx)) !== expected) {
            throw new Error(
              `Cannot overwrite "${args.path}": the file changed since your read. Read it again and merge your changes before retrying.`,
            );
          }
        } finally {
          await current.value.close(ctx);
        }
        return writeAndTrack();
      });
      return tool.execute(args, { ...api, env: guarded }, context);
    },
  });

  return { hook: syncContext, read, write };
}
