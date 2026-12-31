import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import {
  type FauxProviderHandle,
  type FauxResponseFactory,
  fauxProvider,
  fauxToolCall,
  fauxAssistantMessage as reply,
  type SystemMessage,
} from "@earendil-works/pi-ai";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { GUIDE, readableMarkdown } from "@eevee/genui";
import { GENUI_CHECK_ENTRY_KIND } from "@eevee/protocol";
import { projectExchanges } from "../src/history/projection.ts";
import type { RouterHistoryIndex } from "../src/history/records.ts";
import { readTree } from "../src/history/tree.ts";
import {
  conversationEntries,
  messageText,
  openTestProject,
  systemEntries,
  waitFor,
} from "./project-fixture.ts";

const BAD = "Here:\n\n```genui\n<Text>ok</Text>\n\n<Gauge value={1} />\n```\n";
const GOOD = "Here:\n\n```genui\n<Card><Text>ok</Text></Card>\n```\n";
const NOTE = /^\[GenUI check\]/;

async function open(
  t: { after(fn: () => unknown): void },
  answers: (string | FauxResponseFactory)[],
  { faux, ...config }: { genui?: boolean; faux?: FauxProviderHandle } = {},
) {
  const requests: string[][] = [];
  const fixture = await openTestProject({
    config,
    ...(faux && { faux }),
    responses: answers.map(
      (answer): FauxResponseFactory =>
        (ctx, ...rest) => {
          requests.push(ctx.messages.filter(({ role }) => role !== "system").map(messageText));
          return typeof answer === "string" ? reply(answer) : answer(ctx, ...rest);
        },
    ),
  });
  t.after(() => fixture.close());
  const { router, root } = fixture.project;
  const send = async (...args: Parameters<typeof router.send>) => {
    await router.send(...args);
    await root.waitForIdle(context);
  };
  const retry = async () => {
    await router.retry();
    await root.waitForIdle(context);
  };
  const notes = async () =>
    (await conversationEntries(root)).filter(({ kind }) => kind === GENUI_CHECK_ENTRY_KIND);
  const prompts = async () =>
    (await root.context(context)).messages
      .filter(({ role }) => role !== "system")
      .map(messageText)
      .filter((text) => !text.startsWith("[Date:"));
  return { fixture, router, root, requests, send, retry, notes, prompts };
}

const guide = (ref: string) =>
  reply([fauxToolCall("open", { ref })], { stopReason: "toolUse" }) as never;

test("the Router reads the guide by address and learns what else there is", async (t) => {
  const { requests, send } = await open(t, [
    () => guide("eevee:guide/genui"),
    () => guide("eevee:guide/genui/charts"),
    () => guide("eevee:guide/genui/gauges"),
    "Done.",
  ]);
  await send("Show me a chart.");
  const seen = requests.map((texts) => texts.at(-1) ?? "");
  assert.equal(seen[1], GUIDE.main.trimEnd());
  assert.equal(seen[2], GUIDE.topics.charts.trimEnd());
  assert.match(
    seen[3] ?? "",
    /No such guide: eevee:guide\/genui\/gauges\. Available: .*genui\/mock/,
  );
});

test("the Router can go straight to the drawing guide and combine a handle with running text", async (t) => {
  const text =
    "Move the point.\n\n```genui\nconst [p, setP] = useState({x:50, y:40})\n" +
    '<Svg label="Position"><Svg.Handle x={p.x} y={p.y} label="P" onChange={setP} /></Svg>\n' +
    "<Text>Height {p.y}</Text>\n```";
  const { root, requests, send, notes } = await open(t, [
    () => guide("eevee:guide/genui/svg"),
    text,
    "Done.",
  ]);
  await send("Explain with a draggable point.");
  const system = (await systemEntries(root))[0]?.model?.[0] as SystemMessage;
  assert.match(system.sections?.guides ?? "", /eevee:guide\/genui\/svg/);
  assert.equal(requests[1]?.at(-1), GUIDE.topics.svg.trimEnd());
  await send("Thanks.");
  assert.equal((await notes()).length, 0);
  assert.ok(requests[2]?.includes(text));
});

test("turning GenUI off leaves no trace in the prompt, the guide or the checks", async (t) => {
  const sectionsOf = async (genui?: boolean) => {
    const opened = await open(t, [() => guide("eevee:guide/genui"), BAD, "Later."], {
      ...(genui === undefined ? {} : { genui }),
    });
    await opened.send("one");
    await opened.send("two");
    const system = (await systemEntries(opened.root))[0]?.model?.[0] as SystemMessage;
    return { ...opened, sections: system.sections ?? {} };
  };
  const on = await sectionsOf();
  const off = await sectionsOf(false);
  assert.match(on.sections.guides ?? "", /eevee:guide\/genui/);
  assert.equal((await on.notes()).length, 1);

  const { guides, ...rest } = on.sections;
  assert.ok(guides);
  assert.deepEqual(Object.keys(off.sections), Object.keys(rest));
  assert.doesNotMatch(JSON.stringify(off.sections), /genui/i);
  assert.match(off.requests[1]?.at(-1) ?? "", /turned off/);
  assert.equal((await off.notes()).length, 0);
});

test("the next message carries one note about a block that failed, without a run of its own", async (t) => {
  const { requests, send, notes } = await open(t, [BAD, "Second.", "Third."]);
  await send("one");
  assert.equal((await notes()).length, 0);
  await send("two");
  assert.equal(requests.length, 2);
  assert.match(
    requests[1]?.at(-2) ?? "",
    /^\[GenUI check\][^\n]*\n- eevee:m-\d+ block 1 \(partly shown\), line 3: <Gauge> does not exist/,
  );
  assert.equal(requests[1]?.at(-1), "two");
  await send("three");
  const [note, ...more] = await notes();
  assert.equal(more.length, 0);
  assert.ok(note);
  assert.deepEqual(note.data, { blocks: 1 });
  assert.deepEqual(projectExchanges(note), []);
});

test("the note says what became of a block that reads a field no Ticket has", async (t) => {
  const block = (view: string) =>
    `\`\`\`genui\nconst t = useTicket("t-1")\n${view}{t.owner && <Text>{t.owner}</Text>}\n\`\`\``;
  const reply = `${block("<Text>ok</Text>\n")}\n\n${block("")}`;
  const { requests, send } = await open(t, [reply, "Second."]);
  await send("one");
  await send("two");
  const note = requests[1]?.at(-2) ?? "";
  assert.match(
    note,
    /block 1 \(shown, but it reads something that doesn't exist\), line 3: A Ticket has no owner\. Available: state, /,
  );
  assert.match(
    note,
    /block 2 \(shown, but it reads something that doesn't exist\), line 2: A Ticket has no owner\./,
  );
});

test("a simulated selection is labeled in the next turn without sending a user action", async (t) => {
  const reply = [
    "```genui",
    "const [day, pick] = useState(null)",
    '<Chart title="Reports" type="bar" data={[{day:"Mon",count:9}]} x="day" y="count" selected={day} onSelect={pick} />',
    "{day && <Text>{day.count}</Text>}",
    "```",
    "",
    "```genui",
    "const [n, set] = useState(0)",
    '<Svg label="Map"><Svg.Region label="Pick" onSelect={() => set(1)}><Svg.Circle cx={20} cy={20} r={8}/></Svg.Region></Svg>',
    "{n === 1 && <Text>{n.missing}</Text>}",
    "```",
    "",
    "```genui",
    '<Steps label="Page" count={2} index={0} onChange={n => n.missing()} />',
    "```",
  ].join("\n");
  const { requests, send, notes } = await open(t, [reply, "Fixed."]);
  await send("Reports");
  assert.equal((await notes()).length, 0);
  await send("Help with selection");
  assert.equal(requests.length, 2);
  const note = requests[1]?.at(-2) ?? "";
  assert.match(note, /block 1 \(simulated Chart selection\), line 3: text has no count/);
  assert.match(note, /onSelect receives the x value/);
  assert.match(note, /rows\.find\(r => r\.day === selected\)/);
  assert.match(note, /row\.count/);
  assert.match(note, /selected\.day/);
  assert.match(note, /block 2 \(simulated Svg.Region selection\), line 3:/);
  assert.match(note, /block 3 \(simulated Steps change\), line 1:/);
  assert.doesNotMatch(note, /Mon/);
});

test("a failed turn keeps its GenUI note and earlier replies when retried", async (t) => {
  const { send, retry, notes, prompts } = await open(t, [
    BAD,
    () => reply("failed", { stopReason: "error", errorMessage: "fixture error" }),
    GOOD,
  ]);
  await send("one");
  await send("two");
  assert.equal((await notes()).length, 1);

  await retry();
  const seen = await prompts();
  assert.deepEqual(seen.slice(-5), ["one", BAD, seen[2], "two", GOOD]);
  assert.equal(seen.filter((text) => NOTE.test(text)).length, 1);
  assert.equal((await notes()).length, 1);
});

test("a withdrawn queued message stays withdrawn and each earlier reply is noted once", async (t) => {
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const { fixture, router, root, requests, send, notes } = await open(t, [
    BAD,
    async () => {
      started.resolve();
      await gate.promise;
      return reply(BAD);
    },
    "Last.",
  ]);
  await send("one");
  await router.send("two");
  await started.promise;
  await router.send("queued", { mode: "followUp" });
  const inbox = await fixture.project.harness.snapshot(InboxDoc, root.id, context);
  const queued = inbox?.items.find(({ mode }) => mode === "followUp");
  assert.ok(queued);
  await router.restoreInputs(queued.id);
  gate.resolve();
  await root.waitForIdle(context);
  assert.equal((await notes()).length, 1);

  await assert.rejects(router.retry(), { code: "nothing_to_retry" });
  await send("three");
  assert.equal(requests.at(-1)?.filter((text) => NOTE.test(text)).length, 2);
  assert.equal((await notes()).length, 2);
});

test("a stopped reply is checked up to the block it was writing", async (t) => {
  const unfinished = `\`\`\`genui\n<Card>\n${"  <Text>Still writing.</Text>\n".repeat(200)}`;
  const faux = fauxProvider({ models: [{ id: "faux-1" }], tokensPerSecond: 400 });
  const { fixture, router, root, notes } = await open(t, [`${BAD}\n${unfinished}`, "Next."], {
    faux,
  });
  await router.send("one");
  await waitFor(async () => {
    const live = await fixture.project.harness.snapshot(LiveDoc, root.id, context);
    return JSON.stringify(live?.generation?.message ?? "").includes("Still writing.");
  }, "the second block to begin");
  await router.restoreInputs();
  await root.waitForIdle(context);
  await router.send("two");
  const text = (await notes())[0]?.model?.map(messageText).join("") ?? "";
  assert.match(text, /block 1/);
  assert.doesNotMatch(text, /block 2/);
});

test("a block cut off at the output limit is to be written again as a whole", async (t) => {
  const { send, notes } = await open(t, [
    () => reply("```genui\n<Card>\n  <Te", { stopReason: "length" }),
    "Continued.",
    "Next.",
  ]);
  await send("one");
  await send("two");
  const text = (await notes())[0]?.model?.map(messageText).join("") ?? "";
  assert.match(
    text,
    /block 1 \(shown as source\): The block was cut off\. Write the whole block again/,
  );
  assert.doesNotMatch(text, /Expected|Unexpected/);
});

test("previews show what a block says instead of nothing", async (t) => {
  const block =
    '```genui\n<Card title="Cost"><Stat label="Total" value={12} unit="$" /></Card>\n```';
  const on = await open(t, [block]);
  await on.send("one");
  await waitFor(
    async () => (await on.fixture.project.snapshot()).router.lastReply === "Cost Total: $12",
    "the reply preview",
  );
  const off = await open(t, [`Text.\n\n${block}`], { genui: false });
  await off.send("one");
  await waitFor(
    async () => (await off.fixture.project.snapshot()).router.lastReply === "Text.",
    "the plain preview",
  );

  const entry = { entryId: 4, at: 1, source: "assistant", text: block } as const;
  const index = { tree: () => [[entry]] } as unknown as RouterHistoryIndex;
  const { rows } = readTree(index, {}, (text) => readableMarkdown(text));
  assert.equal(rows[0]?.preview, "**Cost**\n\nTotal: $12");
});
