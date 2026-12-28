import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { type TicketBlocker, type TicketBlockerReason, WorkerId } from "@eevee/protocol";
import { EeveeApiError } from "@eevee/protocol/client";
import {
  problemDetail,
  problemText,
  ticketBlockerViews,
  toActionProblem,
} from "./error-messages.ts";
import { type LocaleKey, translate, zhCN } from "./i18n-core.ts";

const en = (key: LocaleKey) => translate("en", key);
const zh = (key: LocaleKey) => translate("zh-CN", key);

const blockers: TicketBlocker[] = [
  {
    workerId: WorkerId.from(7),
    title: "Runner",
    reasons: ["running", "queued_work"],
  },
  {
    workerId: WorkerId.from(8),
    title: "Cleaner",
    reasons: ["cleaning_up", "background_tasks", "undelivered_result", "unread_guidance"],
  },
];

test("ticketBlockerViews localizes every blocker reason and action for both languages", () => {
  const problem = toActionProblem(
    new EeveeApiError(409, {
      code: "ticket_busy",
      message: "Cannot close Ticket t-1: w-7 (running, queued work).",
      blockers,
    }),
  );
  assert.equal(problemDetail(problem), "Cannot close Ticket t-1: w-7 (running, queued work).");

  for (const t of [en, zh]) {
    const views = ticketBlockerViews(problem, t);
    assert.equal(views.length, 2);
    assert.match(views[0]?.label ?? "", /w-7/);
    assert.match(views[0]?.label ?? "", /Runner/);
    assert.equal(views[0]?.items.length, 2);
    assert.equal(views[1]?.items.length, 4);
    for (const view of views) {
      for (const item of view.items) assert.ok(item.length > 10);
    }
  }

  const zhViews = ticketBlockerViews(problem, zh);
  for (const item of zhViews.flatMap((view) => view.items)) {
    assert.match(item, /[一-鿿]/);
  }
  assert.notDeepEqual(
    ticketBlockerViews(problem, zh).flatMap((view) => view.items),
    ticketBlockerViews(problem, en).flatMap((view) => view.items),
  );
});

test("all six reason codes have translations and generic ticket_busy still renders cleanly", () => {
  const reasons: TicketBlockerReason[] = [
    "running",
    "cleaning_up",
    "background_tasks",
    "queued_work",
    "undelivered_result",
    "unread_guidance",
  ];
  const problem = toActionProblem(
    new EeveeApiError(409, {
      code: "ticket_busy",
      message: "busy",
      blockers: [{ workerId: WorkerId.from(1), title: "W", reasons }],
    }),
  );
  assert.equal(ticketBlockerViews(problem, en)[0]?.items.length, 6);
  assert.equal(ticketBlockerViews(problem, zh)[0]?.items.length, 6);

  const legacy = toActionProblem(
    new EeveeApiError(409, { code: "ticket_busy", message: "Ticket closed" }),
  );
  assert.deepEqual(ticketBlockerViews(legacy, en), []);
  for (const text of [problemText(legacy, en), problemText(legacy, zh)]) {
    assert.ok(text.length > 0);
    assert.doesNotMatch(text, /[:：]|below|下面/);
  }
  assert.match(problemText(problem, zh), /：$/);
  for (const item of [
    ...(ticketBlockerViews(problem, zh)[0]?.items ?? []),
    ...(ticketBlockerViews(problem, en)[0]?.items ?? []),
  ]) {
    assert.doesNotMatch(item, /下方|from the list below/);
  }
});

test("ErrorLine renders structured blockers directly inside role=alert before collapsed details", () => {
  const ui = readFileSync(new URL("./ui.tsx", import.meta.url), "utf8");
  const alert = ui.match(/<div role="alert" className="error">([\s\S]*?)<\/div>/)?.[1] ?? "";
  assert.match(ui, /ticketBlockerViews\(message, t\)/);
  assert.ok(alert.indexOf("blockerViews.length") < alert.indexOf("<ProblemDetails"));
  assert.doesNotMatch(alert.slice(0, alert.indexOf("<ProblemDetails")), /<details/);

  const detail = readFileSync(new URL("./problem-details.tsx", import.meta.url), "utf8");
  assert.match(detail, /<details/);

  const detailKey =
    "You won’t be able to view this ticket or its Worker conversations in Eevee again. Disk history, attachments, and workspace files are not erased; ticket numbers are never reused.";
  assert.ok(detailKey in zhCN);
  assert.match(translate("zh-CN", detailKey), /无法在 Eevee.*会话/);
  assert.match(translate("zh-CN", detailKey), /磁盘.*保留/);
});
