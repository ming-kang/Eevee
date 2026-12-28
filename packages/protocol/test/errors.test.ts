import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createEeveeClient,
  EeveeApiError,
  EeveeConnectionError,
  isApiError,
} from "../src/client.ts";
import {
  API_ERROR_CODES,
  ApiErrorSchema,
  apiErrorParamNames,
  apiErrorStatus,
  CodedError,
  isApiErrorCode,
  ProjectId,
  parseWithSchema,
} from "../src/index.ts";
import { serveFrames } from "./fake-web-socket.ts";

const project = ProjectId.parse("p-f47ac10b-58cc-4372-a567-000000000001");

function clientWith(fetch: typeof globalThis.fetch) {
  return createEeveeClient({ baseUrl: "http://127.0.0.1:4173", fetch });
}

test("every error code has an HTTP error status and distinct parameters", () => {
  for (const code of API_ERROR_CODES) {
    assert.ok(isApiErrorCode(code));
    const status = apiErrorStatus(code);
    assert.ok(status >= 400 && status < 600, code);
    const names = apiErrorParamNames(code);
    assert.equal(new Set(names).size, names.length, code);
  }
  assert.equal(isApiErrorCode("toString"), false);
});

test("a coded error serializes only what it carries and takes its status from the code", () => {
  const error = new CodedError("directory_exists", "Folder exists: notes", {
    params: { name: "notes" },
  });
  assert.equal(error.status, 409);
  assert.deepEqual(parseWithSchema(ApiErrorSchema, error.toApiError()), {
    code: "directory_exists",
    message: "Folder exists: notes",
    params: { name: "notes" },
  });
  assert.deepEqual(new CodedError("router_busy", "Busy").toProblem(), {
    code: "router_busy",
    message: "Busy",
  });
});

test("clients narrow API errors by code and keep unknown codes readable", async () => {
  const body = new CodedError("workspace_missing", "No such directory: /a", {
    params: { path: "/a" },
    others: [
      new CodedError("workspace_missing", "No such directory: /b", { params: { path: "/b" } }),
    ],
  });
  await assert.rejects(
    clientWith(async () => Response.json(body.toApiError(), { status: body.status })).getProject(
      project,
    ),
    (error) => {
      assert.ok(isApiError(error, "workspace_missing", "workspace_unreadable"));
      assert.equal(error.error.params.path, "/a");
      assert.equal(error.error.others?.[0]?.params?.path, "/b");
      assert.equal(isApiError(error, "project_not_found"), false);
      return true;
    },
  );
  await assert.rejects(
    clientWith(async () =>
      Response.json({ code: "from_the_future", message: "New rule" }, { status: 409 }),
    ).getProject(project),
    (error) =>
      error instanceof EeveeApiError &&
      error.error.code === "from_the_future" &&
      error.message === "New rule",
  );
});

test("an unreachable or interrupted Engine is a connection error, a cancelled request is not", async () => {
  const refused = clientWith(async () => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(refused.getProject(project), EeveeConnectionError);

  const interrupted = clientWith(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new TypeError("terminated"));
          },
        }),
      ),
  );
  await assert.rejects(interrupted.getProject(project), EeveeConnectionError);

  const aborted = clientWith(async () => {
    throw new DOMException("Aborted", "AbortError");
  });
  await assert.rejects(aborted.getProject(project), { name: "AbortError" });
});

test("a stream reports why it could not open, and stops quietly when cancelled", async (t) => {
  const missing = new CodedError("project_not_found", "Unknown project");
  const live = serveFrames(t, (url) =>
    url.endsWith("/events")
      ? [{ status: missing.status, error: missing.toApiError() }]
      : [{ event: "snapshot", data: { summaries: {} } }],
  );
  const client = createEeveeClient({ baseUrl: "http://127.0.0.1:4173" });
  await assert.rejects(
    client.streamProjectEvents(project).next(),
    (error) => isApiError(error, "project_not_found") && error.status === 404,
  );

  const cancelled = new AbortController();
  const summaries = client.streamProjectSummaries({ signal: cancelled.signal });
  assert.equal((await summaries.next()).value?.type, "snapshot");
  const next = summaries.next();
  cancelled.abort();
  assert.equal((await next).done, true);
  assert.equal(
    (await client.streamProjectSummaries({ signal: cancelled.signal }).next()).done,
    true,
  );
  assert.equal(live.openCount(), 0);
  assert.equal(live.opened.length, 2);
});

test("a stream that cannot connect is a connection error", async () => {
  const client = createEeveeClient({ baseUrl: "http://127.0.0.1:1" });
  await assert.rejects(client.streamProjectSummaries().next(), EeveeConnectionError);
});

test("project_data_unsupported is a known 422 error carrying its original detail", () => {
  const coded = new CodedError("project_data_unsupported", "Unsupported Ticket data format", {
    detail: "Ticket t-1 is missing revision",
  });
  assert.equal(isApiErrorCode("project_data_unsupported"), true);
  assert.equal(apiErrorStatus("project_data_unsupported"), 422);
  assert.deepEqual(parseWithSchema(ApiErrorSchema, coded.toApiError()), {
    code: "project_data_unsupported",
    message: "Unsupported Ticket data format",
    detail: "Ticket t-1 is missing revision",
  });
});
