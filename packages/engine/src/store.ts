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
  type ProjectActivitySummary,
  ProjectActivitySummarySchema,
  type ProjectDetail,
  ProjectEnvSchema,
  ProjectId,
  type ProjectSummary,
  parseWithSchema,
  SchemaValidationError,
  type SkillPolicyMap,
  SkillPolicyMapSchema,
  type ToolsSettings,
  ToolsSettingsSchema,
} from "@eevee/protocol";
import { StoreValidationError } from "./engine-error.ts";

type UpdateProjectInput = {
  readonly title?: string;
  readonly workspaces?: readonly string[];
  readonly sharedInstructions?: string | null;
  readonly tools?: ToolsSettings | null;
  readonly env?: Record<string, string> | null;
  readonly routerInstructions?: string | null;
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
    sharedInstructions: opt(str()),
    tools: opt(unsafe<ToolsSettings>({ ...ToolsSettingsSchema, additionalProperties: true })),
    env: opt(ProjectEnvSchema),
    routerInstructions: opt(str()),
    skillsPolicy: opt(SkillPolicyMapSchema),
    mcpServers: opt(McpServersMapSchema),
  },
  { open: true },
);

type StoredProjectDoc = Static<typeof StoredProjectDocSchema>;

type ProjectRow = {
  readonly id: string;
  readonly doc_json: string;
  readonly created_at: number;
  readonly updated_at: number;
  readonly activity_json: string;
  readonly needs_recovery: number;
};

type CachedProjectEntry = {
  readonly id: ProjectId;
  readonly doc: StoredProjectDoc;
  readonly createdAt: number;
  readonly updatedAt: number;
  readonly activity: ProjectActivitySummary;
  readonly needsRecovery: boolean;
};

const PROJECT_ROW_COLUMNS = "id, doc_json, created_at, updated_at, activity_json, needs_recovery";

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

type ProjectMcpEntry = {
  readonly id: ProjectId;
  readonly servers: Record<string, McpServerEntryInput> | undefined;
};

export type ProjectDeletion = {
  readonly id: string;
  readonly deletingAt: number;
};

const CURRENT_SCHEMA_VERSION = 5;
export const KV_PENDING_IMPORT = "pending_config_import";

export class IncompatibleStoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IncompatibleStoreError";
  }
}

function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE projects (
      id TEXT PRIMARY KEY NOT NULL,
      doc_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleting_at INTEGER,
      activity_json TEXT NOT NULL,
      needs_recovery INTEGER NOT NULL DEFAULT 0,
      session_initialized INTEGER NOT NULL DEFAULT 0 CHECK (session_initialized IN (0, 1))
    );
    CREATE INDEX idx_projects_created_at ON projects(created_at);
    CREATE TABLE kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
    PRAGMA user_version = ${CURRENT_SCHEMA_VERSION};
  `);
}

function readUserVersion(db: DatabaseSync): number {
  const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new IncompatibleStoreError(
      `Engine database version ${version} is newer than supported version ${CURRENT_SCHEMA_VERSION}`,
    );
  }
  if (version === 0 && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) return 0;
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new IncompatibleStoreError(
      `Engine database version ${version} is incompatible. Use a new EEVEE_HOME; the original database was not modified.`,
    );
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
  if (router === undefined && worker === undefined) return undefined;
  return {
    ...(router === undefined ? {} : { router }),
    ...(worker === undefined ? {} : { worker }),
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

function patchField<T, R>(
  next: T | null | undefined,
  current: R | undefined,
  apply: (value: T) => R | undefined,
): R | undefined {
  if (next === null) return undefined;
  return next === undefined ? current : apply(next);
}

function requireTitle(title: string): string {
  const trimmed = title.trim();
  if (trimmed.length === 0) throw new StoreValidationError("Project title cannot be empty");
  return trimmed;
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
    ...(doc.sharedInstructions === undefined ? {} : { sharedInstructions: doc.sharedInstructions }),
    ...(doc.tools === undefined ? {} : { tools: cloneToolsSettings(doc.tools) }),
    ...(doc.routerInstructions === undefined ? {} : { routerInstructions: doc.routerInstructions }),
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

function idleProjectActivity(projectId: ProjectId): ProjectActivitySummary {
  return {
    projectId,
    routerActivity: "idle",
    runningTicketCount: 0,
    pendingQuestionCount: 0,
    failedCount: 0,
  };
}

function readProjectActivity(row: ProjectRow): ProjectActivitySummary | undefined {
  try {
    const activity = readDoc(
      row.activity_json,
      ProjectActivitySummarySchema,
      `project "${row.id}" activity_json`,
    );
    return activity.projectId === row.id ? activity : undefined;
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof SchemaValidationError)) throw error;
    return undefined;
  }
}

function rowToProjectEntry(row: ProjectRow): CachedProjectEntry | undefined {
  if (!ProjectId.is(row.id)) return undefined;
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
  const activity = readProjectActivity(row);
  return {
    id: row.id,
    doc,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    activity: activity ?? idleProjectActivity(row.id),
    needsRecovery: activity === undefined || row.needs_recovery !== 0,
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

type StoreChange =
  | { readonly scope: "global" }
  | { readonly scope: "project"; readonly projectId: ProjectId };

export class EngineStore {
  readonly #db: DatabaseSync;
  readonly #stmts = new Map<string, StatementSync>();
  readonly #kvCache = new Map<string, KvCacheEntry>();
  readonly #projectCache = new Map<ProjectId, CachedProjectEntry>();
  readonly #changeListeners = new Set<(change: StoreChange) => void>();
  readonly #pendingChanges = new Map<string, StoreChange>();
  #projectOrderCache: readonly ProjectId[] | undefined;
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
    const pendingCount = this.#pendingChanges.size;
    this.#transactionDepth = depth + 1;
    try {
      const result = fn();
      this.#db.exec(savepoint === undefined ? "COMMIT;" : `RELEASE SAVEPOINT ${savepoint};`);
      return result;
    } catch (error) {
      for (const key of [...this.#pendingChanges.keys()].slice(pendingCount))
        this.#pendingChanges.delete(key);
      this.#invalidateAllCaches();
      try {
        this.#db.exec(
          savepoint === undefined
            ? "ROLLBACK;"
            : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`,
        );
      } catch {}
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
      if (version === 0) store.transaction(() => initializeSchema(db));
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

  #getProjectEntry(id: ProjectId): CachedProjectEntry | undefined {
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
      `SELECT ${PROJECT_ROW_COLUMNS} FROM projects WHERE deleting_at IS NULL ORDER BY created_at, rowid`,
    ).all() as ProjectRow[];
    const entries = rows.map(rowToProjectEntry).filter((entry) => entry !== undefined);
    this.#projectCache.clear();
    const order: ProjectId[] = [];
    for (const entry of entries) {
      this.#projectCache.set(entry.id, entry);
      order.push(entry.id);
    }
    this.#projectOrderCache = order;
    return entries;
  }

  #mutateProject(
    id: ProjectId,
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

  createProject(input: CreateProjectRequest): ProjectSummary {
    const workspaces = normalizeWorkspaces(input.workspaces);
    const firstWorkspace = workspaces[0];
    if (firstWorkspace === undefined) {
      throw new StoreValidationError("Project requires at least one workspace");
    }
    const title = input.title?.trim() || basename(firstWorkspace) || firstWorkspace;
    const id = ProjectId.parse(`p-${randomUUID()}`);
    const now = Date.now();
    const normalizedTools = input.tools === undefined ? undefined : cloneToolsSettings(input.tools);
    const normalizedEnv = normalizeProjectEnv(input.env);
    const routerInstructions =
      input.routerInstructions !== undefined && input.routerInstructions.trim().length > 0
        ? input.routerInstructions
        : undefined;
    const doc = parseWithSchema(
      StoredProjectDocSchema,
      {
        title,
        workspaces,
        ...(input.sharedInstructions === undefined
          ? {}
          : { sharedInstructions: input.sharedInstructions }),
        ...(normalizedTools === undefined ? {} : { tools: normalizedTools }),
        ...(normalizedEnv === undefined ? {} : { env: normalizedEnv }),
        ...(routerInstructions === undefined ? {} : { routerInstructions }),
      },
      "new project doc_json",
    );

    const activity = idleProjectActivity(id);
    return this.transaction(() => {
      this.#stmt(
        "INSERT INTO projects (id, doc_json, created_at, updated_at, activity_json, needs_recovery) VALUES (?, ?, ?, ?, ?, 0)",
      ).run(id, JSON.stringify(doc), now, now, JSON.stringify(activity));
      const entry: CachedProjectEntry = {
        id,
        doc,
        createdAt: now,
        updatedAt: now,
        activity,
        needsRecovery: false,
      };
      this.#projectCache.set(id, entry);
      this.#projectOrderCache = undefined;
      this.#recordChange({ scope: "project", projectId: id });
      return toProjectSummary(entry);
    });
  }

  listProjectIds(): ProjectId[] {
    return this.#loadAllProjectEntries().map((entry) => entry.id);
  }

  listProjectActivities(): ProjectActivitySummary[] {
    return this.#loadAllProjectEntries().map((entry) => entry.activity);
  }

  getProjectActivity(projectId: ProjectId): ProjectActivitySummary | undefined {
    return this.#getProjectEntry(projectId)?.activity;
  }

  listRecoveryProjectIds(): ProjectId[] {
    return this.#loadAllProjectEntries()
      .filter((entry) => entry.needsRecovery)
      .map((entry) => entry.id);
  }

  sessionInitialized(projectId: ProjectId): boolean {
    const row = this.#stmt(
      "SELECT session_initialized FROM projects WHERE id = ? AND deleting_at IS NULL",
    ).get(projectId);
    if (row?.session_initialized === 0) return false;
    if (row?.session_initialized === 1) return true;
    throw new Error(`Invalid session initialization state for ${projectId}`);
  }

  markSessionInitialized(projectId: ProjectId): void {
    const result = this.#stmt(
      "UPDATE projects SET session_initialized = 1 WHERE id = ? AND deleting_at IS NULL AND session_initialized = 0",
    ).run(projectId);
    if (result.changes !== 1) throw new Error(`Cannot initialize project session for ${projectId}`);
  }

  markProjectActive(projectId: ProjectId): void {
    const existing = this.#getProjectEntry(projectId);
    if (existing !== undefined) this.saveProjectActivity(existing.activity, true);
  }

  saveProjectActivity(activity: ProjectActivitySummary, needsRecovery: boolean): boolean {
    const id = activity.projectId;
    const existing = this.#getProjectEntry(id);
    if (existing === undefined) return false;
    const json = JSON.stringify(activity);
    const changed = JSON.stringify(existing.activity) !== json;
    if (!changed && existing.needsRecovery === needsRecovery) return false;
    this.#stmt("UPDATE projects SET activity_json = ?, needs_recovery = ? WHERE id = ?").run(
      json,
      needsRecovery ? 1 : 0,
      id,
    );
    this.#projectCache.set(id, { ...existing, activity, needsRecovery });
    return changed;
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

  getProject(id: ProjectId): ProjectDetail | undefined {
    const entry = this.#getProjectEntry(id);
    return entry === undefined ? undefined : toProjectDetail(entry);
  }

  updateProject(id: ProjectId, patch: UpdateProjectInput): ProjectDetail | undefined {
    const merge = patch.merge === true;
    const updated = this.#mutateProject(id, (existing) => {
      const {
        sharedInstructions: _sharedInstructions,
        env: _env,
        routerInstructions: _routerInstructions,
        tools: _tools,
        ...rest
      } = existing;
      const sharedInstructions = patchField(
        patch.sharedInstructions,
        existing.sharedInstructions,
        (value) => value,
      );
      const tools = patchField(patch.tools, existing.tools, (value) =>
        merge ? mergeToolsSettings(existing.tools, value) : value,
      );
      const env = patchField(patch.env, existing.env, (value) =>
        normalizeProjectEnv(merge ? { ...existing.env, ...value } : value),
      );
      const routerInstructions = patchField(
        patch.routerInstructions,
        existing.routerInstructions,
        (value) => (value.trim().length > 0 ? value : undefined),
      );
      return {
        ...rest,
        title: patch.title === undefined ? existing.title : requireTitle(patch.title),
        workspaces:
          patch.workspaces === undefined
            ? [...existing.workspaces]
            : normalizeWorkspaces(patch.workspaces),
        ...(sharedInstructions === undefined ? {} : { sharedInstructions }),
        ...(tools === undefined ? {} : { tools: cloneToolsSettings(tools) }),
        ...(env === undefined ? {} : { env }),
        ...(routerInstructions === undefined ? {} : { routerInstructions }),
      };
    });
    return updated === undefined ? undefined : toProjectDetail(updated);
  }

  #forgetProject(id: ProjectId): void {
    this.#projectCache.delete(id);
    if (this.#projectOrderCache !== undefined) {
      this.#projectOrderCache = this.#projectOrderCache.filter((item) => item !== id);
    }
    this.#recordChange({ scope: "project", projectId: id });
  }

  markProjectDeleting(id: ProjectId): ProjectDeletion | undefined {
    return this.transaction(() => {
      if (!this.#getProjectEntry(id)) return undefined;
      const deletingAt = Date.now();
      this.#stmt("UPDATE projects SET deleting_at = ? WHERE id = ?").run(deletingAt, id);
      this.#forgetProject(id);
      return { id, deletingAt };
    });
  }

  listDeletingProjects(): ProjectDeletion[] {
    return this.#stmt(
      "SELECT id, deleting_at AS deletingAt FROM projects WHERE deleting_at IS NOT NULL",
    ).all() as ProjectDeletion[];
  }

  finishProjectDeletion({ id, deletingAt }: ProjectDeletion): boolean {
    return this.transaction(() => {
      const result = this.#stmt("DELETE FROM projects WHERE id = ? AND deleting_at = ?").run(
        id,
        deletingAt,
      );
      return Number(result.changes) > 0;
    });
  }

  getProjectSkillsPolicy(projectId: ProjectId): SkillPolicyMap | undefined {
    return cloneSkillsPolicy(this.#getProjectEntry(projectId)?.doc.skillsPolicy);
  }

  setProjectSkillsPolicy(projectId: ProjectId, policy: SkillPolicyMap | null): boolean {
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

  getProjectMcpServers(projectId: ProjectId): Record<string, McpServerEntryInput> | undefined {
    return cloneMcpServers(this.#getProjectEntry(projectId)?.doc.mcpServers);
  }

  setProjectMcpServers(
    projectId: ProjectId,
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

  #recordKvChange(key: string): void {
    if (key !== KV_PENDING_IMPORT) this.#recordChange({ scope: "global" });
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
    this.#recordKvChange(key);
  }

  deleteKv(key: string): boolean {
    this.#kvCache.delete(key);
    const result = this.#stmt("DELETE FROM kv WHERE key = ?").run(key);
    this.#recordKvChange(key);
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
