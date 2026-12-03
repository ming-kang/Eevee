import { type McpAuthProviderSource, McpServerConnection } from "./connection.ts";
import { McpServerLog } from "./log.ts";
import type { McpOAuthCredentialStore, OAuthChallenge } from "./oauth.ts";
import {
  DEFAULT_CLIENT_INFO,
  DEFAULT_READY_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_TRANSIENT_RETRY_DELAY_MS,
  type McpTransportFactory,
} from "./transport.ts";
import type { ConnectionKey, TransportSpec } from "./transport-spec.ts";

export type McpConnectionPoolOptions = {
  readonly clientInfo?: { readonly name: string; readonly version: string };
  readonly defaultTimeoutMs?: number;
  readonly readyTimeoutMs?: number;
  readonly transientRetryDelayMs?: number;
  readonly sharedLogPath?: string;
  readonly oauthStore?: McpOAuthCredentialStore;
  readonly onAuthChallenge?: (serverName: string, challenge: OAuthChallenge) => void;
  readonly authProvider?: McpAuthProviderSource;
  readonly createTransport?: McpTransportFactory;
};

export type McpLease = {
  readonly key: ConnectionKey;
  readonly connection: McpServerConnection;
  release(): void;
};

type PoolEntry = {
  readonly connection: McpServerConnection;
  readonly holders: Set<() => void>;
};

export class McpConnectionPool {
  readonly defaultTimeoutMs: number;
  readonly readyTimeoutMs: number;
  readonly #sharedLogPath: string | undefined;
  readonly #options: McpConnectionPoolOptions;
  readonly #entries = new Map<ConnectionKey, PoolEntry>();
  readonly #logs = new Map<string, McpServerLog>();
  readonly #closing = new Set<Promise<void>>();
  #closePromise: Promise<void> | undefined;

  constructor(options: McpConnectionPoolOptions = {}) {
    this.#options = options;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.#sharedLogPath = options.sharedLogPath;
  }

  get size(): number {
    return this.#entries.size;
  }

  acquire(spec: TransportSpec, onChange: () => void): McpLease {
    if (this.#closePromise !== undefined) throw new Error("MCP connection pool is closed");
    let entry = this.#entries.get(spec.key);
    if (entry === undefined) {
      const holders = new Set<() => void>();
      const connection = new McpServerConnection({
        spec,
        clientInfo: this.#options.clientInfo ?? DEFAULT_CLIENT_INFO,
        defaultTimeoutMs: this.defaultTimeoutMs,
        readyTimeoutMs: this.readyTimeoutMs,
        transientRetryDelayMs:
          this.#options.transientRetryDelayMs ?? DEFAULT_TRANSIENT_RETRY_DELAY_MS,
        log: this.log(spec.transport === "stdio" ? spec.logPath : undefined),
        ...(this.#options.oauthStore === undefined ? {} : { oauthStore: this.#options.oauthStore }),
        ...(this.#options.onAuthChallenge === undefined
          ? {}
          : { onAuthChallenge: this.#options.onAuthChallenge }),
        ...(this.#options.authProvider === undefined
          ? {}
          : { authProvider: this.#options.authProvider }),
        ...(this.#options.createTransport === undefined
          ? {}
          : { createTransport: this.#options.createTransport }),
        onStateChange: () => {
          for (const holder of [...holders]) holder();
        },
      });
      entry = { connection, holders };
      this.#entries.set(spec.key, entry);
      void connection.connect(true).catch(() => undefined);
    } else {
      if (spec.transport === "stdio") {
        void entry.connection.updateRoots(spec.roots).catch(() => undefined);
      }
    }
    const owned = entry;
    const holder = () => {
      try {
        onChange();
      } catch {}
    };
    owned.holders.add(holder);
    let released = false;
    return {
      key: spec.key,
      connection: owned.connection,
      release: () => {
        if (released) return;
        released = true;
        owned.holders.delete(holder);
        if (owned.holders.size === 0) this.#closeUnheld(spec.key, owned);
      },
    };
  }

  log(logPath: string | undefined): McpServerLog {
    const path = logPath ?? this.#sharedLogPath;
    const key = path ?? "";
    let log = this.#logs.get(key);
    if (log === undefined) {
      log = new McpServerLog(path === undefined ? {} : { logPath: path });
      this.#logs.set(key, log);
    }
    return log;
  }

  async reconnectWhere(match: (spec: TransportSpec) => boolean): Promise<void> {
    const targets = [...this.#entries.values()].filter(
      (entry) => entry.holders.size > 0 && match(entry.connection.spec),
    );
    await Promise.allSettled(targets.map((entry) => entry.connection.reconnect()));
  }

  close(): Promise<void> {
    this.#closePromise ??= (async () => {
      const entries = [...this.#entries.values()];
      this.#entries.clear();
      await Promise.all([
        ...entries.map((entry) => entry.connection.close()),
        ...[...this.#closing],
      ]);
      await Promise.all([...this.#logs.values()].map((log) => log.close()));
    })();
    return this.#closePromise;
  }

  #closeUnheld(key: ConnectionKey, entry: PoolEntry): void {
    if (this.#entries.get(key) !== entry) return;
    this.#entries.delete(key);
    const closing = entry.connection.close().finally(() => {
      this.#closing.delete(closing);
    });
    this.#closing.add(closing);
  }
}
