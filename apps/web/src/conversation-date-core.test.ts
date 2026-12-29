import assert from "node:assert/strict";
import { test } from "node:test";
import { EeveeApiError, EeveeConnectionError } from "@eevee/protocol/client";
import { calendarFailure } from "./conversation-date-core.ts";
import { translate } from "./i18n-core.ts";

test("a missing calendar endpoint asks for a safe Engine restart instead of offering retry", () => {
  for (const [status, code] of [
    [404, "route_not_found"],
    [405, "method_not_allowed"],
  ] as const) {
    const failure = calendarFailure(
      new EeveeApiError(status, { code, message: "Route not found" }),
    );
    assert.equal(failure.retry, false);
    assert.match(translate("en", failure.text), /tasks.*restart.*Engine.*reload/i);
    assert.match(translate("zh-CN", failure.text), /任务.*重启 Engine.*刷新/);
  }
});

test("temporary calendar failures allow retry without exposing transport or Engine details", () => {
  for (const cause of [
    new EeveeConnectionError(),
    new EeveeApiError(500, {
      code: "internal_error",
      message: "private server log",
      detail: "/private/path",
    }),
    new Error("private local path"),
  ]) {
    const failure = calendarFailure(cause);
    assert.equal(failure.retry, true);
    for (const locale of ["en", "zh-CN"] as const) {
      assert.doesNotMatch(translate(locale, failure.text), /private|restart|重启/);
    }
  }
});
