import assert from "node:assert/strict";
import { test } from "node:test";
import { API_ERROR_CODES, type ApiErrorCode, apiErrorParamNames } from "@eevee/protocol";
import { EeveeApiError, EeveeConnectionError } from "@eevee/protocol/client";
import { directoryProblems } from "./directory-browser-core.ts";
import {
  API_ERROR_TEXT,
  describeApiProblem,
  ProblemError,
  problemDetail,
  problemText,
  toActionProblem,
  toProblem,
} from "./error-messages.ts";
import { checkFields, FieldErrors, fieldIssues } from "./form-errors.ts";
import { type Translate, translate } from "./i18n-core.ts";

const zh: Translate = (key, params) => translate("zh-CN", key, params);
const en: Translate = (key, params) => translate("en", key, params);

function apiError(error: ConstructorParameters<typeof EeveeApiError>[1], status = 400) {
  return new EeveeApiError(status, error);
}

test("every API error reads naturally in both languages and only uses the details it carries", () => {
  assert.equal("message_not_editable" in API_ERROR_TEXT, false);
  for (const code of API_ERROR_CODES) {
    const names = new Set<string>(apiErrorParamNames(code));
    for (const t of [en, zh]) {
      const text = t(API_ERROR_TEXT[code]);
      for (const [, name] of text.matchAll(/\{(\w+)\}/g))
        assert.ok(names.has(name ?? ""), `${code} has no "${name}"`);
    }
    assert.match(zh(API_ERROR_TEXT[code]), /[一-鿿]/, `${code} is not translated`);
  }
});

test("the server's own wording stays available as a detail, never as the message", () => {
  const known = describeApiProblem({
    code: "project_not_found",
    message: "Unknown project p-1234",
    params: {},
  });
  assert.equal(problemText(known, zh), "这个项目已不存在。");
  assert.equal(known.detail, undefined);

  const unknown = describeApiProblem({
    code: "from_the_future",
    message: "Flux low",
    detail: "7%",
  });
  assert.equal(problemText(unknown, en), "Eevee couldn’t complete this. Try again.");
  assert.equal(unknown.detail, "Flux low\n7%");

  const generic = describeApiProblem({
    code: "invalid_request",
    message: "limit must be positive",
  });
  assert.doesNotMatch(problemText(generic, en), /limit/);
  assert.equal(generic.detail, "limit must be positive");
});

test("losing the Engine says whether something was being changed", () => {
  const lost = new EeveeConnectionError();
  assert.equal(toProblem(lost).offline, true);
  assert.notEqual(toActionProblem(lost).text, toProblem(lost).text);
  assert.match(problemText(toActionProblem(lost), en), /may not have gone through/);
});

test("a busy Ticket keeps the Workers and reasons that block it", () => {
  const message = "Cannot close Ticket t-1: w-2 (queued input).";
  const problem = toActionProblem(apiError({ code: "ticket_busy", message }, 409));
  assert.equal(problemDetail(problem), message);
  assert.doesNotMatch(problemText(problem, en), /running/);
});

test("unsupported project ticket data explains preservation without suggesting a retry", () => {
  const detail =
    "Unsupported Ticket data format in Ticket t-1 (missing or invalid fields: revision). Preserve the original project files; this Eevee build only opens its current Ticket structure and does not migrate older or damaged records.";
  const problem = toProblem(
    apiError({ code: "project_data_unsupported", message: detail, detail }, 422),
  );
  assert.equal(problem.code, "project_data_unsupported");
  assert.equal(problem.offline, undefined);
  assert.doesNotMatch(problemText(problem, en), /try again|retry/i);
  assert.doesNotMatch(problemText(problem, zh), /重试/);
  assert.match(problemText(problem, en), /original data/);
  assert.match(problemText(problem, en), /migrat/);
  assert.match(problemText(problem, zh), /工单/);
  assert.match(problemText(problem, zh), /保留/);
  assert.match(problemText(problem, zh), /迁移/);
  assert.equal(problemDetail(problem), detail);
});

test("API errors land on the field that caused them", () => {
  const conflict = apiError(
    {
      code: "mcp_server_name_conflict",
      message: "conflict",
      params: { server: "a-b", other: "a_b" },
    },
    409,
  );
  const fields = fieldIssues(conflict, { mcp_server_name_conflict: "name" });
  assert.ok(fields?.name);
  assert.match(problemText(fields.name, en), /a_b/);
  assert.equal(fieldIssues(conflict, { provider_exists: "id" }), undefined);
  assert.equal(fieldIssues(new Error("bug"), { provider_exists: "id" }), undefined);
  assert.deepEqual(fieldIssues(new FieldErrors({ url: "Bad" }), {}), { url: "Bad" });
  assert.throws(
    () => checkFields({ name: { text: "“{name}” is empty.", params: { name: "a.txt" } } }),
    /“a\.txt” is empty\./,
  );
  assert.equal(new ProblemError({ text: "Enter an API key." }).message, "Enter an API key.");
});

test("each unusable project directory keeps its own explanation", () => {
  const problems = directoryProblems(
    apiError(
      {
        code: "workspace_missing",
        message: "missing",
        params: { path: "/a" },
        others: [{ code: "workspace_not_directory", message: "file", params: { path: "/b" } }],
      },
      422,
    ),
  );
  assert.deepEqual([...problems.keys()], ["/a", "/b"]);
  assert.match(problemText(problems.get("/b") ?? "", en), /^\/b is a file/);
  const code: ApiErrorCode = "invalid_request";
  assert.equal(directoryProblems(apiError({ code, message: "x" })).size, 0);
  assert.equal(directoryProblems(new Error("x")).size, 0);
});
