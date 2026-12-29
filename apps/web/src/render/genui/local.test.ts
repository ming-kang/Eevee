import assert from "node:assert/strict";
import test from "node:test";
import { compile, createStateStore, viewElements, viewMarkdown } from "@eevee/genui";
import { TicketId } from "@eevee/protocol";
import { renderLocal, ticketView } from "./local.ts";
import { GenuiPreference } from "./preference.ts";

test("local GenUI state survives re-evaluation, while a host action is refused atomically", () => {
  const program = compile(`const [n, setN] = useState(1)
    <Text>Count {n}</Text>
    <Button onClick={()=>setN(n+1)}>Add</Button>
    <Button onClick={()=>{setN(9); eevee.copy("not allowed")}}>Copy</Button>`);
  const state = createStateStore();
  let denied = 0;
  const read = () => renderLocal(program, state, undefined, "en", () => denied++, assert.fail);
  const initial = read();
  assert.equal(initial.shown, "whole");
  const actions = viewElements(initial.tree)
    .filter((node) => node.tag === "Button")
    .map((node) => node.props.onClick);
  const [add, copy] = actions;
  assert.ok(typeof add === "function" && typeof copy === "function");
  add();
  assert.equal(viewMarkdown(read().tree), "Count 2");
  copy();
  assert.equal(denied, 1);
  assert.equal(viewMarkdown(read().tree), "Count 2");
});

test("GenUI ticket projection is scoped to the current project snapshot", () => {
  const program = compile('const t = useTicket("t-1")\n<Text>{t.title} · {t.status}</Text>');
  const rendered = renderLocal(
    program,
    createStateStore(),
    {
      tickets: [
        {
          id: TicketId.from(1),
          title: "Review",
          revision: 1,
          createdAt: 1,
          updatedAt: 1,
          contentUpdatedAt: 1,
          todoProgress: { completed: 1, total: 1 },
          activeTasks: 0,
          failedTasks: 0,
        },
      ],
      questions: [],
      reconnects: 0,
      connection: "open",
    },
    "en",
    assert.fail,
    assert.fail,
  );
  assert.equal(viewMarkdown(rendered.tree), "Review · open");
});

test("historical reads are requested only outside the live window, and failed reads settle", () => {
  const snapshot = {
    seq: 2,
    reconnects: 0,
    connection: "open" as const,
    tickets: [],
    questions: [],
    history: { tickets: 5 },
  };
  const ticket = {
    id: TicketId.from(2),
    title: "Earlier",
    revision: 1,
    updatedAt: 1,
    createdAt: 1,
    contentUpdatedAt: 1,
    activeTasks: 0,
    failedTasks: 0,
    todoProgress: { completed: 0, total: 0 },
  };
  assert.equal(ticketView(snapshot, "t-2", () => undefined).state, "loading");
  assert.equal(ticketView(snapshot, "t-2", () => null).state, "missing");
  assert.equal(ticketView(snapshot, "t-2", () => ticket).title, "Earlier");
  assert.equal(ticketView({ ...snapshot, tickets: [ticket] }, "t-2", assert.fail).state, "ready");
  assert.equal(ticketView({ ...snapshot, removed: true }, "t-2", assert.fail).state, "missing");
});

test("saving a preference supersedes an earlier settings request and informs all mounted fences", async () => {
  const pending = Promise.withResolvers<{ genui: boolean }>();
  const preference = new GenuiPreference({ getSettings: () => pending.promise });
  const seen: boolean[] = [];
  const release = preference.subscribe(() => seen.push(preference.getSnapshot().enabled));
  preference.update(false);
  pending.resolve({ genui: true });
  await pending.promise;
  assert.equal(preference.getSnapshot().enabled, false);
  preference.update(true);
  assert.deepEqual(seen, [false, true]);
  release();
});

test("pending imports re-read the Engine without overwriting newer confirmed saves", async () => {
  const value = Promise.withResolvers<{ genui: boolean }>();
  const preference = new GenuiPreference({ getSettings: () => value.promise });
  preference.update(true);
  const waiting = preference.refresh();
  preference.update(false);
  value.resolve({ genui: true });
  await waiting;
  assert.equal(preference.getSnapshot().enabled, false);
  await preference.refresh();
  assert.equal(preference.getSnapshot().enabled, true);
});

test("GenUI settings are fetched once for simultaneously mounted fences, and disabled remains disabled", async () => {
  let requests = 0;
  const preference = new GenuiPreference({
    getSettings: async () => {
      requests++;
      return { genui: false };
    },
  });
  const stop = Array.from({ length: 50 }, () => preference.subscribe(() => {}));
  assert.equal(preference.getSnapshot().enabled, true);
  await Promise.resolve();
  assert.equal(preference.getSnapshot().enabled, false);
  for (const finish of stop) finish();
  preference.subscribe(() => {})();
  assert.equal(requests, 1);
});
