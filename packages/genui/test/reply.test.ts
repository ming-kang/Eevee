import assert from "node:assert/strict";
import { test } from "node:test";
import {
  CATALOG,
  check,
  LIMITS,
  readableMarkdown,
  replyParts,
  replyProblems,
} from "../src/index.ts";

const fence = (code: string) => `\`\`\`genui\n${code}\n\`\`\``;
const good = fence("<Card><Text>Fine</Text></Card>");

test("repair notes point to the supported components for a chart, a drag point or a new line", () => {
  for (const [source, hint] of [
    ["<LineChart />", /Chart type="line".*eevee:guide\/genui\/charts/],
    ["<Draggable />", /Svg.Handle.*eevee:guide\/genui\/svg/],
    ["<br />", /<Text>/],
    ["<strong>Label</strong>", /<Text strong>/],
    ["<Note>Remember</Note>", /<Text muted>/],
    ["<Label>City</Label>", /label.*<Text>/i],
    ["useEffect(() => {}, [])", /derive.*const/i],
    ["const x = new Date()", /dates as text.*inTimeZone/],
    ["<Text>{Date.now()}</Text>", /dates as text.*inTimeZone/],
  ] as const) {
    const [problem] = replyProblems(fence(source));
    assert.match(problem?.message ?? "", hint, source);
  }
});

test("mistaken drawing props suggest a complete shape instead of three separate repairs", () => {
  const region =
    '<Svg.Region label="Room" x={10} y={5} width={60} height={40} fill="blue" onClick={()=>{}}/>';
  const notes = (mark: string) => replyProblems(fence(`<Svg label="Map">\n${mark}\n</Svg>`));
  const problems = notes(region);
  assert.match(problems[0]?.message ?? "", /Svg.Region.*onSelect.*Svg.Rect.*width/);
  assert.equal(problems.filter((p) => p.message.includes("Svg.Rect")).length, 1);
  assert.equal(problems[0]?.line, 2);
  assert.match(notes('<Svg.Text x={1} y={1} text="A" />')[0]?.message ?? "", />Label<\/Svg.Text>/);
  assert.match(
    notes('<Svg.Handle x={1} y={1} label="A" onDrag={()=>{}} />')[0]?.message ?? "",
    /onChange.*x, y/,
  );
});

test("repair notes for a drawing name its parts before diagnosing unrelated text props", () => {
  const source = [
    '<Svg label="Room">',
    '  <Svg.Region label="East" onSelect={() => {}}>',
    "    <Svg.Rectangle x={20} y={20} width={80} height={50} />",
    "    <Text x={30} y={52}>East</Text>",
    "  </Svg.Region>",
    "</Svg>",
  ].join("\n");
  const problems = replyProblems(fence(source));
  assert.ok(problems.some(({ line, message }) => line === 3 && message.includes("<Svg.Rect>")));
  assert.ok(problems.some(({ line, message }) => line === 4 && message.includes("<Svg.Text>")));
  assert.ok(problems.every(({ message }) => !message.includes("Available: Card")));
  const fixed = source.replace("Rectangle", "Rect").replaceAll("Text", "Svg.Text");
  assert.deepEqual(replyProblems(fence(fixed)), []);
});

test("chart repairs explain how to show details when two points have the same x", () => {
  const code = `const [home,pick] = useState(null)
<Chart type="scatter" title="Rent" x="min" y="amount" selected={home} onSelect={pick}
  data={[{name:"Hill",min:20,amount:12},{name:"Lake",min:20,amount:14}]}
  tooltip={row => row.name} />`;
  const problems = replyProblems(fence(code));
  assert.ok(problems.some(({ message }) => /tooltip.*built in.*onSelect.*key/i.test(message)));
  assert.ok(problems.some(({ message }) => /selectBy/.test(message)));
  const fixed = code.replace("tooltip={row => row.name}", 'selectBy="name"');
  assert.deepEqual(replyProblems(fence(fixed)), []);
});

test("a chart can be sound at first and break only after a point is selected", () => {
  const code = `const [day, pick] = useState(null)
<Chart title="Visits" type="line" data={[{day:"Mon",visits:8},{day:"Wed",visits:3}]} x="day" y="visits" selected={day} onSelect={pick} />
{day && <Text>{day.visits}</Text>}`;
  assert.equal(check(code, { catalog: CATALOG }).sound, true);
  const [problem] = replyProblems(fence(code));
  assert.equal(problem?.after, "Chart");
  assert.equal(problem.shown, "whole");
  assert.equal(problem.line, 3);
  assert.match(problem.message, /text has no visits/);
  assert.match(
    problem.message,
    /rows\.find\(r => r\.day === selected\)\n\{row && <Text>.*row\.visits/,
  );
  const arbitrary = code
    .replaceAll("day:", '"a strange key":')
    .replace('x="day"', 'x="a strange key"');
  const hint = replyProblems(fence(arbitrary))[0]?.message ?? "";
  assert.match(hint, /onSelect receives the x value/);
  assert.doesNotMatch(hint, /strange key|Mon|Wed/);
  const long = code
    .replaceAll("visits", "buildMillisecondsOnTheMainPage")
    .replaceAll("day", "releaseDayInTheSelectedTimeZone");
  assert.ok((replyProblems(fence(long))[0]?.message.length ?? Infinity) <= LIMITS.messageChars);
  assert.deepEqual(replyProblems(fence(code.replace("day.visits", "day"))), []);
});

test("the check tries at most one local change and skips host buttons and live data", () => {
  const failure = '<Steps label="Page" count={2} index={0} onChange={n => n.missing()} />';
  const button = '<Button onClick={() => eevee.draft("text".missing())}>Draft</Button>';
  const first =
    'const [on, change] = useState(false)\n<Checkbox label="Flag" checked={on} onChange={change} />';
  assert.deepEqual(replyProblems(fence(button)), []);
  assert.deepEqual(replyProblems(fence(`${first}\n${failure}`)), []);
  assert.deepEqual(replyProblems(fence(`const t = useTicket("t-1")\n${failure}`)), []);
  const [problem] = replyProblems(fence(`${button}\n${failure}`));
  assert.equal(problem?.after, "Steps");
  assert.match(problem.message, /missing/);
});

test("the first simulated change in controlled tabs is switching to another panel", () => {
  const code = `const [view, set] = useState("b")
<Tabs label="Period" value={view} onChange={set}>
  <Tabs.Panel label="Annual" value="a">
    <Checkbox label="Renew" checked={false} onChange={n=>n.hidden()} />
  </Tabs.Panel>
  <Tabs.Panel label="Monthly" value="b"><Text>One month</Text></Tabs.Panel>
</Tabs>`;
  assert.deepEqual(replyProblems(fence(code)), []);
  const [problem] = replyProblems(fence(`${code}\n{view === "a" && <Text>{view.missing}</Text>}`));
  assert.equal(problem?.after, "Tabs");
  assert.match(problem.message, /missing/);
});

test("a simulated change cannot reach controls behind an unopened tab", () => {
  const hidden =
    '<Tabs.Panel label="Details"><Checkbox label="Flag" checked={false} onChange={v=>v.invalid()} /></Tabs.Panel>';
  const shown = '<Tabs.Panel label="Main"><Text>Welcome</Text></Tabs.Panel>';
  assert.deepEqual(replyProblems(fence(`<Tabs>${shown}${hidden}</Tabs>`)), []);
  assert.equal(replyProblems(fence(`<Tabs>${hidden}${shown}</Tabs>`))[0]?.after, "Checkbox");
});

test("a simulated edit respects the choice type, drawing bounds and locked axis", () => {
  const select =
    '<Select label="Count" value={0} options={[0, {value:1,label:"One"}]} onChange={set} />';
  const from = "const [n,set] = useState(0)\n";
  const issue = "\n{n === 1 && <Text>{n.missing}</Text>}";
  assert.equal(replyProblems(fence(from + select + issue))[0]?.after, "Select");
  const handle =
    '<Svg label="Map" viewBox="-5 0 40 30"><Svg.Handle x={5} y={30} step={5} label="End" axis="y" onChange={p => set(p.x === 5 && p.y === 25 ? 1 : 0)} /></Svg>';
  assert.equal(replyProblems(fence(from + handle + issue))[0]?.after, "Svg.Handle");
  assert.deepEqual(replyProblems(fence(from + handle.replace("25", "26") + issue)), []);
});

test("the local check uses the control's event value and reports no action on a blank plot", () => {
  const old = "const [n,set] = useState(0)\n";
  const table = '<Table columns={["id"]} rows={[{id:0},{id:1}]} selected={n} onSelect={set} />';
  const slide = '<Slider label="Steps" value={n} min={0} max={1} onChange={set} />';
  const card = '<Card title="A" selected={false} onClick={() => set(1)}>Select</Card>';
  const region =
    '<Svg label="A" viewBox="0 0 40 40"><Svg.Region label="Pick" onSelect={() => set(1)}><Svg.Circle cx={20} cy={20} r={8}/></Svg.Region></Svg>';
  for (const [tag, view] of [
    ["Table", table],
    ["Slider", slide],
    ["Card", card],
    ["Svg.Region", region],
  ]) {
    const [problem] = replyProblems(fence(`${old}${view}\n{n === 1 && <Text>{n.missing}</Text>}`));
    assert.equal(problem?.after, tag, view);
  }
  const chart =
    '<Chart title="T" type="line" data={[{ d: 1, ms: null }]} x="d" y="ms" onSelect={set} />';
  assert.deepEqual(
    replyProblems(fence(`${old}${chart}\n{n === 1 && <Text>{n.missing}</Text>}`)),
    [],
  );
});

test("problems name the block, the line and what the user saw instead", () => {
  const reply = `Here:\n\n${good}\n\n${fence("<Card>\n  <Text>One</Text>\n  <Gauge />\n</Card>")}\n\n${fence("<Card>\n  <Text>One</Card>")}`;
  assert.deepEqual(
    replyProblems(reply).map(({ block, line, shown }) => ({ block, line, shown })),
    [
      { block: 2, line: 3, shown: "partly" },
      { block: 3, line: 2, shown: "source" },
    ],
  );
  assert.deepEqual(replyProblems(`Nothing here, only \`genui\`.\n\n${good}`), []);
});

test("a style that falls back to its default leaves nothing to report", () => {
  const code = `<Card>\n  <Badge tone="accent">main</Badge>\n  <Timeline items={[{ label: "a", start: 1, tone: "red" }]} />\n</Card>`;
  const { shown, diagnostics } = check(code, { catalog: CATALOG });
  assert.deepEqual([shown, diagnostics.map(({ phase }) => phase)], ["whole", ["style", "style"]]);
  assert.deepEqual(replyProblems(fence(code)), []);
  const messages = replyProblems(fence(code.replace("</Card>", "  <Gauge />\n</Card>")));
  assert.deepEqual(messages.length, 1);
  assert.match(messages[0]?.message ?? "", /^<Gauge> does not exist/);
});

test("a block with nothing to show is reported even if only its style is wrong", () => {
  assert.deepEqual(replyProblems(fence('<Badge tone="zzz">{null}</Badge>')), [
    { block: 1, shown: "source", message: "The block renders nothing." },
  ]);
  assert.deepEqual(replyProblems(fence('<Badge tone="zzz">A</Badge>')), []);
});

test("live Tickets are not mistaken for problems", () => {
  const code = `const ticket = useTicket("t-1")\n<Card>{ticket.preview.split("\\n").map((line) => <Text key={line}>{line}</Text>)}</Card>`;
  assert.deepEqual(replyProblems(fence(code)), []);
});

test("an unfinished block is reported by why the reply ended", () => {
  const open = `${fence("<Gauge />")}\n\n\`\`\`genui\n<Card>\n  <Text>Ha`;
  const messages = (end?: "stopped" | "cut-off") =>
    replyProblems(open, end).map(({ block, message }) => `${block}: ${message}`);
  assert.equal(messages("stopped").length, 1);
  assert.match(messages("stopped")[0] ?? "", /^1: <Gauge> does not exist/);
  assert.match(messages("cut-off")[1] ?? "", /^2: The block was cut off/);
  assert.match(messages()[1] ?? "", /^2: The closing fence is missing/);
});

test("a reply reads as Markdown with every block written out", () => {
  const reply = `Conclusion.\n${good}\nAfter.\n\n${fence('<Stat label="Total" value={3} />')}`;
  assert.equal(readableMarkdown(reply), "Conclusion.\n\nFine\n\nAfter.\n\nTotal: 3");
  assert.equal(readableMarkdown("Plain **text**.\n"), "Plain **text**.\n");
  assert.deepEqual(
    replyParts(reply).map(({ kind }) => kind),
    ["markdown", "block", "markdown", "block"],
  );
  const button = fence("<Button onClick={() => eevee.copy('a')}>Copy</Button>");
  assert.equal(readableMarkdown(`Before.\n\n${button}\n\nAfter.`), "Before.\n\nAfter.");
});

test("a block that can't be shown keeps its source", () => {
  const broken = fence("<Card>");
  assert.equal(readableMarkdown(`A\n\n${broken}\n\nB`), `A\n\n${broken}\n\nB`);
  const listed = `- \`\`\`genui\n  <Card />\n  \`\`\``;
  assert.equal(readableMarkdown(listed), listed);
});

test("a problem says whether the user is missing anything", () => {
  const shown = (code: string) =>
    replyProblems(fence(`const t = useTicket("t-1")\n${code}`)).map((problem) => problem.shown);
  for (const [code, expected] of [
    ["<Text>A</Text>\n{t.owner && <Text>{t.owner}</Text>}", ["whole"]],
    ["<Text>A</Text>\n{t.owner && <Gauge />}", ["whole", "whole"]],
    ["<Text>A</Text>\n{t.todos.map((x) => <Text>{x}</Text>)}", ["partly"]],
    ["<Card>{t.todos.map((x) => <Text>{x}</Text>)}</Card>", ["source"]],
    ["<Text>{t.owner}</Text>\n<Gauge />", ["source", "source"]],
    ["<Text>A {t.owner}</Text>\n<Gauge />", ["partly", "partly"]],
    ["{t.owner && <Text>{t.owner}</Text>}", ["whole"]],
    ["{t.waitingForUser && t.owner && <Text>{t.owner}</Text>}", ["whole"]],
    ["{t.waitingForUser ? t.owner : null}", ["whole"]],
    ["{t.waitingForUser && <Text>A</Text>}\n{t.owner}", ["whole"]],
    ["{t.title}\n{t.owner}", ["whole"]],
    ['<Card title="A">{t.owner}</Card>', ["whole"]],
  ] as const)
    assert.deepEqual(shown(code), expected, code);
});
