import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { arr, map, obj, opt, type Schema, type Static, str } from "@earendil-works/pi-schema";
import {
  type CreateProjectRequest,
  isValidEnvVarName,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type ModelSlotsOverride,
  type ModelSlotsPatch,
  ProjectEnvSchema,
  type ProjectSummary,
  parseWithSchema,
  type SkillPolicyMap,
  SkillPolicyMapSchema,
  type ToolsSettings,
  ToolsSettingsSchema,
} from "@eevee/protocol";
import { StoreValidationError } from "./engine-error.ts";

export type UpdateProjectInput = {
  readonly title?: string;
  readonly workspaces?: readonly string[];
  readonly memory?: string | null;
  readonly tools?: ToolsSettings | null;
  readonly env?: Record<string, string> | null;
  readonly instructions?: string | null;
  readonly merge?: boolean;
};

const ProjectWorkspacesSchema = arr(str({ minLength: 1 }), { minItems: 1 });
const McpServersMapSchema = map(McpServerEntryInputSchema);

export const StoredProjectDocSchema = obj({
  title: str({ minLength: 1 }),
  workspaces: ProjectWorkspacesSchema,
  memory: opt(str()),
  tools: opt(ToolsSettingsSchema),
  env: opt(ProjectEnvSchema),
  instructions: opt(str()),
  skillsPolicy: opt(SkillPolicyMapSchema),
  mcpServers: opt(McpServersMapSchema),
});

export type StoredProjectDoc = Static<typeof StoredProjectDocSchema>;

type ProjectRow = {
  readonly id: string;
  readonly doc_json: string;
  readonly created_at: number;
  readonly updated_at: number;
};

type CachedProjectEntry = {
  readonly id: string;
  readonly doc: StoredProjectDoc;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const PROJECT_ROW_COLUMNS = "id, doc_json, created_at, updated_at";

type KvRow = {
  readonly value_json: string;
};

type KvCacheEntry =
  | { readonly present: false }
  | {
      readonly present: true;
      readonly raw: string;
      readonly parsed: WeakMap<Schema, unknown>;
    };

export type ProjectMcpEntry = {
  readonly id: string;
  readonly servers: Record<string, McpServerEntryInput> | undefined;
};

export type StoredWebSession = {
  readonly tokenHash: string;
  readonly expiresAt: number;
  readonly updatedAt: number;
};

type WebSessionRow = {
  readonly token_hash: string;
  readonly expires_at: number;
  readonly updated_at: number;
};

type Migration = (db: DatabaseSync) => void;

const MIGRATIONS: readonly Migration[] = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        doc_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS web_sessions (
        token_hash TEXT PRIMARY KEY,
        expires_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
];

export function mergeModelSlots(
  base: ModelSlotsOverride | undefined,
  patch: ModelSlotsPatch | ModelSlotsOverride | null | undefined,
): ModelSlotsOverride | undefined {
  if (patch === null) return undefined;
  if (patch === undefined) return base;
  const router = patch.router === null ? undefined : (patch.router ?? base?.router);
  const worker = patch.worker === null ? undefined : (patch.worker ?? base?.worker);
  const dreamer = patch.dreamer === null ? undefined : (patch.dreamer ?? base?.dreamer);
  if (router === undefined && worker === undefined && dreamer === undefined) {
    return undefined;
  }
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
    ...(dreamer === undefined ? {} : { dreamer }),
  };
}

function mergeBoolRecord(
  base: Readonly<Record<string, boolean>> | undefined,
  patch: Readonly<Record<string, boolean>> | undefined,
): Record<string, boolean> | undefined {
  if (base === undefined && patch === undefined) return undefined;
  const merged: Record<string, boolean> = { ...base };
  if (patch !== undefined) {
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  return merged;
}

export function mergeToolsSettings(
  base: ToolsSettings | undefined,
  patch: ToolsSettings | undefined,
): ToolsSettings | undefined {
  if (patch === undefined) return base;
  const router = mergeBoolRecord(base?.router, patch.router);
  const worker = mergeBoolRecord(base?.worker, patch.worker);
  const codemodeMode = patch.codemode?.mode ?? base?.codemode?.mode;
  const codemodeInlineBudget = patch.codemode?.inlineBudget ?? base?.codemode?.inlineBudget;
  const codemode =
    base?.codemode === undefined && patch.codemode === undefined
      ? undefined
      : {
          ...(codemodeMode === undefined ? {} : { mode: codemodeMode }),
          ...(codemodeInlineBudget === undefined ? {} : { inlineBudget: codemodeInlineBudget }),
        };
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
    ...(codemode === undefined ? {} : { codemode }),
  };
}

function cloneToolsSettings(tools: ToolsSettings): ToolsSettings {
  const router = tools.router === undefined ? undefined : { ...tools.router };
  const worker = tools.worker === undefined ? undefined : { ...tools.worker };
  const codemode =
    tools.codemode === undefined
      ? undefined
      : {
          ...(tools.codemode.mode === undefined ? {} : { mode: tools.codemode.mode }),
          ...(tools.codemode.inlineBudget === undefined
            ? {}
            : { inlineBudget: tools.codemode.inlineBudget }),
        };
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
    ...(codemode === undefined ? {} : { codemode }),
  };
}

function normalizeProjectEnv(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (env === undefined) return undefined;
  const entries = Object.entries(env);
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [key, value] of entries) {
    if (!isValidEnvVarName(key)) {
      throw new StoreValidationError(`Invalid environment variable name "${key}"`);
    }
    out[key] = value;
  }
  return out;
}

function toProjectSummary(entry: CachedProjectEntry): ProjectSummary {
  const { doc } = entry;
  return {
    id: entry.id,
    title: doc.title,
    workspaces: [...doc.workspaces],
    ...(doc.memory === undefined ? {} : { memory: doc.memory }),
    ...(doc.tools === undefined ? {} : { tools: cloneToolsSettings(doc.tools) }),
    ...(doc.env === undefined ? {} : { env: { ...doc.env } }),
    ...(doc.instructions === undefined ? {} : { instructions: doc.instructions }),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function cloneSkillsPolicy(policy: SkillPolicyMap | undefined): SkillPolicyMap | undefined {
  return policy === undefined ? undefined : { ...policy };
}

function cloneMcpServers(
  servers: Record<string, McpServerEntryInput> | undefined,
): Record<string, McpServerEntryInput> | undefined {
  return servers === undefined ? undefined : structuredClone(servers);
}

function parseJsonText(raw: string, label: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch (error) {
    throw new Error(
      `Corrupt JSON in ${label}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function parseJsonDoc<S extends Schema>(raw: string, schema: S, label: string): Static<S> {
  return parseWithSchema(schema, parseJsonText(raw, label), label);
}

function baseSlug(source: string): string {
  const sanitized = source
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[-.]+$/, "");
  const trimmed = sanitized.slice(0, 52).replace(/[-.]+$/, "");
  return trimmed.length > 0 ? trimmed : "project";
}

function rowToProjectEntry(row: ProjectRow): CachedProjectEntry {
  const doc = parseJsonDoc(row.doc_json, StoredProjectDocSchema, `project "${row.id}" doc_json`);
  return {
    id: row.id,
    doc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function normalizeWorkspaces(workspaces: readonly string[]): string[] {
  if (workspaces.length === 0) {
    throw new StoreValidationError("Project requires at least one workspace");
  }
  const resolved: string[] = [];
  for (const workspace of workspaces) {
    const trimmed = workspace.trim();
    if (trimmed.length === 0) {
      throw new StoreValidationError("Workspace path cannot be empty");
    }
    const expanded =
      trimmed === "~"
        ? homedir()
        : trimmed.startsWith("~/") || trimmed.startsWith("~\\")
          ? join(homedir(), trimmed.slice(2))
          : trimmed;
    resolved.push(resolve(expanded));
  }
  return resolved;
}

export type StoreChange =
  | { readonly scope: "global" }
  | { readonly scope: "project"; readonly projectId: string };

export class EngineStore {
  readonly #db: DatabaseSync;
  readonly #kvCache = new Map<string, KvCacheEntry>();
  readonly #projectCache = new Map<string, CachedProjectEntry>();
  readonly #changeListeners = new Set<(change: StoreChange) => void>();
  readonly #pendingChanges = new Map<string, StoreChange>();
  #projectOrderCache: readonly string[] | undefined;
  #closed = false;
  #transactionDepth = 0;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  subscribe(listener: (change: StoreChange) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  #recordChange(change: StoreChange): void {
    this.#pendingChanges.set(change.scope === "global" ? "" : change.projectId, change);
    if (this.#transactionDepth === 0) this.#flushChanges();
  }

  #flushChanges(): void {
    const changes = [...this.#pendingChanges.values()];
    this.#pendingChanges.clear();
    for (const change of changes) {
      for (const listener of [...this.#changeListeners]) {
        try {
          listener(change);
        } catch {}
      }
    }
  }

  transaction<T>(fn: () => T): T {
    const depth = this.#transactionDepth;
    const savepoint = depth > 0 ? `eevee_sp_${depth}` : undefined;
    this.#db.exec(savepoint === undefined ? "BEGIN IMMEDIATE;" : `SAVEPOINT ${savepoint};`);
    this.#transactionDepth = depth + 1;
    try {
      const result = fn();
      this.#db.exec(savepoint === undefined ? "COMMIT;" : `RELEASE SAVEPOINT ${savepoint};`);
      return result;
    } catch (error) {
      this.#invalidateAllCaches();
      try {
        this.#db.exec(
          savepoint === undefined
            ? "ROLLBACK;"
            : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`,
        );
      } catch {
        // Preserve the original failure if SQLite already rolled back the transaction.
      }
      throw error;
    } finally {
      this.#transactionDepth = depth;
      if (depth === 0) this.#flushChanges();
    }
  }

  static open(dbPath: string): EngineStore {
    if (dbPath !== ":memory:") {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;");
      const store = new EngineStore(db);
      store.#migrate();
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  #invalidateAllCaches(): void {
    this.#kvCache.clear();
    this.#projectCache.clear();
    this.#projectOrderCache = undefined;
  }

  #getProjectEntry(id: string): CachedProjectEntry | undefined {
    const cached = this.#projectCache.get(id);
    if (cached !== undefined) return cached;
    if (this.#projectOrderCache !== undefined) return undefined;
    const row = this.#db
      .prepare(`SELECT ${PROJECT_ROW_COLUMNS} FROM projects WHERE id = ?`)
      .get(id) as ProjectRow | undefined;
    if (row === undefined) return undefined;
    const entry = rowToProjectEntry(row);
    this.#projectCache.set(id, entry);
    return entry;
  }

  #loadAllProjectEntries(): CachedProjectEntry[] {
    if (this.#projectOrderCache !== undefined) {
      const entries: CachedProjectEntry[] = [];
      for (const id of this.#projectOrderCache) {
        const cached = this.#projectCache.get(id);
        if (cached !== undefined) entries.push(cached);
      }
      return entries;
    }
    const rows = this.#db
      .prepare(`SELECT ${PROJECT_ROW_COLUMNS} FROM projects ORDER BY created_at ASC, id ASC`)
      .all() as ProjectRow[];
    const entries = rows.map(rowToProjectEntry);
    this.#projectCache.clear();
    const order: string[] = [];
    for (const entry of entries) {
      this.#projectCache.set(entry.id, entry);
      order.push(entry.id);
    }
    this.#projectOrderCache = order;
    return entries;
  }

  #mutateProject(
    id: string,
    transform: (doc: StoredProjectDoc) => StoredProjectDoc,
  ): CachedProjectEntry | undefined {
    return this.transaction(() => {
      const existing = this.#getProjectEntry(id);
      if (existing === undefined) return undefined;
      const nextDoc = parseWithSchema(
        StoredProjectDocSchema,
        transform(existing.doc),
        `project "${id}" doc_json`,
      );
      const updatedAt = Date.now();
      this.#db
        .prepare("UPDATE projects SET doc_json = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(nextDoc), updatedAt, id);
      const updated: CachedProjectEntry = {
        id,
        doc: nextDoc,
        createdAt: existing.createdAt,
        updatedAt,
      };
      this.#projectCache.set(id, updated);
      this.#recordChange({ scope: "project", projectId: id });
      return updated;
    });
  }

  #readUserVersion(): number {
    const row = this.#db.prepare("PRAGMA user_version").get() as
      | { readonly user_version: number }
      | undefined;
    return row?.user_version ?? 0;
  }

  #migrate(): void {
    if (this.#readUserVersion() >= MIGRATIONS.length) return;
    this.transaction(() => {
      const currentVersion = this.#readUserVersion();
      for (let version = currentVersion; version < MIGRATIONS.length; version += 1) {
        MIGRATIONS[version]?.(this.#db);
        this.#db.exec(`PRAGMA user_version = ${version + 1};`);
      }
    });
  }

  createProject(input: CreateProjectRequest): ProjectSummary {
    const workspaces = normalizeWorkspaces(input.workspaces);
    const firstWorkspace = workspaces[0];
    if (firstWorkspace === undefined) {
      throw new StoreValidationError("Project requires at least one workspace");
    }
    const title = input.title?.trim() || basename(firstWorkspace) || firstWorkspace;
    const base = baseSlug(title);
    const now = Date.now();
    const normalizedTools = input.tools === undefined ? undefined : cloneToolsSettings(input.tools);
    const normalizedEnv = normalizeProjectEnv(input.env);
    const instructions =
      input.instructions !== undefined && input.instructions.trim().length > 0
        ? input.instructions
        : undefined;
    const doc = parseWithSchema(
      StoredProjectDocSchema,
      {
        title,
        workspaces,
        ...(input.memory === undefined ? {} : { memory: input.memory }),
        ...(normalizedTools === undefined ? {} : { tools: normalizedTools }),
        ...(normalizedEnv === undefined ? {} : { env: normalizedEnv }),
        ...(instructions === undefined ? {} : { instructions }),
      },
      "new project doc_json",
    );

    return this.transaction(() => {
      const checkStmt = this.#db.prepare("SELECT 1 FROM projects WHERE id = ? LIMIT 1");
      let id = base;
      let suffix = 2;
      while (checkStmt.get(id) !== undefined) {
        id = `${base}-${suffix}`;
        suffix += 1;
      }

      this.#db
        .prepare("INSERT INTO projects (id, doc_json, created_at, updated_at) VALUES (?, ?, ?, ?)")
        .run(id, JSON.stringify(doc), now, now);

      const entry: CachedProjectEntry = {
        id,
        doc,
        createdAt: now,
        updatedAt: now,
      };
      this.#projectCache.set(id, entry);
      this.#projectOrderCache = undefined;
      this.#recordChange({ scope: "project", projectId: id });
      return toProjectSummary(entry);
    });
  }

  listProjectIds(): string[] {
    if (this.#projectOrderCache !== undefined) {
      return [...this.#projectOrderCache];
    }
    const rows = this.#db
      .prepare("SELECT id FROM projects ORDER BY created_at ASC, id ASC")
      .all() as { readonly id: string }[];
    return rows.map((row) => row.id);
  }

  listProjectMcpEntries(): ProjectMcpEntry[] {
    return this.#loadAllProjectEntries().map((entry) => ({
      id: entry.id,
      servers: cloneMcpServers(entry.doc.mcpServers),
    }));
  }

  listProjects(): ProjectSummary[] {
    return this.#loadAllProjectEntries().map(toProjectSummary);
  }

  getProject(id: string): ProjectSummary | undefined {
    const entry = this.#getProjectEntry(id);
    return entry === undefined ? undefined : toProjectSummary(entry);
  }

  updateProject(id: string, patch: UpdateProjectInput): ProjectSummary | undefined {
    const updated = this.#mutateProject(id, (existing) => {
      const nextTitle =
        patch.title !== undefined
          ? (() => {
              const trimmed = patch.title.trim();
              if (trimmed.length === 0) {
                throw new StoreValidationError("Project title cannot be empty");
              }
              return trimmed;
            })()
          : existing.title;
      const nextWorkspaces =
        patch.workspaces !== undefined
          ? normalizeWorkspaces(patch.workspaces)
          : [...existing.workspaces];
      const nextMemory =
        patch.memory === null
          ? undefined
          : patch.memory !== undefined
            ? patch.memory
            : existing.memory;
      const merge = patch.merge === true;
      const mergedTools =
        patch.tools === null
          ? undefined
          : patch.tools !== undefined
            ? merge
              ? mergeToolsSettings(existing.tools, patch.tools)
              : patch.tools
            : existing.tools;
      const nextTools = mergedTools === undefined ? undefined : cloneToolsSettings(mergedTools);
      const nextEnv =
        patch.env === null
          ? undefined
          : patch.env !== undefined
            ? normalizeProjectEnv(patch.env)
            : existing.env;
      const nextInstructions =
        patch.instructions === null
          ? undefined
          : patch.instructions !== undefined
            ? patch.instructions.trim().length > 0
              ? patch.instructions
              : undefined
            : existing.instructions;

      return {
        title: nextTitle,
        workspaces: nextWorkspaces,
        ...(nextMemory === undefined ? {} : { memory: nextMemory }),
        ...(nextTools === undefined ? {} : { tools: nextTools }),
        ...(nextEnv === undefined ? {} : { env: nextEnv }),
        ...(nextInstructions === undefined ? {} : { instructions: nextInstructions }),
        ...(existing.skillsPolicy === undefined
          ? {}
          : { skillsPolicy: cloneSkillsPolicy(existing.skillsPolicy) }),
        ...(existing.mcpServers === undefined
          ? {}
          : { mcpServers: cloneMcpServers(existing.mcpServers) }),
      };
    });
    return updated === undefined ? undefined : toProjectSummary(updated);
  }

  deleteProject(id: string): boolean {
    const result = this.#db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    this.#projectCache.delete(id);
    if (this.#projectOrderCache !== undefined) {
      this.#projectOrderCache = this.#projectOrderCache.filter((item) => item !== id);
    }
    this.#recordChange({ scope: "project", projectId: id });
    return Number(result.changes) > 0;
  }

  getProjectSkillsPolicy(projectId: string): SkillPolicyMap | undefined {
    return cloneSkillsPolicy(this.#getProjectEntry(projectId)?.doc.skillsPolicy);
  }

  setProjectSkillsPolicy(projectId: string, policy: SkillPolicyMap | null): boolean {
    const nextPolicy =
      policy === null
        ? undefined
        : cloneSkillsPolicy(
            parseWithSchema(SkillPolicyMapSchema, policy, `project "${projectId}" skillsPolicy`),
          );
    return (
      this.#mutateProject(projectId, (existing) => {
        const { skillsPolicy: _omit, ...rest } = existing;
        return nextPolicy === undefined ? rest : { ...rest, skillsPolicy: nextPolicy };
      }) !== undefined
    );
  }

  getProjectMcpServers(projectId: string): Record<string, McpServerEntryInput> | undefined {
    return cloneMcpServers(this.#getProjectEntry(projectId)?.doc.mcpServers);
  }

  setProjectMcpServers(
    projectId: string,
    servers: Record<string, McpServerEntryInput> | null,
  ): boolean {
    const nextServers =
      servers === null || Object.keys(servers).length === 0
        ? undefined
        : cloneMcpServers(
            parseWithSchema(McpServersMapSchema, servers, `project "${projectId}" mcpServers`),
          );
    return (
      this.#mutateProject(projectId, (existing) => {
        const { mcpServers: _omit, ...rest } = existing;
        return nextServers === undefined ? rest : { ...rest, mcpServers: nextServers };
      }) !== undefined
    );
  }

  hasKv(key: string): boolean {
    const cached = this.#kvCache.get(key);
    if (cached !== undefined) return cached.present;
    const row = this.#db.prepare("SELECT value_json FROM kv WHERE key = ?").get(key) as
      | KvRow
      | undefined;
    if (row === undefined) {
      this.#kvCache.set(key, { present: false });
      return false;
    }
    this.#kvCache.set(key, { present: true, raw: row.value_json, parsed: new WeakMap() });
    return true;
  }

  getKvParsed<S extends Schema>(key: string, schema: S): Static<S> | undefined {
    const cached = this.#kvCache.get(key);
    if (cached !== undefined) {
      if (!cached.present) return undefined;
      if (cached.parsed.has(schema)) {
        return structuredClone(cached.parsed.get(schema)) as Static<S>;
      }
      const parsed = parseJsonDoc(cached.raw, schema, `stored kv "${key}"`);
      cached.parsed.set(schema, parsed);
      return structuredClone(parsed);
    }
    const row = this.#db.prepare("SELECT value_json FROM kv WHERE key = ?").get(key) as
      | KvRow
      | undefined;
    if (row === undefined) {
      this.#kvCache.set(key, { present: false });
      return undefined;
    }
    const parsed = parseJsonDoc(row.value_json, schema, `stored kv "${key}"`);
    const bySchema = new WeakMap<Schema, unknown>();
    bySchema.set(schema, parsed);
    this.#kvCache.set(key, { present: true, raw: row.value_json, parsed: bySchema });
    return structuredClone(parsed);
  }

  setKv(key: string, value: unknown): void {
    const now = Date.now();
    this.#kvCache.delete(key);
    this.#db
      .prepare(
        `INSERT INTO kv (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
      )
      .run(key, JSON.stringify(value), now);
    this.#recordChange({ scope: "global" });
  }

  deleteKv(key: string): boolean {
    this.#kvCache.delete(key);
    const result = this.#db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    this.#recordChange({ scope: "global" });
    return Number(result.changes) > 0;
  }

  listWebSessions(now = Date.now()): StoredWebSession[] {
    return this.transaction(() => {
      this.#db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(now);
      const rows = this.#db
        .prepare(
          "SELECT token_hash, expires_at, updated_at FROM web_sessions ORDER BY updated_at ASC, token_hash ASC",
        )
        .all() as WebSessionRow[];
      return rows.map((row) => ({
        tokenHash: row.token_hash,
        expiresAt: row.expires_at,
        updatedAt: row.updated_at,
      }));
    });
  }

  upsertWebSession(tokenHash: string, expiresAt: number, now = Date.now()): void {
    this.#db
      .prepare(
        `INSERT INTO web_sessions (token_hash, expires_at, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(token_hash) DO UPDATE SET
           expires_at = excluded.expires_at,
           updated_at = excluded.updated_at`,
      )
      .run(tokenHash, expiresAt, now);
  }

  deleteWebSession(tokenHash: string): boolean {
    const result = this.#db.prepare("DELETE FROM web_sessions WHERE token_hash = ?").run(tokenHash);
    return Number(result.changes) > 0;
  }

  pruneWebSessions(now: number, maxRetained: number): void {
    const limit = Math.max(0, Math.floor(maxRetained));
    this.transaction(() => {
      this.#db.prepare("DELETE FROM web_sessions WHERE expires_at <= ?").run(now);
      if (limit === 0) {
        this.#db.exec("DELETE FROM web_sessions");
        return;
      }
      this.#db
        .prepare(
          `DELETE FROM web_sessions
           WHERE token_hash IN (
             SELECT token_hash FROM web_sessions
             ORDER BY updated_at DESC, token_hash DESC
             LIMIT -1 OFFSET ?
           )`,
        )
        .run(limit);
    });
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#invalidateAllCaches();
    this.#db.close();
  }
}
