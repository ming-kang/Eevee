import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { basename, dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { map, obj, opt, type Schema, type Static } from "@earendil-works/pi-schema";
import {
  AGENT_ROLES,
  type CreateProjectRequest,
  type McpServerEntryInput,
  McpServerEntryInputSchema,
  PROJECT_FIELDS,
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
  type UpdateProjectRequest,
} from "@eevee/protocol";

const StoredProjectDocSchema = obj({
  ...PROJECT_FIELDS,
  env: opt(ProjectEnvSchema),
  skillsPolicy: opt(SkillPolicyMapSchema),
  mcpServers: opt(map(McpServerEntryInputSchema)),
});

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

type ProjectMcpEntry = {
  readonly id: ProjectId;
  readonly servers: Record<string, McpServerEntryInput> | undefined;
};

export type ProjectDeletion = {
  readonly id: string;
  readonly deletingAt: number;
};

export const KV_PENDING_IMPORT = "pending_config_import";

function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY NOT NULL,
      doc_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      deleting_at INTEGER,
      activity_json TEXT NOT NULL,
      needs_recovery INTEGER NOT NULL DEFAULT 0,
      session_initialized INTEGER NOT NULL DEFAULT 0 CHECK (session_initialized IN (0, 1))
    );
    CREATE TABLE IF NOT EXISTS kv (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );
  `);
}

export function mergeToolsSettings(
  base: ToolsSettings | undefined,
  patch: ToolsSettings | undefined,
): ToolsSettings | undefined {
  if (!patch) return base;
  const tools: ToolsSettings = {};
  for (const role of AGENT_ROLES) {
    if (base?.[role] || patch[role]) tools[role] = { ...base?.[role], ...patch[role] };
  }
  return tools;
}

function applyProjectSettings(doc: StoredProjectDoc, patch: UpdateProjectRequest) {
  const { sharedInstructions, routerInstructions, env, tools, merge } = patch;
  if (sharedInstructions !== undefined) doc.sharedInstructions = sharedInstructions ?? undefined;
  if (routerInstructions !== undefined)
    doc.routerInstructions = routerInstructions?.trim() ? routerInstructions : undefined;
  if (tools !== undefined)
    doc.tools =
      tools === null ? undefined : mergeToolsSettings(merge ? doc.tools : undefined, tools);
  if (env !== undefined) {
    const values = env && { ...(merge ? doc.env : undefined), ...env };
    doc.env = values && Object.keys(values).length ? values : undefined;
  }
}

function toProjectSummary(entry: CachedProjectEntry): ProjectSummary {
  const { doc } = entry;
  return {
    id: entry.id,
    title: doc.title,
    workspaces: [...doc.workspaces],
    ...(doc.sharedInstructions === undefined ? {} : { sharedInstructions: doc.sharedInstructions }),
    ...(doc.tools === undefined ? {} : { tools: structuredClone(doc.tools) }),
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

type StoreChange =
  | { readonly scope: "global" }
  | { readonly scope: "project"; readonly projectId: ProjectId };

export class EngineStore {
  readonly #db: DatabaseSync;
  readonly #stmts = new Map<string, StatementSync>();
  readonly #kvCache = new Map<string, unknown>();
  #projectCache: Map<ProjectId, CachedProjectEntry> | undefined;
  readonly #changeListeners = new Set<(change: StoreChange) => void>();
  readonly #pendingChanges = new Map<string, StoreChange>();
  readonly #journals: Array<Map<string, StoreChange | undefined>> = [];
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
    const key = change.scope === "global" ? "" : change.projectId;
    for (const journal of this.#journals) {
      if (!journal.has(key)) journal.set(key, this.#pendingChanges.get(key));
    }
    this.#pendingChanges.set(key, change);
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
    const journal = new Map<string, StoreChange | undefined>();
    this.#journals.push(journal);
    this.#transactionDepth = depth + 1;
    let committed = false;
    try {
      const result = fn();
      this.#db.exec(savepoint === undefined ? "COMMIT;" : `RELEASE SAVEPOINT ${savepoint};`);
      committed = true;
      return result;
    } catch (error) {
      try {
        this.#db.exec(
          savepoint === undefined
            ? "ROLLBACK;"
            : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`,
        );
      } catch {}
      for (const [key, previous] of [...journal.entries()].reverse()) {
        if (previous === undefined) this.#pendingChanges.delete(key);
        else this.#pendingChanges.set(key, previous);
      }
      this.#invalidateAllCaches();
      throw error;
    } finally {
      this.#journals.pop();
      this.#transactionDepth = depth;
      if (committed && depth === 0) this.#flushChanges();
    }
  }

  static open(dbPath: string): EngineStore {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    const db = new DatabaseSync(dbPath, { timeout: 5000 });
    try {
      const store = new EngineStore(db);
      store.transaction(() => initializeSchema(db));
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
    this.#projectCache = undefined;
  }

  get #projects(): Map<ProjectId, CachedProjectEntry> {
    if (this.#projectCache) return this.#projectCache;
    const rows = this.#stmt(
      `SELECT id, doc_json, created_at, updated_at, activity_json, needs_recovery
       FROM projects WHERE deleting_at IS NULL ORDER BY rowid`,
    ).all() as ProjectRow[];
    const projects = new Map<ProjectId, CachedProjectEntry>();
    for (const row of rows) {
      const entry = rowToProjectEntry(row);
      if (entry) projects.set(entry.id, entry);
    }
    this.#projectCache = projects;
    return projects;
  }

  #mutateProject(
    id: ProjectId,
    update: (doc: StoredProjectDoc) => void,
  ): CachedProjectEntry | undefined {
    return this.transaction(() => {
      const existing = this.#projects.get(id);
      if (existing === undefined) return undefined;
      const nextDoc = { ...existing.doc };
      update(nextDoc);
      parseWithSchema(StoredProjectDocSchema, nextDoc, `project "${id}" doc_json`);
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
      this.#projects.set(id, updated);
      this.#recordChange({ scope: "project", projectId: id });
      return updated;
    });
  }

  createProject(input: CreateProjectRequest): ProjectSummary {
    const workspaces = [...input.workspaces];
    const firstWorkspace = workspaces[0] ?? "";
    const title = input.title?.trim() || basename(firstWorkspace) || firstWorkspace;
    const id = ProjectId.parse(`p-${randomUUID()}`);
    const now = Date.now();
    const doc: StoredProjectDoc = { title, workspaces };
    applyProjectSettings(doc, input);
    parseWithSchema(StoredProjectDocSchema, doc, "new project doc_json");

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
      this.#projectCache?.set(id, entry);
      this.#recordChange({ scope: "project", projectId: id });
      return toProjectSummary(entry);
    });
  }

  listProjectActivities(): ProjectActivitySummary[] {
    return Array.from(this.#projects.values(), ({ activity }) => ({ ...activity }));
  }

  getProjectActivity(projectId: ProjectId): ProjectActivitySummary | undefined {
    const entry = this.#projects.get(projectId);
    return entry && { ...entry.activity };
  }

  listRecoveryProjectIds(): ProjectId[] {
    return [...this.#projects.values()]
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
    const existing = this.#projects.get(projectId);
    if (existing !== undefined) this.saveProjectActivity(existing.activity, true);
  }

  saveProjectActivity(activity: ProjectActivitySummary, needsRecovery: boolean): boolean {
    const id = activity.projectId;
    const existing = this.#projects.get(id);
    if (existing === undefined) return false;
    const json = JSON.stringify(activity);
    const changed = JSON.stringify(existing.activity) !== json;
    if (!changed && existing.needsRecovery === needsRecovery) return false;
    this.#stmt("UPDATE projects SET activity_json = ?, needs_recovery = ? WHERE id = ?").run(
      json,
      needsRecovery ? 1 : 0,
      id,
    );
    this.#projects.set(id, { ...existing, activity: { ...activity }, needsRecovery });
    return changed;
  }

  listProjectMcpEntries(): ProjectMcpEntry[] {
    return Array.from(this.#projects.values(), (entry) => ({
      id: entry.id,
      servers: structuredClone(entry.doc.mcpServers),
    }));
  }

  listProjects(): ProjectSummary[] {
    return Array.from(this.#projects.values(), toProjectSummary);
  }

  getProject(id: ProjectId): ProjectDetail | undefined {
    const entry = this.#projects.get(id);
    return entry === undefined ? undefined : toProjectDetail(entry);
  }

  updateProject(id: ProjectId, patch: UpdateProjectRequest): ProjectDetail | undefined {
    const updated = this.#mutateProject(id, (doc) => {
      if (patch.title !== undefined) doc.title = patch.title.trim();
      if (patch.workspaces !== undefined) doc.workspaces = [...patch.workspaces];
      applyProjectSettings(doc, patch);
    });
    return updated === undefined ? undefined : toProjectDetail(updated);
  }

  markProjectDeleting(id: ProjectId): ProjectDeletion | undefined {
    return this.transaction(() => {
      if (!this.#projects.has(id)) return undefined;
      const deletingAt = Date.now();
      this.#stmt("UPDATE projects SET deleting_at = ? WHERE id = ?").run(deletingAt, id);
      this.#projects.delete(id);
      this.#recordChange({ scope: "project", projectId: id });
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
    return structuredClone(this.#projects.get(projectId)?.doc.skillsPolicy);
  }

  setProjectSkillsPolicy(projectId: ProjectId, policy: SkillPolicyMap | null): boolean {
    return (
      this.#mutateProject(projectId, (doc) => {
        doc.skillsPolicy = policy === null ? undefined : { ...policy };
      }) !== undefined
    );
  }

  getProjectMcpServers(projectId: ProjectId): Record<string, McpServerEntryInput> | undefined {
    return structuredClone(this.#projects.get(projectId)?.doc.mcpServers);
  }

  setProjectMcpServers(
    projectId: ProjectId,
    servers: Record<string, McpServerEntryInput> | null,
  ): boolean {
    return (
      this.#mutateProject(projectId, (doc) => {
        doc.mcpServers =
          servers && Object.keys(servers).length ? structuredClone(servers) : undefined;
      }) !== undefined
    );
  }

  getKvParsed<S extends Schema>(key: string, schema: S): Static<S> | undefined {
    let value = this.#kvCache.get(key);
    if (value === undefined) {
      const row = this.#stmt("SELECT value_json FROM kv WHERE key = ?").get(key);
      if (!row) return undefined;
      value = parseJsonText(row.value_json as string, `stored kv "${key}"`);
      this.#kvCache.set(key, value);
    }
    return parseWithSchema(schema, structuredClone(value), `stored kv "${key}"`);
  }

  #recordKvChange(key: string): void {
    this.#kvCache.delete(key);
    if (key !== KV_PENDING_IMPORT) this.#recordChange({ scope: "global" });
  }

  setKv(key: string, value: unknown): void {
    this.#stmt(
      `INSERT INTO kv (key, value_json) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json`,
    ).run(key, JSON.stringify(value));
    this.#recordKvChange(key);
  }

  deleteKv(key: string): void {
    const result = this.#stmt("DELETE FROM kv WHERE key = ?").run(key);
    if (result.changes) this.#recordKvChange(key);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#stmts.clear();
    this.#invalidateAllCaches();
    this.#db.close();
  }
}
