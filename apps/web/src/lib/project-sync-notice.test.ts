import assert from "node:assert/strict";
import test from "node:test";
import {
  dismissNoticeIncident,
  initialNoticeIncident,
  LIST_TOAST_KEY,
  projectSyncNotices,
  STREAM_TOAST_KEY,
  syncNoticeIncident,
} from "./project-sync-notice.ts";

const t = {
  loadFailed: "无法加载项目",
  streamError: "实时同步已中断",
  streamImpact: "自动重连期间，项目列表与待答状态可能滞后，恢复连接后会自动刷新。",
};

test("transient stream disconnect produces no banner, persistent disconnect explains impact without closed jargon", () => {
  const transient = projectSyncNotices({
    listError: undefined,
    streamError: new Error("closed"),
    streamPersistent: false,
    inlineListError: false,
    t,
  });
  assert.equal(transient.list, null);
  assert.equal(transient.stream, null);

  for (const reason of ["closed", "Stream disconnected", "Cannot reach the Eevee Engine"]) {
    const persistent = projectSyncNotices({
      listError: undefined,
      streamError: new Error(reason),
      streamPersistent: true,
      inlineListError: false,
      t,
    });
    assert(persistent.stream);
    assert.equal(persistent.stream.title, t.streamError);
    assert(!persistent.stream.detail.includes("closed"), persistent.stream.detail);
    assert.equal(persistent.stream.detail, t.streamImpact, reason);
  }
});

test("specific stream failure keeps technical detail on a secondary line, not as main text", () => {
  const result = projectSyncNotices({
    listError: undefined,
    streamError: new Error("HTTP 502 upstream refused"),
    streamPersistent: true,
    inlineListError: false,
    t,
  });
  assert(result.stream);
  assert(result.stream.detail.startsWith(t.streamImpact));
  assert(result.stream.detail.includes("HTTP 502 upstream refused"));
});

test("list request failure and stream outage stay separate and clear independently", () => {
  assert.notEqual(LIST_TOAST_KEY, STREAM_TOAST_KEY);
  const listOnly = projectSyncNotices({
    listError: new Error("HTTP 500 db locked"),
    streamError: undefined,
    streamPersistent: false,
    inlineListError: false,
    t,
  });
  assert(listOnly.list);
  assert(listOnly.list.detail.includes("HTTP 500 db locked"));
  assert.equal(listOnly.stream, null);

  const both = projectSyncNotices({
    listError: new Error("HTTP 500 db locked"),
    streamError: new Error("Stream disconnected"),
    streamPersistent: true,
    inlineListError: false,
    t,
  });
  assert(both.list && both.stream, "both shown independently when both active");

  const inlineWelcome = projectSyncNotices({
    listError: new Error("HTTP 500 db locked"),
    streamError: undefined,
    streamPersistent: false,
    inlineListError: true,
    t,
  });
  assert.equal(inlineWelcome.list, null, "Welcome inline ErrorBanner avoids duplicate list toast");
});

test("stream incident stays quiet during grace, becomes persistent, ignores repeated errors and refreshes after dismiss, re-alerts after recovery", () => {
  let s = initialNoticeIncident;
  s = syncNoticeIncident(s, true, false);
  assert.equal(s.persistent, false);
  assert.equal(s.dismissed, false);

  s = syncNoticeIncident(s, true, true);
  assert.equal(s.persistent, true);

  const sameRef = syncNoticeIncident(s, true, true);
  assert.equal(
    sameRef,
    s,
    "repeated disconnected errors return identical state reference (no effect retrigger)",
  );

  s = dismissNoticeIncident(s);
  assert.equal(s.dismissed, true);
  const afterListRefreshSuccess = syncNoticeIncident(s, true, true);
  const afterListRefreshFailure = syncNoticeIncident(afterListRefreshSuccess, true, true);
  assert.equal(
    afterListRefreshFailure,
    s,
    "repeated errors after dismiss keep same dismissed reference",
  );

  s = syncNoticeIncident(s, false, false);
  assert.deepEqual(s, initialNoticeIncident, "real snapshot recovery resets incident");
  s = syncNoticeIncident(s, true, false);
  assert.equal(s.dismissed, false);
  s = syncNoticeIncident(s, true, true);
  assert.equal(s.persistent, true, "next independent outage alerts again after grace");
});

test("list incident dismissal only resets on absence transition", () => {
  let s = initialNoticeIncident;
  s = syncNoticeIncident(s, true, true);
  s = dismissNoticeIncident(s);
  assert.equal(s.dismissed, true);
  s = syncNoticeIncident(s, true, true);
  assert.equal(
    s.dismissed,
    true,
    "unrelated state updates while list error present do not re-open dismissed notice",
  );
  s = syncNoticeIncident(s, false, true);
  s = syncNoticeIncident(s, true, true);
  assert.equal(s.dismissed, false, "new list request failure after clear notifies again");
});
