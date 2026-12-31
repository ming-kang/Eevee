import {
  arr,
  bool,
  compile,
  int,
  lit,
  map,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  type ParseResult,
  type Schema,
  type Static,
  str,
  union,
  unknown,
  unsafe,
  type ValidationError,
  Validator,
} from "@earendil-works/pi-schema";

import { WORKSPACE_KEY, type WorkspaceKey } from "../eevee-links.ts";
import { ProjectId, type TicketId, WorkerId } from "../ids.ts";

export * from "../ids.ts";

export const API_PREFIX = "/api" as const;

export const AGENT_ROLES = ["router", "worker"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
export type AgentRef =
  | { readonly kind: "router" }
  | { readonly kind: "worker"; readonly ticketId: TicketId; readonly workerId: WorkerId };

export const WorkspaceKeySchema = unsafe<WorkspaceKey>(str({ pattern: WORKSPACE_KEY.source }));

export const ActorSchema = oneOf(["user", "router"]);
export type Actor = Static<typeof ActorSchema>;

const WORKER_TITLE_MAX_CHARS = 120;
export const WorkerTitleSchema = str({
  minLength: 1,
  maxLength: WORKER_TITLE_MAX_CHARS,
  pattern: "^.*\\S.*$",
  description: "Short Worker title shown on the board.",
});

const RevisionSchema = int({ minimum: 1 });

export const RouterQuestionStatusSchema = oneOf(["pending", "answered", "withdrawn"]);

export const RouterActivitySchema = oneOf(["idle", "running", "failed"]);
export type RouterActivity = Static<typeof RouterActivitySchema>;

export const BackgroundTaskStatusSchema = oneOf([
  "queued",
  "running",
  "stopping",
  "completed",
  "failed",
  "timed_out",
  "cancelled",
  "interrupted",
]);
export type BackgroundTaskStatus = Static<typeof BackgroundTaskStatusSchema>;

export const TaskShellSchema = oneOf(["bash", "powershell"]);
export type TaskShell = Static<typeof TaskShellSchema>;

export const TaskCancelReasonSchema = oneOf(["user", "tool", "abort", "shutdown"]);
export type TaskCancelReason = Static<typeof TaskCancelReasonSchema>;

export const TaskListStatusFilterSchema = oneOf(["all", "active", "finished"]);
export type TaskListStatusFilter = Static<typeof TaskListStatusFilterSchema>;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

export const ThinkingLevelSchema = oneOf(THINKING_LEVELS);
export type ThinkingLevel = Static<typeof ThinkingLevelSchema>;

export const ScanOrderSchema = oneOf(["ascending", "descending"]);
export type ScanOrder = Static<typeof ScanOrderSchema>;

export const TaskReadModeSchema = oneOf(["head", "tail"]);
export type TaskReadMode = Static<typeof TaskReadModeSchema>;

export const ModelChoiceSchema = obj({
  provider: str({ minLength: 1 }),
  modelId: str({ minLength: 1 }),
  thinkingLevel: opt(ThinkingLevelSchema),
});
export type ModelChoice = Static<typeof ModelChoiceSchema>;

export const WORKER_PROFILES = ["Quick", "Balanced", "Precise"] as const;
export const WorkerProfileSchema = oneOf(WORKER_PROFILES);
export type WorkerProfile = Static<typeof WorkerProfileSchema>;

export const WORKER_PROFILE_DESCRIPTIONS = {
  Quick: "Fast, lightweight model for simple, well-scoped tasks.",
  Balanced: "General-purpose model for everyday research, writing, and execution.",
  Precise: "High-capability model for complex reasoning and high-stakes work.",
} as const satisfies Record<WorkerProfile, string>;

function workerModels<T>(choice: Schema<T>) {
  return obj({
    Quick: opt(choice),
    Balanced: opt(choice),
    Precise: opt(choice),
  });
}

const WorkerModelsSchema = workerModels(ModelChoiceSchema);
export type WorkerModels = Static<typeof WorkerModelsSchema>;
const WorkerModelsPatchSchema = workerModels(nullable(ModelChoiceSchema));
export type WorkerModelsPatch = Static<typeof WorkerModelsPatchSchema>;

export function configuredWorkerProfiles(workers: WorkerModels | undefined) {
  return WORKER_PROFILES.flatMap((id) => {
    const model = workers?.[id];
    return model ? [{ id, model }] : [];
  });
}

export const ModelSlotsSchema = obj({
  router: opt(ModelChoiceSchema),
  workers: opt(WorkerModelsSchema),
});
export type ModelSlots = Static<typeof ModelSlotsSchema>;

export const ModelSlotsPatchSchema = obj({
  router: opt(nullable(ModelChoiceSchema)),
  workers: opt(nullable(WorkerModelsPatchSchema)),
});
export type ModelSlotsPatch = Static<typeof ModelSlotsPatchSchema>;

const UsageCostSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  total: num({ minimum: 0 }),
  totalFromProvider: opt(bool()),
});

const UsageMetricsSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  cacheWrite1h: opt(num({ minimum: 0 })),
  reasoning: opt(num({ minimum: 0 })),
  imageOutput: opt(num({ minimum: 0 })),
  totalTokens: num({ minimum: 0 }),
  cost: UsageCostSchema,
});

export const UsageStateSchema = obj({
  models: map(UsageMetricsSchema),
  tools: map(UsageMetricsSchema),
});
export type UsageStatePayload = Static<typeof UsageStateSchema>;

export const ToolsSettingsSchema = obj({
  router: opt(map(bool())),
  worker: opt(map(bool())),
});
export type ToolsSettings = Static<typeof ToolsSettingsSchema>;

export const TOGGLEABLE_TOOLS = [
  "read",
  "open",
  "write",
  "edit",
  "bash",
  "powershell",
  "codemode",
  "tasks",
  "ls",
  "find",
  "grep",
] as const;
export const DEFAULT_DISABLED_TOOLS = ["powershell", "ls", "find", "grep"] as const;

const disabledByDefault: ReadonlySet<string> = new Set(DEFAULT_DISABLED_TOOLS);
export function toolEnabled(role: AgentRole, name: string, policy?: ToolsSettings): boolean {
  return policy?.[role]?.[name] ?? !disabledByDefault.has(name);
}

const API_PROBLEM_FIELDS = {
  code: str({ minLength: 1 }),
  message: str({ minLength: 1 }),
  params: opt(map(union([str(), num()]))),
  detail: opt(str()),
};

export const TicketBlockerReasonSchema = oneOf([
  "running",
  "cleaning_up",
  "background_tasks",
  "queued_work",
  "undelivered_result",
  "unread_guidance",
]);
export type TicketBlockerReason = Static<typeof TicketBlockerReasonSchema>;

export const TicketBlockerSchema = obj({
  workerId: WorkerId.schema,
  title: str({ minLength: 1 }),
  reasons: arr(TicketBlockerReasonSchema, { minItems: 1 }),
});
export type TicketBlocker = Static<typeof TicketBlockerSchema>;

const ticketBlockerField = { blockers: opt(arr(TicketBlockerSchema)) };

export const ApiProblemSchema = obj({ ...API_PROBLEM_FIELDS, ...ticketBlockerField });
export type ApiProblem = Static<typeof ApiProblemSchema>;

export const ApiErrorSchema = obj({
  ...API_PROBLEM_FIELDS,
  ...ticketBlockerField,
  currentRevision: opt(RevisionSchema),
  current: opt(unknown()),
  others: opt(arr(ApiProblemSchema)),
});
export type ApiError = Static<typeof ApiErrorSchema>;

const ReadinessIssueSchema = obj({
  ...API_PROBLEM_FIELDS,
  area: oneOf(["workspace", "router_model", "worker_model", "auth", "engine"]),
  role: opt(oneOf(AGENT_ROLES)),
  provider: opt(str({ minLength: 1 })),
  projectId: opt(ProjectId.schema),
});
export type ReadinessIssue = Static<typeof ReadinessIssueSchema>;

export const ReadinessReportSchema = obj({
  ready: bool(),
  issues: arr(ReadinessIssueSchema),
});
export type ReadinessReport = Static<typeof ReadinessReportSchema>;

export const RunOutcomeSchema = oneOf(["replied", "failed", "stopped"]);
export type RunOutcome = Static<typeof RunOutcomeSchema>;

export const RunFailureSummarySchema = obj({
  reason: str({ minLength: 1 }),
  detail: opt(str()),
});
export type RunFailureSummary = Static<typeof RunFailureSummarySchema>;

export const HealthResponseSchema = obj({
  ok: lit(true),
  engineVersion: str({ minLength: 1 }),
  pid: opt(int({ minimum: 1 })),
});
export type HealthResponse = Static<typeof HealthResponseSchema>;

export const OkResponseSchema = obj({
  ok: lit(true),
});
export type OkResponse = Static<typeof OkResponseSchema>;

export const LiveFrameSchema = union([
  obj({ event: str(), data: unknown() }),
  obj({ status: int(), error: ApiErrorSchema }),
]);
export type LiveFrame = Static<typeof LiveFrameSchema>;

export const StreamEndEventSchema = obj({
  reason: oneOf(["ended", "aborted", "closed", "failed", "terminal", "completed"]),
  message: opt(str()),
});
export type StreamEndEvent = Static<typeof StreamEndEventSchema>;

export const StreamResetEventSchema = obj({
  reason: oneOf(["too_large"]),
  bytes: opt(int({ minimum: 0 })),
  limit: opt(int({ minimum: 0 })),
});
export type StreamResetEvent = Static<typeof StreamResetEventSchema>;

export function formatValidationErrors(errors: readonly ValidationError[]): string {
  return errors.map((err) => `${err.path || "<root>"}: ${err.message}`).join("; ");
}

export class SchemaValidationError extends Error {
  readonly errors: readonly ValidationError[];

  constructor(label: string, errors: readonly ValidationError[]) {
    super(`Invalid ${label}: ${formatValidationErrors(errors)}`);
    this.name = "SchemaValidationError";
    this.errors = errors;
  }
}

const validatorCache = new WeakMap<object, Validator<unknown>>();

function resolveValidator<T>(schemaOrValidator: Schema<T> | Validator<T>): Validator<T> {
  if (schemaOrValidator instanceof Validator) return schemaOrValidator;
  let cached = validatorCache.get(schemaOrValidator);
  if (cached === undefined) {
    cached = compile(schemaOrValidator);
    validatorCache.set(schemaOrValidator, cached);
  }
  return cached as Validator<T>;
}

export function validateWithSchema<S extends Schema>(
  schemaOrValidator: S,
  value: unknown,
): ParseResult<Static<S>>;
export function validateWithSchema<T>(
  schemaOrValidator: Validator<T>,
  value: unknown,
): ParseResult<T>;
export function validateWithSchema<T>(
  schemaOrValidator: Schema<T> | Validator<T>,
  value: unknown,
): ParseResult<T> {
  return resolveValidator(schemaOrValidator).validate(value);
}

export function parseWithSchema<S extends Schema>(
  schemaOrValidator: S,
  value: unknown,
  label?: string,
): Static<S>;
export function parseWithSchema<T>(
  schemaOrValidator: Validator<T>,
  value: unknown,
  label?: string,
): T;
export function parseWithSchema<T>(
  schemaOrValidator: Schema<T> | Validator<T>,
  value: unknown,
  label = "payload",
): T {
  const result = resolveValidator(schemaOrValidator).validate(value);
  if (!result.ok) throw new SchemaValidationError(label, result.errors);
  return result.value;
}
