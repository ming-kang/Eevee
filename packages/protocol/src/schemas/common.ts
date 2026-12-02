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
  type ValidationError,
  Validator,
} from "@earendil-works/pi-schema";

export const PROTOCOL_VERSION = 1;
export const API_PREFIX = "/api" as const;

export const ProjectIdSchema = str({ pattern: "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$" });
export type ProjectId = Static<typeof ProjectIdSchema>;

export const TICKET_ID_PATTERN = "ticket-[a-z0-9]{6}";
export const TICKET_ID_RE = /^ticket-[a-z0-9]{6}$/;

export const TicketIdSchema = str({ pattern: `^${TICKET_ID_PATTERN}$` });
export type TicketId = Static<typeof TicketIdSchema>;

export const TodoIdSchema = str({ pattern: "^todo-[a-z0-9]{6}$" });
export type TodoId = Static<typeof TodoIdSchema>;

export const InboxIdSchema = str({ pattern: "^inb-[1-9][0-9]*$" });
export type InboxId = Static<typeof InboxIdSchema>;

export const TicketStatusSchema = oneOf(["draft", "open", "done", "cancelled"]);
export type TicketStatus = Static<typeof TicketStatusSchema>;

export const TicketDisplayStatusSchema = oneOf([
  "draft",
  "active",
  "needs_you",
  "done",
  "cancelled",
]);
export type TicketDisplayStatus = Static<typeof TicketDisplayStatusSchema>;

export const TicketActivitySchema = oneOf(["queued", "running", "failed", "idle"]);
export type TicketActivity = Static<typeof TicketActivitySchema>;

export const TicketActionSchema = oneOf([
  "edit",
  "delete",
  "start",
  "send",
  "pause",
  "retry",
  "accept",
  "cancel",
  "fork",
]);
export type TicketAction = Static<typeof TicketActionSchema>;

export const TicketTodoStatusSchema = oneOf(["pending", "in_progress", "completed"]);
export type TicketTodoStatus = Static<typeof TicketTodoStatusSchema>;

export const TicketTodoItemSchema = obj({
  id: TodoIdSchema,
  content: str({ minLength: 1 }),
  status: TicketTodoStatusSchema,
});
export type TicketTodoItem = Static<typeof TicketTodoItemSchema>;

export const CreateTicketTodoItemSchema = obj({
  content: str({ minLength: 1 }),
  status: opt(TicketTodoStatusSchema),
});
export type CreateTicketTodoItem = Static<typeof CreateTicketTodoItemSchema>;

export const TicketTodoOpSchema = union([
  obj({
    op: lit("add"),
    content: str({ minLength: 1 }),
    status: opt(TicketTodoStatusSchema),
    index: opt(int({ minimum: 0 })),
  }),
  obj({
    op: lit("update"),
    id: TodoIdSchema,
    content: opt(str({ minLength: 1 })),
    status: opt(TicketTodoStatusSchema),
  }),
  obj({
    op: lit("remove"),
    id: TodoIdSchema,
  }),
  obj({
    op: lit("move"),
    id: TodoIdSchema,
    index: int({ minimum: 0 }),
  }),
]);
export type TicketTodoOp = Static<typeof TicketTodoOpSchema>;

export const InboxKindSchema = oneOf(["question", "review", "failure"]);
export type InboxKind = Static<typeof InboxKindSchema>;

export const InboxStatusSchema = oneOf(["pending", "answered", "dismissed", "expired"]);
export type InboxStatus = Static<typeof InboxStatusSchema>;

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

export const ModelSlotsOverrideSchema = obj({
  router: opt(ModelChoiceSchema),
  worker: opt(ModelChoiceSchema),
  dreamer: opt(ModelChoiceSchema),
});
export type ModelSlotsOverride = Static<typeof ModelSlotsOverrideSchema>;

export const ModelSlotsPatchSchema = obj({
  router: opt(nullable(ModelChoiceSchema)),
  worker: opt(nullable(ModelChoiceSchema)),
  dreamer: opt(nullable(ModelChoiceSchema)),
});
export type ModelSlotsPatch = Static<typeof ModelSlotsPatchSchema>;

export const UsageCostSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  total: num({ minimum: 0 }),
  totalFromProvider: opt(bool()),
});
export type UsageCostPayload = Static<typeof UsageCostSchema>;

export const UsageMetricsSchema = obj({
  input: num({ minimum: 0 }),
  output: num({ minimum: 0 }),
  cacheRead: num({ minimum: 0 }),
  cacheWrite: num({ minimum: 0 }),
  cacheWrite1h: opt(num({ minimum: 0 })),
  reasoning: opt(num({ minimum: 0 })),
  totalTokens: num({ minimum: 0 }),
  cost: UsageCostSchema,
});
export type UsageMetricsPayload = Static<typeof UsageMetricsSchema>;

export const UsageStateSchema = obj({
  models: map(UsageMetricsSchema),
  tools: map(UsageMetricsSchema),
});
export type UsageStatePayload = Static<typeof UsageStateSchema>;

export const CodemodeModeSchema = oneOf(["off", "on", "only"]);
export type CodemodeMode = Static<typeof CodemodeModeSchema>;

export const CodemodeSettingsSchema = obj({
  mode: opt(CodemodeModeSchema),
  inlineBudget: opt(int({ minimum: 0 })),
});
export type CodemodeSettings = Static<typeof CodemodeSettingsSchema>;

export const ToolsSettingsSchema = obj({
  router: opt(map(bool())),
  worker: opt(map(bool())),
  codemode: opt(CodemodeSettingsSchema),
});
export type ToolsSettings = Static<typeof ToolsSettingsSchema>;

export const ROUTER_TOGGLEABLE_TOOLS = ["read", "ls", "find", "grep", "tool_search"] as const;
export const WORKER_TOGGLEABLE_TOOLS = [
  "read",
  "write",
  "edit",
  "bash",
  "powershell",
  "tasks",
  "ls",
  "find",
  "grep",
  "tool_search",
] as const;
export const WORKER_DEFAULT_DISABLED_TOOLS = ["powershell", "ls", "find", "grep"] as const;

export const ApiErrorSchema = obj({
  code: str({ minLength: 1 }),
  message: str({ minLength: 1 }),
  retryable: opt(bool()),
  detail: opt(str()),
});
export type ApiError = Static<typeof ApiErrorSchema>;

export const ReadinessAreaSchema = oneOf([
  "workspace",
  "router_model",
  "worker_model",
  "auth",
  "engine",
]);
export type ReadinessArea = Static<typeof ReadinessAreaSchema>;

export const ReadinessIssueSchema = obj({
  code: str({ minLength: 1 }),
  message: str({ minLength: 1 }),
  area: ReadinessAreaSchema,
});
export type ReadinessIssue = Static<typeof ReadinessIssueSchema>;

export const ReadinessReportSchema = obj({
  ready: bool(),
  issues: arr(ReadinessIssueSchema),
});
export type ReadinessReport = Static<typeof ReadinessReportSchema>;

export const RunFailureSummarySchema = obj({
  reason: str({ minLength: 1 }),
  detail: opt(str()),
});
export type RunFailureSummary = Static<typeof RunFailureSummarySchema>;

export const HealthResponseSchema = obj({
  ok: lit(true),
  protocolVersion: int({ minimum: 1 }),
  engineVersion: str({ minLength: 1 }),
  pid: opt(int({ minimum: 1 })),
});
export type HealthResponse = Static<typeof HealthResponseSchema>;

export const OkResponseSchema = obj({
  ok: lit(true),
});
export type OkResponse = Static<typeof OkResponseSchema>;

export const StreamEndEventSchema = obj({
  reason: oneOf(["ended", "aborted", "closed", "failed", "terminal", "completed"]),
  message: opt(str()),
});
export type StreamEndEvent = Static<typeof StreamEndEventSchema>;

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
