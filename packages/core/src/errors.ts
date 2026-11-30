export type ProjectErrorCode =
  | "worker_not_found"
  | "worker_ambiguous"
  | "worker_closed"
  | "worker_queued"
  | "ticket_not_found"
  | "ticket_ambiguous"
  | "ticket_not_draft"
  | "ticket_already_closed"
  | "ticket_already_started"
  | "invalid_ticket"
  | "invalid_profile"
  | "invalid_model"
  | "invalid_message"
  | "question_not_found"
  | "question_closed"
  | "invalid_answer"
  | "task_not_found"
  | "task_ambiguous"
  | "task_not_running";

export class ProjectError extends Error {
  readonly code: ProjectErrorCode;

  constructor(code: ProjectErrorCode, message: string) {
    super(message);
    this.name = "ProjectError";
    this.code = code;
  }
}
