import type { ApiError, ApiProblem } from "./schemas/common.ts";

const API_ERRORS = {
  invalid_request: [400],
  cross_origin: [403],
  route_not_found: [404],
  method_not_allowed: [405],
  request_too_large: [413, "limitMb"],
  internal_error: [500],
  engine_closed: [503],
  not_ready: [503],
  config_pending: [503],

  project_not_found: [404],
  project_closed: [503],
  project_files_present: [409, "path"],
  project_data_unsupported: [422],
  workspace_missing: [422, "path"],
  workspace_not_directory: [422, "path"],
  workspace_unreadable: [422, "path"],

  directory_name_invalid: [400, "name"],
  directory_exists: [409, "name"],
  directory_unavailable: [400, "path"],
  directory_create_failed: [400, "path"],

  workspace_not_found: [404],
  file_not_found: [404, "path"],
  file_conflict: [409, "path"],
  not_a_file: [400, "path"],
  path_outside_workspace: [400, "path"],
  native_open_failed: [502],
  update_check_failed: [502],

  message_empty: [400],
  attachment_invalid: [400, "name"],
  asset_storage_full: [507],
  asset_storage_busy: [409],
  attachment_too_large: [413, "name", "limitMb"],
  skill_disabled: [400, "skills"],
  images_unsupported: [400],
  idempotency_mismatch: [422],
  router_busy: [409],
  nothing_to_retry: [409],

  revision_conflict: [409],
  ticket_not_found: [404],
  ticket_busy: [409],
  ticket_completed: [409],
  worker_not_running: [409],
  question_not_found: [404],
  question_closed: [409],
  task_not_found: [404],
  task_not_running: [409],
  log_unavailable: [410],

  model_unconfigured: [412, "role"],
  model_provider_missing: [412, "role", "provider"],
  model_unavailable: [412, "role", "provider", "model"],
  provider_unauthenticated: [412, "role", "provider", "model"],

  invalid_proxy: [400],
  models_config_invalid: [400],
  provider_not_found: [404, "provider"],
  provider_exists: [409, "provider"],
  provider_credentials_unresolved: [412],
  provider_refresh_failed: [502, "provider"],
  base_url_required: [400],
  base_url_invalid: [400],
  api_key_required: [400],
  model_not_found: [404, "model"],
  model_exists: [409, "model"],
  auth_unsupported: [400, "provider"],
  auth_in_progress: [409, "provider"],
  login_cancelled: [409],
  login_failed: [502],
  login_session_ended: [410],

  probe_unauthorized: [502, "status"],
  probe_not_found: [502, "url"],
  probe_http_error: [502, "status"],
  probe_unreachable: [502, "url"],
  probe_timeout: [504, "seconds"],
  probe_response_invalid: [502, "url"],

  mcp_config_invalid: [400],
  mcp_server_not_found: [404, "server"],
  mcp_server_disabled: [409, "server"],
  mcp_server_name_invalid: [400, "server"],
  mcp_server_name_conflict: [409, "server", "other"],
  mcp_login_failed: [502, "server"],
} as const satisfies Record<string, readonly [status: number, ...params: string[]]>;

export type ApiErrorCode = keyof typeof API_ERRORS;

type ParamName<C extends ApiErrorCode> = (typeof API_ERRORS)[C] extends readonly [
  number,
  ...infer Names extends string[],
]
  ? Names[number]
  : never;

export type ApiErrorParams<C extends ApiErrorCode = ApiErrorCode> = {
  readonly [Name in ParamName<C>]: string | number;
};

export const API_ERROR_CODES = Object.keys(API_ERRORS) as readonly ApiErrorCode[];

export function isApiErrorCode(code: string): code is ApiErrorCode {
  return Object.hasOwn(API_ERRORS, code);
}

export function apiErrorStatus(code: ApiErrorCode): number {
  return API_ERRORS[code][0];
}

export function apiErrorParamNames(code: ApiErrorCode): readonly string[] {
  return API_ERRORS[code].slice(1) as unknown as string[];
}

type CodedErrorOptions = Pick<ApiError, "detail" | "currentRevision" | "current" | "blockers"> & {
  readonly others?: readonly CodedError[];
};

type CodedErrorArgs<C extends ApiErrorCode> = [ParamName<C>] extends [never]
  ? [options?: CodedErrorOptions]
  : [options: CodedErrorOptions & { readonly params: ApiErrorParams<C> }];

export class CodedError<C extends ApiErrorCode = ApiErrorCode> extends Error {
  readonly code: C;
  readonly #options: CodedErrorOptions & Pick<ApiError, "params">;

  constructor(code: C, message: string, ...[options]: CodedErrorArgs<C>) {
    super(message);
    this.name = "CodedError";
    this.code = code;
    this.#options = options ?? {};
  }

  get status(): number {
    return apiErrorStatus(this.code);
  }

  get params(): ApiError["params"] {
    return this.#options.params;
  }

  get detail(): string | undefined {
    return this.#options.detail;
  }

  get currentRevision(): number | undefined {
    return this.#options.currentRevision;
  }

  get current(): unknown {
    return this.#options.current;
  }

  toProblem(): ApiProblem {
    const { params, detail, blockers } = this.#options;
    return {
      code: this.code,
      message: this.message,
      ...(params !== undefined && { params }),
      ...(detail !== undefined && { detail }),
      ...(blockers !== undefined && { blockers }),
    };
  }

  toApiError(): ApiError {
    const { currentRevision, current, others } = this.#options;
    return {
      ...this.toProblem(),
      ...(currentRevision !== undefined && { currentRevision }),
      ...(current !== undefined && { current }),
      ...(others?.length && { others: others.map((other) => other.toProblem()) }),
    };
  }
}
