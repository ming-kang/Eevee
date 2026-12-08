export type ProjectErrorCode =
  | "not_ready"
  | "invalid_action"
  | "note_not_found"
  | "note_ambiguous"
  | "ticket_not_found"
  | "worker_not_found"
  | "worker_busy"
  | "stale_assignment"
  | "invalid_profile"
  | "invalid_model"
  | "invalid_message"
  | "inbox_not_found"
  | "inbox_closed"
  | "invalid_answer"
  | "task_not_found"
  | "task_ambiguous"
  | "task_not_running"
  | "log_unavailable"
  | "revision_conflict"
  | "idempotency_mismatch";

export type ProjectErrorOptions = {
  readonly retryable?: boolean;
  readonly detail?: string;
  readonly currentRevision?: number;
  readonly current?: unknown;
};

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;
  readonly retryable?: boolean;
  readonly detail?: string;
  readonly currentRevision?: number;
  readonly current?: unknown;

  constructor(code: ProjectErrorCode, message: string, options: ProjectErrorOptions = {}) {
    super(message);
    this.name = "ProjectError";
    this.code = code;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    if (options.detail !== undefined) this.detail = options.detail;
    if (options.currentRevision !== undefined) this.currentRevision = options.currentRevision;
    if (options.current !== undefined) this.current = options.current;
  }
}
