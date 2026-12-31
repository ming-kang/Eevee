import assert from "node:assert/strict";
import { test } from "node:test";
import {
  blockImages,
  CATALOG,
  check,
  compile,
  controlValues,
  createStateStore,
  fileLinks,
  type GenuiFence,
  genuiMarkdown,
  imageProblem,
  LIMITS,
  type Refusal,
  render,
  replyProblems,
  type ViewNode,
  viewMarkdown,
} from "../src/index.ts";

type Node = Exclude<ViewNode, string>;

const nodes = (node: ViewNode): Node[] =>
  typeof node === "string" ? [] : [node, ...node.children.flatMap(nodes)];

function open(source: string, ticket: unknown = undefined) {
  const calls: string[] = [];
  const refusals: Refusal[] = [];
  const state = createStateStore();
  const act = (text: string) => void calls.push(text);
  const draw = (text = source, partial = false) => {
    const view = render(compile(text, { partial }), {
      state,
      host: { useTicket: () => ticket, draft: act, open: act, copy: act },
      catalog: CATALOG,
      onRefused: (by) => refusals.push(by),
    });
    const all = nodes(view.tree);
    return {
      ...view,
      all,
      images: all.filter(({ tag }) => tag === "Image").map(({ props }) => props.src),
      captions: all.filter(({ tag }) => tag === "Figure").map(({ props }) => props.caption),
      messages: view.diagnostics.map(({ message }) => message),
    };
  };
  const handler = (tag: string, prop: string) =>
    (draw().all.find((node) => node.tag === tag) as Node).props[prop] as (value: unknown) => void;
  const fire = (tag: string, prop: string, value?: unknown) => handler(tag, prop)(value);
  return { calls, refusals, draw, fire };
}

const SHOT = "eevee:file/shots/home.png";

test("only a whole image file of a workspace can be shown", () => {
  for (const link of [
    SHOT,
    "eevee:file/a/%E9%A6%96%E9%A1%B5%20(1).PNG",
    `${SHOT}?workspace=ws-2`,
    "eevee:file/logo.svg",
  ])
    assert.equal(imageProblem(link), undefined, link);
  for (const link of [
    "",
    "https://example.com/a.png",
    "data:image/png;base64,AAAA",
    "blob:https://example.com/1",
    "file:///C:/a.png",
    "shots/home.png",
    "/shots/home.png",
    "eevee:t-1",
    "eevee:w-4/m-2",
    "EEVEE:file/a.png",
    "eevee:file/",
    "eevee:file//etc/a.png",
    "eevee:file/../a.png",
    "eevee:file/a/%2e%2e/b.png",
    "eevee:file/a%2Fb.png",
    "eevee:file/a%5Cb.png",
    "eevee:file/a%00.png",
    "eevee:file/C:/a.png",
    "eevee:file/C%3A/a.png",
    "eevee:file/%zz.png",
    "eevee:file/a b.png",
    `${SHOT}#L4`,
    `${SHOT}#top`,
    `${SHOT}?diff`,
    `${SHOT}?workspace=1`,
    `${SHOT}?workspace=My%20Docs`,
    `${SHOT}?workspace=ws-1&workspace=ws-2`,
    `${SHOT}?workspace=ws-2&diff`,
    `${SHOT}?workspace=`,
    `${SHOT}?workspace=C%3A%5Cdocs`,
    `${SHOT}?size=2`,
    "eevee:file/.../a.png",
    "eevee:file/%E2%80%A6.png",
    "eevee:file/notes.md",
    "eevee:file/scan.tiff",
    "eevee:file/png",
    "eevee:file/.png",
    `eevee:file/${"a".repeat(LIMITS.linkChars)}.png`,
  ])
    assert.ok(imageProblem(link), link);
});

test("links are read from the source only when they are written out whole", () => {
  assert.deepEqual(
    fileLinks(
      `const A = "${SHOT}", b = 'eevee:file/b.png?workspace=ws-2', c = \`eevee:file/\${b}.png\``,
    ),
    [SHOT, "eevee:file/b.png?workspace=ws-2"],
  );
  assert.deepEqual(fileLinks(`<Image src="${SHOT}`), []);
});

test("a broken image costs only itself and the actions of the block", () => {
  for (const [image, reason] of [
    [`<Image src="https://example.com/a.png" alt="A" />`, /src on <Image> must be an image file/],
    [`<Image src={4} alt="A" />`, /expects the link of an image file but got a number/],
    [`<Image src="${SHOT}" />`, /needs the alt prop/],
    [`<Image src="${SHOT}" alt=" " />`, /it is blank/],
    [`<Image alt="A" />`, /needs the src prop/],
    [`<Image src="${SHOT}" alt="A" width={20} />`, /has no width prop/],
    [`<Image src="${SHOT}" alt="A" onClick={() => eevee.open("eevee:t-1")} />`, /no onClick prop/],
    [`<Image src="${SHOT}" alt="A">Text</Image>`, /takes no children/],
  ] as const) {
    const { draw, fire, calls, refusals } = open(
      `<Image src="eevee:file/good.png" alt="Good" />${image}<Button onClick={() => eevee.copy("x")}>Copy</Button>`,
    );
    const view = draw();
    assert.equal(view.shown, "partly", image);
    assert.equal(view.messages.length, 1, view.messages.join("\n"));
    assert.match(view.messages[0] ?? "", reason);
    assert.equal(view.images[0], "eevee:file/good.png");
    fire("Button", "onClick");
    assert.deepEqual([calls, refusals], [[], ["program"]]);
  }
});

test("a choice shows any of the links written in the block, and nothing else can name a file", () => {
  const { draw, fire } =
    open(`const SHOTS = [{ id: "a", src: "${SHOT}" }, { id: "b", src: "eevee:file/b.png" }]
const [id, setId] = useState("a")
<Select label="Shot" value={id} onChange={setId} options={["a", "b"]} />
<Image src={SHOTS.find((shot) => shot.id === id).src} alt="Home page" />`);
  assert.deepEqual([draw().shown, draw().images], ["whole", [SHOT]]);
  fire("Select", "onChange", "b");
  assert.deepEqual([draw().shown, draw().images], ["whole", ["eevee:file/b.png"]]);

  const typed = open(`const [src, setSrc] = useState("${SHOT}")
<Input label="File" value={src} onChange={setSrc} />
<Image src={src} alt="Home page" />`);
  assert.deepEqual(typed.draw().images, [SHOT]);
  typed.fire("Input", "onChange", "eevee:file/secret.png");
  assert.deepEqual(typed.draw().images, []);
  assert.match(typed.draw().messages.join(), /must be written out whole/);

  for (const src of [
    `\`eevee:file/shots/\${"home"}.png\``,
    '"eevee:file/shots/" + "home.png"',
    `"${SHOT}".replace("home", "away")`,
    'useTicket("t-1").title',
  ]) {
    const view = open(`<Image src={${src}} alt="A" />`, { title: "eevee:file/x.png" }).draw();
    assert.deepEqual(view.images, [], src);
    assert.match(view.messages.join(), /must be written out whole/, src);
  }
});

test("a block shows a limited number of different images", () => {
  const block = (count: number) => {
    const links = Array.from({ length: count }, (_, index) => `"eevee:file/${index}.png"`);
    return `const LINKS = [${links.join(", ")}]
<Grid>{[...LINKS, LINKS[0]].map((src, index) => <Image key={index} src={src} alt="Shot" />)}</Grid>`;
  };
  assert.equal(open(block(LIMITS.images)).draw().shown, "whole");
  const over = open(block(LIMITS.images + 2)).draw();
  assert.equal(over.shown, "partly");
  assert.equal(over.images.length, LIMITS.images + 1);
  assert.match(over.messages.join(), /at most 24 different images/);
});

test("a figure stands around anything, and not around nothing", () => {
  const chart = open(
    `<Figure caption="Waiting wins."><Chart type="bar" title="Wait" data={[{ x: "a", y: 1 }]} x="x" y="y" /></Figure>`,
  ).draw();
  assert.deepEqual([chart.shown, chart.captions], ["whole", ["Waiting wins."]]);

  const { draw, fire } = open(`const [on, setOn] = useState(false)
<Checkbox label="Show" checked={on} onChange={setOn} />
<Figure caption="The page.">{on && <Image src="${SHOT}" alt="Home" />}</Figure>`);
  assert.deepEqual([draw().shown, draw().captions], ["whole", []]);
  fire("Checkbox", "onChange", true);
  assert.deepEqual([draw().shown, draw().captions], ["whole", ["The page."]]);

  for (const [figure, reason] of [
    [`<Figure caption="A" />`, /needs something to show inside/],
    [`<Figure caption=" "><Text>a</Text></Figure>`, /it is blank/],
    [`<Figure><Text>a</Text></Figure>`, /needs the caption prop/],
    [`<Figure caption="A"><Image src="a.png" alt="A" /></Figure>`, /must be an image file/],
  ] as const) {
    const view = open(`<Text>Kept</Text>${figure}`).draw();
    assert.deepEqual([view.shown, view.captions, view.messages.length], ["partly", [], 1], figure);
    assert.match(view.messages[0] ?? "", reason);
  }
});

test("a streamed image appears once it is complete, never with part of a link", () => {
  const source = `<Figure caption={note}><Image src={shot} alt="Home" /></Figure>
<Image src="eevee:file/b.png?workspace=ws-2" alt="B" />
const shot = "${SHOT}"
const note = "The page."
<Text>After</Text>`;
  const { draw } = open(source);
  const seen: string[] = [];
  for (let end = 0; end <= source.length; end += 1) {
    const { images, captions, messages } = draw(source.slice(0, end), true);
    assert.deepEqual(messages, [], source.slice(0, end));
    if (captions.length) assert.ok(images.includes(SHOT));
    for (const image of images) if (!seen.includes(String(image))) seen.push(String(image));
  }
  assert.deepEqual(seen, ["eevee:file/b.png?workspace=ws-2", SHOT]);
  assert.equal(check(source, { catalog: CATALOG }).shown, "whole");
});

test("as Markdown, an image keeps its words and its file", () => {
  const image = `<Image src="eevee:file/a%20(1).png" alt="A [b] *c* | snake_case" />`;
  const shown = "![A \\[b\\] \\*c\\* | snake_case](eevee:file/a%20%281%29.png)";
  assert.equal(genuiMarkdown(image), shown);
  assert.equal(
    genuiMarkdown(`<Figure caption="# 1 *wins*">${image}</Figure>`),
    `${shown}\n\n\\# 1 \\*wins\\*`,
  );
  assert.equal(
    genuiMarkdown(`<List><List.Item><Figure caption="Why">${image}</Figure></List.Item></List>`),
    `- ${shown} – Why`,
  );
  assert.equal(
    genuiMarkdown(`<Table columns={["a"]} rows={[{ a: ${image} }]} />`),
    `| a |\n| --- |\n| ${shown.replace("|", "\\|")} |`,
  );
});

test("the current text follows the choice, and an image is no value of its own", () => {
  const source = `const [late, setLate] = useState(false)
<Checkbox label="Late" checked={late} onChange={setLate} />
<Figure caption={late ? "After" : "Before"}><Image src={late ? "eevee:file/b.png" : "eevee:file/a.png"} alt="Page" /></Figure>`;
  const { draw, fire } = open(source);
  fire("Checkbox", "onChange", true);
  assert.equal(viewMarkdown(draw().tree), "- [x] Late\n\n![Page](eevee:file/b.png)\n\nAfter");
  assert.match(genuiMarkdown(source) ?? "", /a\.png\)\n\nBefore$/);
  assert.deepEqual(controlValues(draw().tree), ["☑ Late"]);
});

const GATE = `const [on, setOn] = useState(false)
<Checkbox label="Show" checked={on} onChange={setOn} />
<Button onClick={() => eevee.copy("x")}>Copy</Button>`;
const HOME = `{on && <Image src="${SHOT}" alt="Home" />}`;

test("a figure leaves with its content, however deep that is", () => {
  for (const body of [
    `<Grid>${HOME}</Grid>`,
    `<Row><Column>${HOME}</Column></Row>`,
    `<Figure caption="Inner">${HOME}</Figure>`,
    `<Card>${HOME}</Card>`,
    `<List>{on && <List.Item><Image src="${SHOT}" alt="Home" /></List.Item>}</List>`,
  ]) {
    const { draw, fire, calls } = open(`${GATE}<Figure caption="Outer">${body}</Figure>`);
    assert.deepEqual([draw().shown, draw().captions, draw().messages], ["whole", [], []], body);
    fire("Button", "onClick");
    assert.deepEqual(calls, ["x"], body);
    fire("Checkbox", "onChange", true);
    assert.ok(draw().captions.includes("Outer"), body);
    assert.deepEqual(draw().images, [SHOT], body);
  }
});

test("a figure keeps parts that have something to say while they are empty", () => {
  for (const body of [
    `<Card title="Later">${HOME}</Card>`,
    `<Input label="Name" value="" onChange={() => {}} />`,
    `<Table columns={["a"]} rows={[]} />`,
    `<Chart type="bar" title="Wait" data={[]} x="x" y="y" />`,
  ])
    assert.deepEqual(open(`${GATE}<Figure caption="Outer">${body}</Figure>`).draw().captions, [
      "Outer",
    ]);
});

test("a figure whose content failed is a gap, and one that waits for a Ticket is not shown yet", () => {
  const broken = open(
    `${GATE}<Figure caption="A"><Grid><Image src="a.png" alt="A" /></Grid></Figure>`,
  );
  assert.deepEqual([broken.draw().shown, broken.draw().captions], ["partly", []]);
  broken.fire("Button", "onClick");
  assert.deepEqual(broken.calls, []);

  const source = `<Text>Kept</Text>
<Figure caption="A"><Grid>{useTicket("t-1").status === "closed" && <Image src="${SHOT}" alt="Home" />}</Grid></Figure>`;
  assert.equal(check(source, { catalog: CATALOG }).shown, "whole");
  assert.deepEqual(open(source, { status: "open" }).draw().captions, []);
  assert.deepEqual(open(source, { status: "closed" }).draw().captions, ["A"]);
});

test("a caption never streams in ahead of what it is about", () => {
  const source = `<Figure caption="A"><Grid><Column><Image src="${SHOT}" alt="Home" /></Column></Grid></Figure>`;
  const { draw } = open(source);
  for (let end = 0; end <= source.length; end += 1) {
    const { captions, images } = draw(source.slice(0, end), true);
    assert.equal(captions.length, images.length, source.slice(0, end));
  }
});

test("only images that can be shown together count towards the limit", () => {
  const some = (from: number, count: number, alt = ' alt="Shot"') =>
    `<Grid>${Array.from({ length: count }, (_, index) => `<Image src="eevee:file/${from + index}.png"${alt} />`).join("")}</Grid>`;
  const either = `const ticket = useTicket("t-1")
{ticket.status === "closed" ? ${some(0, 13)} : ${some(20, 12)}}`;
  assert.deepEqual(replyProblems(`\`\`\`genui\n${either}\n\`\`\``), []);
  assert.equal(open(either, { status: "closed" }).draw().shown, "whole");
  const always = `${either}\n${some(40, 13)}`;
  assert.match(replyProblems(`\`\`\`genui\n${always}\n\`\`\``)[0]?.message ?? "", /at most 24/);
  assert.equal(open(always, { status: "closed" }).draw().shown, "partly");

  const invalid = open(`${some(0, LIMITS.images, "")}<Image src="${SHOT}" alt="Home" />`).draw();
  assert.deepEqual(invalid.images, [SHOT]);
});

test("images of an element that can't be shown leave their room to others", () => {
  const shots = Array.from(
    { length: LIMITS.images },
    (_, index) => `<Image src="eevee:file/${index}.png" alt="Shot" />`,
  ).join("");
  const home = `<Image src="${SHOT}" alt="Home" />`;
  for (const failed of [
    `<Figure>${shots}</Figure>`,
    `<Button onClick={() => {}}>${shots}</Button>`,
    `<Nope>${shots}</Nope>`,
    `<Stat label="Count" value={1}>${shots}</Stat>`,
    `<Stat label="Count" value={1}><Grid>${shots}</Grid></Stat>`,
    `<Button onClick={() => {}}>Go${shots}</Button>`,
    `<Badge>New${shots}</Badge>`,
    `<List><List.Item>One</List.Item>${shots}</List>`,
    `<Tabs><Grid>${shots}</Grid><Tabs.Panel label="A"><Image src="eevee:file/panel.png" alt="A" /></Tabs.Panel></Tabs>`,
  ]) {
    const view = open(`${failed}${home}`).draw();
    assert.deepEqual(view.all.at(-1)?.props.src, SHOT, failed);
    assert.doesNotMatch(view.messages.join(), /at most 24/, failed);
  }
  const again = open(`<Figure caption="A">${shots}<Figure>${shots}</Figure></Figure>${home}`);
  assert.match(again.draw().messages.join(), /at most 24/);
});

test("a figure without content is as good as not there", () => {
  const figure = (condition: string) =>
    `<Figure caption="Page">{${condition} && <Image src="${SHOT}" alt="Home" />}</Figure>`;
  for (const [source, text] of [
    [`<Card title="Nothing yet">${figure("false")}</Card>`, "**Nothing yet**"],
    [`<Details title="Nothing yet">${figure("false")}</Details>`, "**Nothing yet**"],
    [`<Card title="Nothing yet"><Row>${figure("false")}</Row></Card>`, "**Nothing yet**"],
  ] as const) {
    const { shown, tree, messages } = open(source).draw();
    assert.deepEqual([shown, viewMarkdown(tree), messages], ["whole", text, []], source);
    assert.deepEqual(replyProblems(`\`\`\`genui\n${source}\n\`\`\``), [], source);
  }
  const { draw, fire } = open(`const [tab, setTab] = useState("old")
<Tabs value={tab} onChange={setTab}>
  <Tabs.Panel label="Old" value="old">${figure("false")}</Tabs.Panel>
  <Tabs.Panel label="New" value="new">${figure('tab === "new"')}</Tabs.Panel>
</Tabs>`);
  assert.deepEqual([draw().shown, draw().images], ["whole", []]);
  assert.ok(draw().all.every(({ tag }, index) => index === 0 || tag !== "#fragment"));
  fire("Tabs", "onChange", "new");
  assert.deepEqual([draw().shown, draw().images], ["whole", [SHOT]]);
});

test("a block with nothing to see or use is not shown, whatever is around the nothing", () => {
  for (const source of [
    "{false && 1}",
    "<Grid>{false && 1}</Grid>",
    "<Card><Text></Text></Card>",
  ]) {
    assert.equal(open(source).draw().shown, "source", source);
    assert.match(
      replyProblems(`\`\`\`genui\n${source}\n\`\`\``)[0]?.message ?? "",
      /renders nothing/,
      source,
    );
  }
  for (const source of [
    '<Tabs><Tabs.Panel label="A"></Tabs.Panel></Tabs>',
    '<Input label="Name" value="" onChange={() => {}} />',
    '<Link href="https://example.com" />',
  ])
    assert.equal(open(source).draw().shown, "whole", source);
});

test("a stopped reply names the images a block writes, unless Image is a component of its own", () => {
  const images = (code: string, closed = true) => blockImages({ code, closed } as GenuiFence);
  const use = '<Image src={Image} alt="A" />';
  for (const source of [
    `const Image = "${SHOT}"\n${use}`,
    `{["${SHOT}"].map((Image, i) => <Image key={i} src={Image} alt="A" />)}`,
    `const { Image } = { Image: "${SHOT}" }\n${use}`,
    `function Shot({ Image }) { return ${use} }\n<Shot Image="${SHOT}" />`,
    `function Shot() { const Image = "${SHOT}"; return ${use} }\n<Shot />`,
    `{(() => { for (const Image of ["${SHOT}"]) return ${use} })()}`,
    `function Image() { return null }\n{["${SHOT}"].map((Image) => ${use})}`,
    `function Shot() { const photo = <Image src="${SHOT}" alt="A" />; const Image = () => null; return photo }\n<Shot />`,
    `function Shot() { let Image = () => null; Image = "${SHOT}"; return ${use} }\n<Shot />`,
    `function Shot() { let Image = () => null; const set = () => { Image = "${SHOT}" }; set(); return ${use} }\n<Shot />`,
    `function Shot() { let Image = () => null; const draw = () => ${use}; Image = "${SHOT}"; return draw() }\n<Shot />`,
    `function Shot() { let Image = () => null; if (1) { Image &&= "${SHOT}" } return ${use} }\n<Shot />`,
    `function Shot() { let Image = () => null; for (const x of ["${SHOT}"]) Image = x; return ${use} }\n<Shot />`,
  ]) {
    assert.deepEqual(images(source), [SHOT], source);
    if (!source.startsWith("function Image"))
      assert.deepEqual(open(source).draw().images, [SHOT], source);
  }
  for (const source of [
    `function Image({ src }) { return <Text>{src}</Text> }\n<Image src="${SHOT}" />`,
    `const Image = ({ src }) => <Text>{src}</Text>\n<Image src="${SHOT}" />`,
    `function View() { const Image = () => <Text>A</Text>; return <Image src="${SHOT}" /> }\n<View />`,
    `function View() { function Image() { return <Text>A</Text> } return <Image src="${SHOT}" /> }\n<View />`,
    `function View() { let Image = () => <Text>A</Text>; return <Image src="${SHOT}" /> }\n<View />`,
    `function View() { let Image = () => <Text>A</Text>; { let Image = () => <Text>B</Text>; Image = "${SHOT}" } return <Image src="${SHOT}" /> }\n<View />`,
    `// <Image src="${SHOT}" alt="A" />\n<Text>A</Text>`,
    `const text = '<Image src="${SHOT}" alt="A" />'\n<Text>{text}</Text>`,
  ])
    assert.deepEqual(images(source), [], source);
  assert.deepEqual(
    images(
      `function Shot() { function Image() { return null } Image = "${SHOT}"; return ${use} }\n<Shot />`,
    ),
    [SHOT],
  );
  assert.deepEqual(images(`<Text>A</Text>\n<Image src="${SHOT}" al`, false), []);
});
