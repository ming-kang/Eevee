import { randomUUID } from "node:crypto";
import { mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  arr,
  int,
  map,
  obj,
  opt,
  type Schema,
  type Static,
  str,
  unsafe,
} from "@earendil-works/pi-schema";
import {
  type CreateProjectRequest,
  isValidEnvVarName,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  type ModelSlotsOverride,
  type ModelSlotsPatch,
  type ProjectDetail,
  ProjectEnvSchema,
  type ProjectSummary,
  parseWithSchema,
  SchemaValidationError,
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

const CURRENT_PROJECT_DOC_VERSION = 1;
const StoredProjectDocSchema = obj(
  {
    v: opt(int({ minimum: 1 })),
    title: str({ minLength: 1 }),
    workspaces: ProjectWorkspacesSchema,
    memory: opt(str()),
    tools: opt(unsafe<ToolsSettings>({ ...ToolsSettingsSchema, additionalProperties: true })),
    env: opt(ProjectEnvSchema),
    instructions: opt(str()),
    skillsPolicy: opt(SkillPolicyMapSchema),
    mcpServers: opt(McpServersMapSchema),
  },
  { open: true },
);

export type StoredProjectDoc = Static<typeof StoredProjectDocSchema>;

type ProjectRow = {
  readonly id: string;
  readonly doc_json: string;
  readonly storage_id: string;
  readonly created_at: number;
  readonly updated_at: number;
};

type CachedProjectEntry = {
  readonly id: string;
  readonly doc: StoredProjectDoc;
  readonly storageId: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const PROJECT_ROW_COLUMNS = "id, doc_json, storage_id, created_at, updated_at";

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

export type ProjectDeletion = {
  readonly id: string;
  readonly storageId: string;
  readonly deletingAt: number;
};

type Migration = (db: DatabaseSync) => void;

export class IncompatibleStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompatibleStoreError";
  }
}

const LEGACY_PROJECT_FIELDS = [
  ["memory", "memory", false],
  ["tools_json", "tools", true],
  ["env_json", "env", true],
  ["instructions", "instructions", false],
  ["skills_policy_json", "skillsPolicy", true],
  ["mcp_json", "mcpServers", true],
] as const;

function readLegacyJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return value;
  }
}

function migrateProjectLayout(db: DatabaseSync): void {
  const columns = new Set(
    db
      .prepare("PRAGMA table_info('projects')")
      .all()
      .map((row) => row.name),
  );
  const common = ["id", "created_at", "updated_at"];
  const docColumns = [...common, "doc_json"];
  const legacyColumns = [...common, "title", "workspaces_json"];
  if (docColumns.every((name) => columns.has(name)) && columns.size === docColumns.length) {
    db.exec("ALTER TABLE projects ADD COLUMN storage_id TEXT");
    db.exec("ALTER TABLE projects ADD COLUMN deleting_at INTEGER");
    db.exec("UPDATE projects SET storage_id = id");
  } else if (
    legacyColumns.every((name) => columns.has(name)) &&
    [...columns].every(
      (name) =>
        legacyColumns.some((column) => column === name) ||
        LEGACY_PROJECT_FIELDS.some(([column]) => column === name),
    )
  ) {
    db.exec(`
      CREATE TABLE projects_v2 (
        id TEXT PRIMARY KEY,
        doc_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        storage_id TEXT NOT NULL,
        deleting_at INTEGER
      )
    `);
    const insert = db.prepare(
      "INSERT INTO projects_v2 (id, doc_json, created_at, updated_at, storage_id) VALUES (?, ?, ?, ?, ?)",
    );
    for (const row of db.prepare("SELECT * FROM projects").iterate()) {
      if (
        typeof row.id !== "string" ||
        typeof row.title !== "string" ||
        typeof row.workspaces_json !== "string" ||
        typeof row.created_at !== "number" ||
        typeof row.updated_at !== "number"
      ) {
        throw new IncompatibleStoreError("Invalid row in legacy v1 projects table");
      }
      const label = `legacy project "${row.id}"`;
      const doc: Record<string, unknown> = {
        title: row.title,
        workspaces: readLegacyJson(row.workspaces_json),
      };
      for (const [column, key, json] of LEGACY_PROJECT_FIELDS) {
        const value = row[column];
        if (value == null) continue;
        if (typeof value !== "string")
          throw new IncompatibleStoreError(`Invalid ${column} in ${label}`);
        doc[key] = json ? readLegacyJson(value) : value;
      }
      insert.run(row.id, JSON.stringify(doc), row.created_at, row.updated_at, row.id);
    }
    db.exec("DROP TABLE projects; ALTER TABLE projects_v2 RENAME TO projects;");
  } else {
    throw new IncompatibleStoreError("Unrecognized v1 projects table layout");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_projects_created_at_id ON projects(created_at, id);
    CREATE UNIQUE INDEX idx_projects_storage_id ON projects(storage_id);
  `);
}

const MIGRATIONS: readonly Migration[] = [
  (db) => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        doc_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_created_at_id ON projects(created_at, id);
      CREATE TABLE IF NOT EXISTS kv (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);
  },
  migrateProjectLayout,
];
const CURRENT_SCHEMA_VERSION = MIGRATIONS.length;

function readUserVersion(db: DatabaseSync): number {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new IncompatibleStoreError(
      `Engine database version ${version} is newer than supported version ${CURRENT_SCHEMA_VERSION}`,
    );
  }
  if (!Number.isInteger(version) || version < 0) {
    throw new IncompatibleStoreError(`Invalid Engine database version ${version}`);
  }
  return version;
}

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
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
  };
}

function cloneToolsSettings(tools: ToolsSettings): ToolsSettings {
  const router = tools.router === undefined ? undefined : { ...tools.router };
  const worker = tools.worker === undefined ? undefined : { ...tools.worker };
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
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
    ...(doc.instructions === undefined ? {} : { instructions: doc.instructions }),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  };
}

function toProjectDetail(entry: CachedProjectEntry): ProjectDetail {
  return {
    ...toProjectSummary(entry),
    ...(entry.doc.env === undefined ? {} : { env: { ...entry.doc.env } }),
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
  } catch {
    throw new SyntaxError(`Corrupt JSON in ${label}`);
  }
}

function readDoc<S extends Schema>(raw: string, schema: S, label: string): Static<S> {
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

function rowToProjectEntry(row: ProjectRow): CachedProjectEntry | undefined {
  if (typeof row.storage_id !== "string") {
    console.warn(`Skipping project "${row.id}": missing project storage ID`);
    return undefined;
  }
  let doc: StoredProjectDoc;
  try {
    doc = readDoc(row.doc_json, StoredProjectDocSchema, `project "${row.id}" doc_json`);
    if ((doc.v ?? 1) > CURRENT_PROJECT_DOC_VERSION) {
      console.warn(`Skipping project "${row.id}": unsupported document version ${doc.v}`);
      return undefined;
    }
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof SchemaValidationError)) throw error;
    console.warn(`Skipping project "${row.id}": unreadable project document`);
    return undefined;
  }
  return {
    id: row.id,
    doc,
    storageId: row.storage_id,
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
  readonly #stmts = new Map<string, StatementSync>();
  readonly #kvCache = new Map<string, KvCacheEntry>();
  readonly #projectCache = new Map<string, CachedProjectEntry>();
  readonly #changeListeners = new Set<(change: StoreChange) => void>();
  readonly #pendingChanges = new Map<string, StoreChange>();
  #projectOrderCache: readonly string[] | undefined;
  #revision = 0;
  #closed = false;
  #transactionDepth = 0;

  private constructor(db: DatabaseSync) {
    this.#db = db;
  }

  get revision(): number {
    return this.#revision;
  }

  #stmt(sql: string): StatementSync {
    let stmt = this.#stmts.get(sql);
    if (stmt === undefined) {
      stmt = this.#db.prepare(sql);
      this.#stmts.set(sql, stmt);
    }
    return stmt;
  }

  subscribe(listener: (change: StoreChange) => void): () => void {
    this.#changeListeners.add(listener);
    return () => {
      this.#changeListeners.delete(listener);
    };
  }

  #recordChange(change: StoreChange): void {
    this.#revision += 1;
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
      const existing = statSync(dbPath, { throwIfNoEntry: false });
      if (existing !== undefined && existing.size > 0) {
        using reader = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 });
        readUserVersion(reader);
      }
    }
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      const store = new EngineStore(db);
      const version = readUserVersion(db);
      if (dbPath !== ":memory:" && version > 0 && version < CURRENT_SCHEMA_VERSION) {
        db.prepare("VACUUM INTO ?").run(`${dbPath}.bak-v${version}-${Date.now()}-${randomUUID()}`);
      }
      if (version < CURRENT_SCHEMA_VERSION) store.#migrate();
      db.exec(
        "PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA temp_store = MEMORY;",
      );
      return store;
    } catch (error) {
      db.close();
      throw error;
    }
  }

  #invalidateAllCaches(): void {
    this.#revision += 1;
    this.#kvCache.clear();
    this.#projectCache.clear();
    this.#projectOrderCache = undefined;
  }

  #getProjectEntry(id: string): CachedProjectEntry | undefined {
    const cached = this.#projectCache.get(id);
    if (cached !== undefined) return cached;
    if (this.#projectOrderCache !== undefined) return undefined;
    const row = this.#stmt(
      `SELECT ${PROJECT_ROW_COLUMNS} FROM projects WHERE id = ? AND deleting_at IS NULL`,
    ).get(id) as ProjectRow | undefined;
    if (row === undefined) return undefined;
    const entry = rowToProjectEntry(row);
    if (entry !== undefined) this.#projectCache.set(id, entry);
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
    const rows = this.#stmt(
      `SELECT ${PROJECT_ROW_COLUMNS} FROM projects WHERE deleting_at IS NULL ORDER BY created_at ASC, id ASC`,
    ).all() as ProjectRow[];
    const entries = rows.map(rowToProjectEntry).filter((entry) => entry !== undefined);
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
      this.#stmt("UPDATE projects SET doc_json = ?, updated_at = ? WHERE id = ?").run(
        JSON.stringify(nextDoc),
        updatedAt,
        id,
      );
      const updated: CachedProjectEntry = {
        ...existing,
        doc: nextDoc,
        updatedAt,
      };
      this.#projectCache.set(id, updated);
      this.#recordChange({ scope: "project", projectId: id });
      return updated;
    });
  }

  #migrate(): void {
    this.transaction(() => {
      const currentVersion = readUserVersion(this.#db);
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
      const checkStmt = this.#stmt("SELECT 1 FROM projects WHERE id = ? LIMIT 1");
      let id = base;
      let suffix = 2;
      while (checkStmt.get(id) !== undefined) {
        id = `${base}-${suffix}`;
        suffix += 1;
      }

      const storageId = `p_${randomUUID()}`;
      this.#stmt(
        "INSERT INTO projects (id, doc_json, created_at, updated_at, storage_id) VALUES (?, ?, ?, ?, ?)",
      ).run(id, JSON.stringify(doc), now, now, storageId);

      const entry: CachedProjectEntry = {
        id,
        doc,
        storageId,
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
    return this.#loadAllProjectEntries().map((entry) => entry.id);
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

  getProject(id: string): ProjectDetail | undefined {
    const entry = this.#getProjectEntry(id);
    return entry === undefined ? undefined : toProjectDetail(entry);
  }

  updateProject(id: string, patch: UpdateProjectInput): ProjectDetail | undefined {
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
            ? normalizeProjectEnv(merge ? { ...existing.env, ...patch.env } : patch.env)
            : existing.env;
      const nextInstructions =
        patch.instructions === null
          ? undefined
          : patch.instructions !== undefined
            ? patch.instructions.trim().length > 0
              ? patch.instructions
              : undefined
            : existing.instructions;

      const { memory: _memory, env: _env, instructions: _instructions, tools, ...extra } = existing;
      return {
        ...extra,
        title: nextTitle,
        workspaces: nextWorkspaces,
        ...(nextMemory === undefined ? {} : { memory: nextMemory }),
        ...(nextTools === undefined
          ? {}
          : {
              tools:
                patch.tools === undefined ? tools : merge ? { ...tools, ...nextTools } : nextTools,
            }),
        ...(nextEnv === undefined ? {} : { env: nextEnv }),
        ...(nextInstructions === undefined ? {} : { instructions: nextInstructions }),
      };
    });
    return updated === undefined ? undefined : toProjectDetail(updated);
  }

  #forgetProject(id: string): void {
    this.#projectCache.delete(id);
    if (this.#projectOrderCache !== undefined) {
      this.#projectOrderCache = this.#projectOrderCache.filter((item) => item !== id);
    }
    this.#recordChange({ scope: "project", projectId: id });
  }

  getProjectStorageId(id: string): string | undefined {
    return this.#getProjectEntry(id)?.storageId;
  }

  markProjectDeleting(id: string): ProjectDeletion | undefined {
    return this.transaction(() => {
      const storageId = this.getProjectStorageId(id);
      if (storageId === undefined) return undefined;
      const deletingAt = Date.now();
      this.#stmt("UPDATE projects SET deleting_at = ? WHERE id = ?").run(deletingAt, id);
      this.#forgetProject(id);
      return { id, storageId, deletingAt };
    });
  }

  listDeletingProjects(): ProjectDeletion[] {
    return this.#stmt(
      "SELECT id, storage_id AS storageId, deleting_at AS deletingAt FROM projects WHERE deleting_at IS NOT NULL",
    ).all() as ProjectDeletion[];
  }

  finishProjectDeletion({ id, storageId, deletingAt }: ProjectDeletion): boolean {
    return this.transaction(() => {
      const result = this.#stmt(
        "DELETE FROM projects WHERE id = ? AND storage_id = ? AND deleting_at = ?",
      ).run(id, storageId, deletingAt);
      return Number(result.changes) > 0;
    });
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
    const row = this.#stmt("SELECT value_json FROM kv WHERE key = ?").get(key) as KvRow | undefined;
    if (row === undefined) {
      this.#kvCache.set(key, { present: false });
      return false;
    }
    this.#kvCache.set(key, { present: true, raw: row.value_json, parsed: new WeakMap() });
    return true;
  }

  #getKvParsedRef<S extends Schema>(key: string, schema: S): Static<S> | undefined {
    const cached = this.#kvCache.get(key);
    if (cached !== undefined) {
      if (!cached.present) return undefined;
      if (cached.parsed.has(schema)) {
        return cached.parsed.get(schema) as Static<S>;
      }
      const parsed = readDoc(cached.raw, schema, `stored kv "${key}"`);
      cached.parsed.set(schema, parsed);
      return parsed;
    }
    const row = this.#stmt("SELECT value_json FROM kv WHERE key = ?").get(key) as KvRow | undefined;
    if (row === undefined) {
      this.#kvCache.set(key, { present: false });
      return undefined;
    }
    const parsed = readDoc(row.value_json, schema, `stored kv "${key}"`);
    const bySchema = new WeakMap<Schema, unknown>();
    bySchema.set(schema, parsed);
    this.#kvCache.set(key, { present: true, raw: row.value_json, parsed: bySchema });
    return parsed;
  }

  getKvReadonly<S extends Schema>(key: string, schema: S): Readonly<Static<S>> | undefined {
    return this.#getKvParsedRef(key, schema);
  }

  getKvParsed<S extends Schema>(key: string, schema: S): Static<S> | undefined {
    const ref = this.#getKvParsedRef(key, schema);
    return ref === undefined ? undefined : structuredClone(ref);
  }

  setKv(key: string, value: unknown): void {
    const now = Date.now();
    this.#kvCache.delete(key);
    this.#stmt(
      `INSERT INTO kv (key, value_json, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         value_json = excluded.value_json,
         updated_at = excluded.updated_at`,
    ).run(key, JSON.stringify(value), now);
    this.#recordChange({ scope: "global" });
  }

  deleteKv(key: string): boolean {
    this.#kvCache.delete(key);
    const result = this.#stmt("DELETE FROM kv WHERE key = ?").run(key);
    this.#recordChange({ scope: "global" });
    return Number(result.changes) > 0;
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stmts.clear();
    this.#invalidateAllCaches();
    this.#db.close();
  }
}
