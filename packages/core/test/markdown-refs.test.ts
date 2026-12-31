import assert from "node:assert/strict";
import test from "node:test";
import { fileLinks, IMAGE_TYPES, imageProblem } from "@eevee/genui";
import { knownFileType, parseEeveeRef } from "@eevee/protocol";
import {
  extractBlockFileRefs,
  extractImageRefs,
  extractMarkdownRefs,
} from "../src/markdown-refs.ts";

const ticketId = "t-17";
const ticket = `eevee:${ticketId}`;

test("Markdown refs retain link order, normalized file locations, images and ticket targets", () => {
  const source = [
    "> [Draft][d] and ![chart](eevee:file/fig%201.png)",
    "",
    `- [follow-up](${ticket}) and [worker](eevee:w-42)`,
    "- ![plot][p] and [reply][r] from [a discussion](eevee:m-27) or [reply link](eevee:w-42/m-9)",
    "",
    "[d]: eevee:file/./notes//plan.md?workspace=ws-2&diff#L2-5",
    "[p]: eevee:file/plot.svg",
    `[r]: eevee:w-42/m-8`,
    `[unused]: ${ticket}`,
  ].join("\n");
  assert.deepEqual(extractMarkdownRefs(source), [
    { kind: "file", path: "notes/plan.md", workspace: "ws-2", start: 2, end: 5, diff: true },
    { kind: "file", path: "fig 1.png" },
    { kind: "ticket", ticketId },
    { kind: "worker", workerId: "w-42" },
    { kind: "file", path: "plot.svg" },
    { kind: "message", entryId: 8, workerId: "w-42" },
    { kind: "message", entryId: 27 },
    { kind: "message", entryId: 9, workerId: "w-42" },
  ]);
});

test("plain links and images point at workspace files", () => {
  assert.deepEqual(
    extractMarkdownRefs(
      "See [main](src/main.ts:18), [guide][g] and ![chart](out/chart.png) on [site](https://example.org).\n\n[g]: docs/guide.md#install",
    ),
    [
      { kind: "file", path: "src/main.ts", start: 18 },
      { kind: "file", path: "docs/guide.md", heading: "install" },
      { kind: "file", path: "out/chart.png" },
    ],
  );
});

test("bare workspace links are bound like rendered mentions, without code, label text or invalid selectors", () => {
  const source = "See eevee:file/out/a%20b.ts#L3-L5。";
  for (const role of ["assistant", "user"] as const) {
    assert.deepEqual(extractMarkdownRefs(source, role), [
      { kind: "file", path: "out/a b.ts", start: 3, end: 5 },
    ]);
    assert.deepEqual(
      extractMarkdownRefs(
        "[eevee:file/shadow.ts](real.ts) `eevee:file/code.ts` eevee:file/a?workspace=0",
        role,
      ),
      [{ kind: "file", path: "real.ts" }],
    );
    assert.deepEqual(extractMarkdownRefs("```txt\neev eevee:file/no.md\n```", role), []);
    assert.deepEqual(extractMarkdownRefs("!\\[image](eevee:file/photo.png)", role), [
      { kind: "file", path: "photo.png" },
    ]);
  }
});

test("code, escaped examples, plain text, unused definitions and invalid destinations aren't refs", () => {
  const example = `[link](${ticket}) ![image](eevee:file/photo.png)`;
  for (const sample of [
    `\`${example}\``,
    `~~~md\n${example}\n~~~`,
    `    ${example}`,
    `\\[link](${ticket}) !\\[image](photo.png)`,
    `${ticket} photo.png`,
    `[unused]: ${ticket}`,
    `[text](https://example.org/${ticket})`,
    `![ticket](${ticket}) ![bad](eevee:file/%2e%2e/plot.png)`,
    `![alt [label](${ticket})](https://example.org/photo.png)`,
  ]) {
    assert.deepEqual(extractMarkdownRefs(sample), [], sample);
  }
});

test("only real user envelopes count, without hiding adjacent Markdown", () => {
  const envelope = `<ticket id="${ticketId}">\nDetails\n</ticket>`;
  assert.deepEqual(extractMarkdownRefs(envelope), []);
  assert.deepEqual(extractMarkdownRefs(`\`\`\`\n${envelope}\n\`\`\``, "user"), []);
  assert.deepEqual(
    extractMarkdownRefs(`Review\n${envelope}\n[link](${ticket}) and @t-18`, "user"),
    [
      { kind: "ticket", ticketId },
      { kind: "ticket", ticketId },
      { kind: "ticket", ticketId: "t-18" },
    ],
  );
});

test("GenUI and Markdown reject unstable or repeated workspace selectors", () => {
  for (const selector of ["1", "docs", "My%20Docs", "ws-1&workspace=ws-2", "C%3A%5Croot"]) {
    const link = `eevee:file/a.png?workspace=${selector}`;
    assert.ok(imageProblem(link));
    assert.equal(parseEeveeRef(link), undefined);
  }
});

test("links written out in a genui block point at files, whatever holds them", () => {
  const block = [
    "```genui",
    'const ROWS = [{ id: "a", link: "eevee:file/src/a.ts#L4" }]',
    "<Card>",
    '  <Link href="eevee:file/docs/b.md">B</Link>',
    `  <Button onClick={() => eevee.open(\`eevee:file/\${name}.ts\`)}>C</Button>`,
    "</Card>",
    "```",
  ].join("\n");
  assert.deepEqual(extractBlockFileRefs(`See:\n\n${block}`), [
    { kind: "file", path: "src/a.ts", start: 4 },
    { kind: "file", path: "docs/b.md" },
  ]);
  assert.deepEqual(extractBlockFileRefs(block.replace("genui", "tsx")), []);
});

test("every link an Image accepts names one file, and is one that gets bound", () => {
  const names = ["a.png", "b%20c.svg", "%E5%9B%BE.webp", "x/y.z/a%23b.jpg", "a%3Fb.gif"];
  const queries = ["", "?workspace=ws-1", "?workspace=ws-12"];
  for (const link of names.flatMap((name) =>
    queries.map((query) => `eevee:file/${name}${query}`),
  )) {
    assert.equal(imageProblem(link), undefined, link);
    const ref = parseEeveeRef(link);
    assert.ok(ref?.kind === "file", link);
    assert.deepEqual(
      Object.keys(ref).filter((key) => !["kind", "path", "workspace"].includes(key)),
      [],
      link,
    );
    assert.deepEqual(fileLinks(`"${link}"`), [link]);
  }
  for (const type of IMAGE_TYPES) assert.match(knownFileType(`a.${type}`) ?? "", /^image\//);
});

test("a stopped reply keeps the complete links of its images and of the blocks that show images", () => {
  const cut = [
    "![Page](eevee:file/page.png)",
    "",
    "See ![Inline](eevee:file/inline.png), [notes](eevee:file/notes.md) and `![Code](eevee:file/code.png)`.",
    "[![Linked](eevee:file/linked.png)](https://example.com) ![Web](https://example.com/a.png)",
    "",
    "```genui",
    '<Link href="eevee:file/other.png">Other</Link>',
    "```",
    "```genui",
    'const A = "eevee:file/a.png"',
    'const NOTES = "eevee:file/notes.md"',
    '<Image src={A} alt="A" />',
    '<Image src="eevee:file/b.png',
  ].join("\n");
  const paths = (source: string) =>
    extractImageRefs(source).map((ref) => (ref.kind === "file" ? ref.path : ref.kind));
  assert.deepEqual(paths(cut), ["a.png", "page.png", "inline.png", "linked.png"]);
  assert.deepEqual(paths("![Page](eevee:file/page.png) and ![Cut](eevee:file/cut.p"), ["page.png"]);
});

test("only real Image elements keep the links of a stopped block", () => {
  const paths = (code: string, close = "\n```") =>
    extractImageRefs(`\`\`\`genui\n${code}${close}`).map((ref) =>
      ref.kind === "file" ? ref.path : ref.kind,
    );
  const link = '<Link href="eevee:file/linked.png">link</Link>';
  for (const code of [
    `const note = "<Image"\n${link}`,
    `// <Image src="eevee:file/a.png" alt="A" />\n${link}`,
    `<Text>{"<Image />"}</Text>${link}`,
    `function Image() { return <Text>own</Text> }\n<Text>a</Text>${link}`,
  ])
    assert.deepEqual(paths(code), [], code);
  assert.deepEqual(paths(`${link}\n<Image src="eevee:file/a.png" alt="A"`, ""), []);
  assert.deepEqual(paths('< Image src="eevee:file/spaced.png" alt="A" />'), ["spaced.png"]);
  assert.deepEqual(
    paths(
      `const SHOTS = ["eevee:file/a.png", "eevee:file/b.png"]
const [at, setAt] = useState(0)
const [on, setOn] = useState(false)
<Card>{on && <Image src={SHOTS[at]} alt="A" />}<Text>cut he`,
      "",
    ),
    ["a.png", "b.png"],
  );
});
