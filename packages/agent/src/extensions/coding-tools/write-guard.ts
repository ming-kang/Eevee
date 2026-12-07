import type { Context } from "@earendil-works/chord/context";
import { type ConversationId, type EntryId, hook, ToolTask } from "@earendil-works/pi-durable";
import { type ExecutionEnv, getOrThrow } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import type { createReadTool, createWriteTool } from "@earendil-works/pi-durable/tools";

type ReadState = {
  checked: EntryId | undefined;
  paths: Set<string>;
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
        state = { checked: undefined, paths: new Set() };
        reads.set(api.conversationId, state);
      }
      const { checked } = state;
      const query = checked === undefined ? {} : { minEntryId: checked };
      let page = await api.entries(query, 64, undefined, context);
      const newest = page.items[0]?.id;
      if (state.paths.size > 0 && checked !== undefined) {
        while (true) {
          if (
            page.items.some(
              (entry) =>
                entry.id !== checked &&
                (entry.kind === "pi.compaction" || entry.kind === "pi.reset"),
            )
          ) {
            state.paths = new Set();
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
      const paths = state.paths;
      let key: string | undefined;
      const observed = overrideEnv(env, "openBinaryReader", async (path, options, ctx) => {
        key = await canonicalKey(env, path, ctx);
        return env.openBinaryReader(path, options, ctx);
      });
      const result = await tool.execute(args, { ...api, env: observed }, context);
      if (!result.isError && key !== undefined) paths.add(key);
      return result;
    },
  });

  const write = (tool: ReturnType<typeof createWriteTool>): ReturnType<typeof createWriteTool> => ({
    ...tool,
    async execute(args, api, context) {
      const env = api.env;
      if (env === undefined) return tool.execute(args, api, context);
      const guarded = overrideEnv(env, "writeFile", async (path, content, ctx) => {
        if (getOrThrow(await env.exists(path, ctx))) {
          const key = await canonicalKey(env, path, ctx);
          if (!reads.get(api.conversationId)?.paths.has(key)) {
            throw new Error(
              `Cannot overwrite "${args.path}": read the file first in the current context, then retry write.`,
            );
          }
        }
        return env.writeFile(path, content, ctx);
      });
      return tool.execute(args, { ...api, env: guarded }, context);
    },
  });

  return { hook: syncContext, read, write };
}
