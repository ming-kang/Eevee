import type { McpOutputSaver } from "@earendil-works/pi-mcp";
import {
  McpConnectionPool,
  type McpConnectionPoolOptions,
  type McpEnv,
  type McpServerEntry,
  McpView,
} from "../src/index.ts";
import { TEST_CLIENT_INFO } from "./fake-server.ts";

export type CreateMcpViewOptions = Omit<McpConnectionPoolOptions, "clientInfo"> & {
  readonly servers?: readonly McpServerEntry[];
  readonly scope?: string;
  readonly cwd?: string;
  readonly env?: McpEnv;
  readonly roots?: readonly string[];
  readonly logPath?: string;
  readonly saveOutput?: McpOutputSaver;
};

class TestMcpView extends McpView {
  readonly #pool: McpConnectionPool;

  constructor(pool: McpConnectionPool, saveOutput: McpOutputSaver | undefined) {
    super({ pool, ...(saveOutput === undefined ? {} : { saveOutput }) });
    this.#pool = pool;
  }

  override async close(): Promise<void> {
    await super.close();
    await this.#pool.close();
  }
}

export function createMcpView(options: CreateMcpViewOptions = {}): McpView {
  const pool = new McpConnectionPool({
    ...options,
    clientInfo: TEST_CLIENT_INFO,
    ...(options.logPath === undefined ? {} : { sharedLogPath: options.logPath }),
  });
  const view = new TestMcpView(pool, options.saveOutput);
  void view.apply(options.servers ?? [], {
    scope: options.scope ?? "local",
    cwd: options.cwd ?? process.cwd(),
    env: options.env ?? process.env,
    ...(options.roots === undefined ? {} : { roots: options.roots }),
    ...(options.logPath === undefined ? {} : { logPath: options.logPath }),
  });
  return view;
}
