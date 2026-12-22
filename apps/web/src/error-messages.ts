import { type ApiErrorCode, type ApiProblem, isApiErrorCode } from "@eevee/protocol";
import { EeveeApiError, EeveeConnectionError } from "@eevee/protocol/client";
import { type LocaleKey, type Translate, translate } from "./i18n-core.ts";

export type Problem = {
  readonly text: LocaleKey;
  readonly params?: Readonly<Record<string, string | number>>;
  readonly detail?: string;
  readonly code?: string;
  readonly offline?: true;
};

export class ProblemError extends Error {
  readonly problem: Problem;

  constructor(problem: Problem, options?: ErrorOptions) {
    super(translate("en", problem.text, problem.params), options);
    this.name = "ProblemError";
    this.problem = problem;
  }
}

export const API_ERROR_TEXT: Record<ApiErrorCode, LocaleKey> = {
  invalid_request: "Eevee couldn’t understand this request. Reload the page and try again.",
  cross_origin: "Eevee doesn’t accept changes from this address. Run ev open to use the right one.",
  route_not_found: "This page doesn’t match the running version of Eevee. Reload it and try again.",
  method_not_allowed:
    "This page doesn’t match the running version of Eevee. Reload it and try again.",
  request_too_large: "This is too large to send. The limit is {limitMb} MB.",
  internal_error: "Something went wrong in Eevee. Try again.",
  engine_closed: "Eevee is shutting down. Start it again, then retry.",
  not_ready: "Eevee is still getting ready. Try again in a moment.",
  config_pending: "Earlier settings are still being applied. Try again in a moment.",
  recovery_pending: "Eevee is still restoring your projects. Try again in a moment.",
  recovery_failed: "Some projects could not be restored. Restart Eevee to try again.",
  project_not_found: "This project no longer exists. It may have been deleted in another window.",
  project_closed: "This project is being closed. Try again in a moment.",
  workspace_missing: "Can’t find {path}. It may have been moved or deleted.",
  workspace_not_directory: "{path} is a file. Choose a directory.",
  workspace_unreadable: "Eevee can’t read {path}. Check its permissions.",
  directory_name_invalid:
    'This name can’t be used. Avoid < > : " / \\ | ? *, a period at the end, and names Windows reserves, such as CON.',
  directory_exists: "“{name}” already exists here. Choose another name.",
  directory_unavailable: "Can’t open {path}. Choose another directory.",
  directory_create_failed:
    "Can’t create a folder in {path}. Check its permissions or choose another directory.",
  workspace_not_found: "This project no longer uses that directory. Reload the page.",
  file_not_found: "{path} is no longer here. It may have been moved, renamed or deleted.",
  file_conflict: "{path} changed on disk. Reload it before saving.",
  not_a_file: "{path} is not a file.",
  path_outside_workspace: "{path} is outside this project’s directories, so Eevee won’t open it.",
  update_check_failed:
    "Couldn’t reach the npm registry. Check the network or proxy, then try again.",
  native_open_failed:
    "The system couldn’t open it. Check that an app is set for this type of file.",
  message_empty: "Write something or attach a file first.",
  too_many_attachments: "Attach up to {limit} files.",
  attachment_invalid: "“{name}” couldn’t be read. Attach it again.",
  attachment_too_large: "“{name}” is too large. The limit is {limitMb} MB per file.",
  skill_disabled: "These skills are turned off: {skills}. Turn them on in Settings.",
  images_unsupported: "The Router model can’t read images. Remove them or choose another model.",
  idempotency_mismatch: "This message was already sent with different content. Edit it, then send.",
  router_busy: "The Router is replying. Wait for it to finish or stop it first.",
  nothing_to_regenerate: "There is no reply to regenerate yet.",
  message_not_editable: "This message can no longer be edited. Send a new one instead.",
  revision_conflict: "This changed while you were looking at it. Check the latest and try again.",
  ticket_not_found: "This ticket no longer exists.",
  ticket_busy: "This ticket still has work running. Stop it first.",
  ticket_completed: "This ticket is already done, so there is nothing to stop.",
  worker_not_running: "This Worker has already finished.",
  question_not_found: "This question no longer exists.",
  question_closed: "This question was already answered or withdrawn.",
  task_not_found: "This background task no longer exists.",
  task_not_running: "This background task has already ended.",
  log_unavailable: "The output of this background task is no longer kept.",
  model_unconfigured: "No model is set for the {role}. Choose one in Settings.",
  model_provider_missing:
    "The {role} model uses the provider “{provider}”, which was removed. Choose another model in Settings.",
  model_unavailable:
    "“{model}” from {provider} is no longer available for the {role}. Choose another model in Settings.",
  provider_unauthenticated:
    "{provider} needs an API key or sign-in before the {role} can use “{model}”.",
  invalid_proxy: "Enter an http:// or https:// proxy URL without a path.",
  models_config_invalid: "The provider configuration has errors, so nothing was changed.",
  provider_not_found: "The provider “{provider}” no longer exists.",
  provider_exists: "Provider ID is already in use.",
  provider_credentials_unresolved:
    "A key or header points to an environment variable that isn’t set. Set it, or enter the value here.",
  provider_refresh_failed: "Couldn’t refresh the models from {provider}. Try again later.",
  base_url_required: "Base URL is required.",
  base_url_invalid: "Enter a valid base URL.",
  api_key_required: "Enter an API key.",
  model_not_found: "The model “{model}” no longer exists.",
  model_exists: "This provider already has a model with this ID.",
  auth_unsupported: "“{provider}” doesn’t support this way of signing in.",
  auth_in_progress: "A sign-in to “{provider}” is already open. Finish or cancel it first.",
  login_cancelled: "Login cancelled",
  login_failed: "Sign-in failed. Try again.",
  login_session_ended: "This sign-in has ended. Start again.",
  probe_unauthorized: "The provider rejected the API key (HTTP {status}). Check the key.",
  probe_not_found: "Nothing was found at {url}. Check the base URL and API type.",
  probe_http_error: "The provider returned an error (HTTP {status}). Try again later.",
  probe_unreachable: "Can’t reach {url}. Check the base URL, your network and proxy.",
  probe_timeout: "The provider didn’t respond within {seconds} seconds. Try again later.",
  probe_response_invalid: "{url} didn’t return a list of models. Check the base URL and API type.",
  mcp_config_invalid: "Invalid MCP server configuration.",
  mcp_server_not_found: "The MCP server “{server}” no longer exists.",
  mcp_server_disabled: "“{server}” is turned off. Turn it on first.",
  mcp_server_name_invalid: "Use only letters, digits, hyphens and underscores.",
  mcp_server_name_conflict: "This name is too close to “{other}”. Choose another name.",
  mcp_login_failed: "Couldn’t sign in to “{server}”. Check its sign-in settings and try again.",
};

const DETAILS_IN_MESSAGE: ReadonlySet<string> = new Set([
  "invalid_request",
  "cross_origin",
  "internal_error",
] satisfies ApiErrorCode[]);

const OFFLINE: Problem = { text: "Can’t reach Eevee.", offline: true };

export function describeApiProblem({ code, message, params, detail }: ApiProblem): Problem {
  const known = isApiErrorCode(code);
  const technical =
    known && !DETAILS_IN_MESSAGE.has(code)
      ? detail
      : [message, detail !== undefined && !message.includes(detail) && detail]
          .filter(Boolean)
          .join("\n");
  return {
    text: known ? API_ERROR_TEXT[code] : "Eevee couldn’t complete this. Try again.",
    code,
    ...(params && { params }),
    ...(technical && { detail: technical }),
  };
}

export function toProblem(error: unknown): Problem {
  if (error instanceof ProblemError) return error.problem;
  if (error instanceof EeveeConnectionError) return OFFLINE;
  if (error instanceof EeveeApiError) return describeApiProblem(error.error);
  return {
    text: "Something went wrong on this page. Reload it and try again.",
    detail: error instanceof Error ? error.message : String(error),
  };
}

export function toActionProblem(error: unknown): Problem {
  const problem = toProblem(error);
  return problem.offline
    ? {
        ...problem,
        text: "Eevee didn’t respond, so this may not have gone through. Check it once Eevee is back.",
      }
    : problem;
}

export function problemText(problem: string | Problem, t: Translate): string {
  return typeof problem === "string" ? problem : t(problem.text, problem.params);
}

export function problemDetail(problem: string | Problem): string | undefined {
  return typeof problem === "string" ? undefined : problem.detail;
}
