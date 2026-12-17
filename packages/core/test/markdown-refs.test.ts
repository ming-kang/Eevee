import assert from "node:assert/strict";
import test from "node:test";
import { resolveWorkspaceIndex } from "@eevee/protocol";
import { extractMarkdownRefs } from "../src/markdown-refs.ts";

const ticketId = "tk-1234abcd";
const ticket = `eevee:${ticketId}`;

test("Markdown refs retain link order, normalized file locations, images and ticket targets", () => {
  const source = [
    "> [Draft][d] and ![chart](eevee:file/fig%201.png)",
    "",
    `- [revision](${ticket}/3) and [artifact](${ticket}/3/0123456789abcdef)`,
    "- ![plot][p] and [report][r]",
    "",
    "[d]: eevee:file/./notes//plan.md?workspace=My%20Docs&diff#L2-5",
    "[p]: eevee:file/plot.svg",
    `[r]: ${ticket}/report/R-00005`,
    `[unused]: ${ticket}`,
  ].join("\n");
  assert.deepEqual(extractMarkdownRefs(source), [
    { kind: "file", path: "notes/plan.md", workspace: "My Docs", start: 2, end: 5, diff: true },
    { kind: "file", path: "fig 1.png" },
    { kind: "ticket", ticketId, revision: 3 },
    { kind: "ticket", ticketId, revision: 3, artifactId: "0123456789abcdef" },
    { kind: "file", path: "plot.svg" },
    { kind: "ticket", ticketId, reportId: "R-00005" },
  ]);
});

test("code, escaped examples, plain text, unused definitions and invalid destinations aren't refs", () => {
  const example = `[link](${ticket}) ![image](eevee:file/photo.png)`;
  for (const sample of [
    `\`${example}\``,
    `~~~md\n${example}\n~~~`,
    `    ${example}`,
    `\\[link](${ticket}) !\\[image](eevee:file/photo.png)`,
    `${ticket} eevee:file/photo.png`,
    `[unused]: ${ticket}`,
    `[text](https://example.org/${ticket})`,
    `[bad](${ticket}/1/123) [bad](${ticket}/report/R-000001)`,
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
  assert.deepEqual(extractMarkdownRefs(`Review\n${envelope}\n[link](${ticket}/2)`, "user"), [
    { kind: "ticket", ticketId },
    { kind: "ticket", ticketId, revision: 2 },
  ]);
});

test("workspace hints resolve indices, exact roots and unambiguous basenames", () => {
  const roots = ["C:\\dev\\app\\", "/src/docs", "/src/app"];
  assert.equal(resolveWorkspaceIndex(roots, "0"), 0);
  assert.equal(resolveWorkspaceIndex(roots, "3"), undefined);
  assert.equal(resolveWorkspaceIndex(roots, "/src/app"), 2);
  assert.equal(resolveWorkspaceIndex(roots, "DOCS"), 1);
  assert.equal(resolveWorkspaceIndex(roots, "app"), undefined);
});
