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
  type ValidationError,
  Validator,
} from "@earendil-works/pi-schema";

import { ProjectId } from "../ids.ts";

export * from "../ids.ts";

export const PROTOCOL_VERSION = 2;
export const API_PREFIX = `/api/v${PROTOCOL_VERSION}` as const;

export const AGENT_ROLES = ["router", "worker"] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const ActorSchema = oneOf(["user", "router"]);
export type Actor = Static<typeof ActorSchema>;

const WORKER_TITLE_MAX_CHARS = 120;
export const WorkerTitleSchema = str({
  minLength: 1,
  maxLength: WORKER_TITLE_MAX_CHARS,
  pattern: "^.*\\S.*$",
  description: "Short Worker title shown on the board and report index.",
});

export const WORKER_HISTORIES = ["own", "ticket"] as const;
export const WorkerHistorySchema = oneOf(WORKER_HISTORIES);

export const EntryRefSchema = obj({
  conversationId: int({ minimum: 1 }),
  entryId: int({ minimum: 1 }),
});

const RevisionSchema = int({ minimum: 1 });

export const DeleteRequestSchema = obj({ expectedRevision: opt(RevisionSchema) });
export type DeleteRequest = Static<typeof DeleteRequestSchema>;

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

export const TaskCancelReasonSchema = oneOf(["user", "tool", "abort"]);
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

export const ModelSlotsSchema = obj({
  router: opt(ModelChoiceSchema),
  worker: opt(ModelChoiceSchema),
});
export type ModelSlots = Static<typeof ModelSlotsSchema>;

export const ModelSlotsPatchSchema = obj({
  router: opt(nullable(ModelChoiceSchema)),
  worker: opt(nullable(ModelChoiceSchema)),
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

const API_PROBLEM_FIELDS = {
  code: str({ minLength: 1 }),
  message: str({ minLength: 1 }),
  params: opt(map(union([str(), num()]))),
  detail: opt(str()),
};

export const ApiProblemSchema = obj(API_PROBLEM_FIELDS);
export type ApiProblem = Static<typeof ApiProblemSchema>;

export const ApiErrorSchema = obj({
  ...API_PROBLEM_FIELDS,
  currentRevision: opt(RevisionSchema),
  current: opt(unknown()),
  others: opt(arr(ApiProblemSchema)),
});
export type ApiError = Static<typeof ApiErrorSchema>;

const ReadinessAreaSchema = oneOf(["workspace", "router_model", "worker_model", "auth", "engine"]);
export type ReadinessArea = Static<typeof ReadinessAreaSchema>;

const ReadinessIssueSchema = obj({
  ...API_PROBLEM_FIELDS,
  area: ReadinessAreaSchema,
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

export const RunOutcomeSchema = oneOf(["review", "blocked", "failed", "stopped"]);
export type RunOutcome = Static<typeof RunOutcomeSchema>;

export const RunFailureSummarySchema = obj({
  reason: str({ minLength: 1 }),
  detail: opt(str()),
});
export type RunFailureSummary = Static<typeof RunFailureSummarySchema>;

export const HealthResponseSchema = obj({
  ok: lit(true),
  protocolVersion: lit(PROTOCOL_VERSION),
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
