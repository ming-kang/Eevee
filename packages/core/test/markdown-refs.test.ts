import assert from "node:assert/strict";
import test from "node:test";
import { fileLinks, IMAGE_TYPES, imageProblem } from "@eevee/genui";
import { knownFileType, parseEeveeRef } from "@eevee/protocol";
import { extractMarkdownRefs } from "../src/markdown-refs.ts";

const ticketId = "t-17";
const ticket = `eevee:${ticketId}`;

test("Markdown refs retain link order, normalized file locations, images and ticket targets", () => {
  const source = [
    "> [Draft][d] and ![chart](eevee:work/fig%201.png)",
    "",
    `- [follow-up](${ticket}) and [worker](eevee:w-42)`,
    "- ![plot][p] and [reply][r] from [a discussion](eevee:m-27) or [reply link](eevee:w-42/m-9)",
    "",
    "[d]: eevee:ws-2/notes/plan.md?diff#L2-L5",
    "[p]: eevee:work/plot.svg",
    `[r]: eevee:w-42/m-8`,
    `[unused]: ${ticket}`,
  ].join("\n");
  assert.deepEqual(extractMarkdownRefs(source), [
    { kind: "file", path: "notes/plan.md", workspace: "ws-2", start: 2, end: 5, diff: true },
    { kind: "file", path: "fig 1.png", workspace: "work" },
    { kind: "ticket", ticketId },
    { kind: "worker", workerId: "w-42" },
    { kind: "file", path: "plot.svg", workspace: "work" },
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
  assert.deepEqual(extractMarkdownRefs(ticket), [{ kind: "ticket", ticketId }]);
  const source = "See eevee:work/out/a%20b.ts#L3-L5。";
  for (const role of ["assistant", "user"] as const) {
    assert.deepEqual(extractMarkdownRefs(source, role), [
      { kind: "file", workspace: "work", path: "out/a b.ts", start: 3, end: 5 },
    ]);
    assert.deepEqual(
      extractMarkdownRefs(
        "[eevee:work/shadow.ts](real.ts) `eevee:work/code.ts` eevee:work/a?workspace=0",
        role,
      ),
      [{ kind: "file", path: "real.ts" }],
    );
    assert.deepEqual(extractMarkdownRefs("```txt\neev eevee:work/no.md\n```", role), []);
    assert.deepEqual(extractMarkdownRefs("!\\[image](eevee:work/photo.png)", role), [
      { kind: "file", workspace: "work", path: "photo.png" },
    ]);
  }
});

test("code, escaped examples, plain text, unused definitions and invalid destinations aren't refs", () => {
  const example = `[link](${ticket}) ![image](eevee:work/photo.png)`;
  for (const sample of [
    `\`${example}\``,
    `~~~md\n${example}\n~~~`,
    `    ${example}`,
    `\\[link](guide.md) !\\[image](photo.png)`,
    `photo.png`,
    `[unused]: ${ticket}`,
    `[text](https://example.org/${ticket})`,
    `![ticket](${ticket}) ![bad](eevee:work/%2e%2e/plot.png)`,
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
    const link = `eevee:work/a.png?workspace=${selector}`;
    assert.ok(imageProblem(link));
    assert.equal(parseEeveeRef(link), undefined);
  }
});

test("every Image address identifies one file in the same project scope in Markdown", () => {
  const names = ["a.png", "b%20c.svg", "%E5%9B%BE.webp", "x/y.z/a%23b.jpg", "a%3Fb.gif"];
  for (const scope of ["", "p-0123456789/"]) {
    for (const workspace of ["work", "ws-1", "ws-12"]) {
      for (const name of names) {
        const link = `eevee:${scope}${workspace}/${name}`;
        assert.equal(imageProblem(link), undefined, link);
        const ref = parseEeveeRef(link);
        assert.ok(ref?.kind === "file", link);
        assert.equal(ref.workspace, workspace);
        assert.equal(ref.projectId, scope ? "p-0123456789" : undefined);
        assert.deepEqual(fileLinks(`"${link}"`), [link]);
      }
    }
  }
  for (const type of IMAGE_TYPES) assert.match(knownFileType(`a.${type}`) ?? "", /^image\//);
});
