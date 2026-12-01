export type ProjectErrorCode =
  | "not_ready"
  | "invalid_action"
  | "revision_conflict"
  | "ticket_not_found"
  | "ticket_ambiguous"
  | "invalid_ticket"
  | "invalid_todo"
  | "invalid_profile"
  | "invalid_model"
  | "invalid_message"
  | "inbox_not_found"
  | "inbox_closed"
  | "invalid_answer"
  | "task_not_found"
  | "task_ambiguous"
  | "task_not_running"
  | "log_unavailable";

export type ProjectErrorOptions = {
  readonly retryable?: boolean;
  readonly detail?: string;
};

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;
  readonly retryable?: boolean;
  readonly detail?: string;

  constructor(code: ProjectErrorCode, message: string, options: ProjectErrorOptions = {}) {
    super(message);
    this.name = "ProjectError";
    this.code = code;
    if (options.retryable !== undefined) this.retryable = options.retryable;
    if (options.detail !== undefined) this.detail = options.detail;
  }
}
