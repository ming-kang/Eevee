import assert from "node:assert/strict";
import test from "node:test";
import {
  AssetId,
  isAnnotation,
  type ProjectId as Project,
  ProjectId,
  TicketId,
  WorkerId,
} from "@eevee/protocol";
import { composePrompt } from "../../composer/draft-model.ts";
import { entryNumber, sourceRoute } from "../../lib/annotation-route.ts";
import { formatHash, parseHash } from "../../route.ts";
import { entryTop, linkedEntry, messageAnnotation } from "./locations.ts";
import {
  commandTailLabel,
  messageAttachments,
  messageText,
  splitPastedSegments,
} from "./messages.ts";

const projectId: Project = ProjectId.parse("p-43e621adb6");
const ticketId = TicketId.from(4);
const workerId = WorkerId.from(7);
const router = { kind: "router" } as const;
const worker = { kind: "worker", ticketId, workerId } as const;

test("UTF-16 offsets invert the Composer's exact prompt order across thresholds, emoji and repeated blocks", () => {
  let seed = 123457;
  function random(max: number) {
    seed = (seed * 48271) % 2147483647;
    return seed % max;
  }
  const repeated = "一\r\n😀\n\n🙃\n\n";
  const bodies = [
    "",
    repeated,
    "\n",
    "字".repeat(29999),
    "😀".repeat(15000),
    `  ${repeated}${"A".repeat(30001)}${repeated}\n`,
  ];
  for (let i = 0; i < 120; i++) {
    const body = bodies[i % bodies.length] ?? "";
    const pastes = Array.from({ length: random(7) }, (_, ix) => ({
      name: `Example-${ix % 2}`,
      text: repeated.repeat(random(12)),
    }));
    const prompt = composePrompt(
      body,
      pastes.map((p) => p.text),
    );
    const result = splitPastedSegments(
      prompt,
      pastes.map((p) => ({ name: p.name, length: p.text.length })),
    );
    assert.equal(result.bodyText, body);
    assert.deepEqual(result.items, pastes);
  }
  for (const length of [-1, 2, 3, 7, Infinity])
    assert.deepEqual(splitPastedSegments("hello", [{ name: "paste", length }]), {
      bodyText: "hello",
      items: [],
    });
  assert.deepEqual(splitPastedSegments("raw\n\ntext"), { bodyText: "raw\n\ntext", items: [] });
});

test("copy preserves the original message and carries selected files by root link", () => {
  const text = "[短写](eevee:ws-1/only.md)\n\n  *raw*";
  assert.equal(messageText({ kind: "assistant", key: "x", streaming: false, text }), text);
  assert.equal(
    messageText({
      kind: "user",
      key: "y",
      content: text,
      bodyText: text,
      items: [],
      input: {
        text,
        annotations: [{ source: { kind: "file", workspace: "ws-1", path: "only.md" } }],
        files: [{ kind: "workspace", workspace: "ws-2", path: "文 件.md" }],
      },
    }),
    `eevee:ws-1/only.md\n\n${text}\n\neevee:ws-2/%E6%96%87%20%E4%BB%B6.md`,
  );
});

test("inline workspace mentions hide only the exact visible duplicate", () => {
  const file = { kind: "workspace", workspace: "work", path: "same.txt" } as const;
  const other = { ...file, workspace: "ws-1" } as const;
  const text = "检查@work/same.txt。";
  const input = { text, files: [file, other] };
  const result = messageAttachments(projectId, input, [], "image");
  assert.deepEqual(result.files, [other]);
  assert.equal(
    messageText({ kind: "user", key: "a", content: text, bodyText: text, items: [], input }),
    `${text}\n\neevee:ws-1/same.txt`,
  );
  const paste = {
    ...input,
    text: `body\n\n${text}`,
    pastes: [{ name: "block", length: text.length }],
  };
  assert.deepEqual(messageAttachments(projectId, paste, [], "image").files, [file, other]);
});

test("only same-project blobs or inline image data are used; asset images replace corresponding model previews", () => {
  const id = AssetId.from(1);
  const img = { type: "image", mimeType: "image/png" };
  const good = `/api/projects/${projectId}/blobs/${"f".repeat(64)}`;
  const content = [
    { ...img, data: "AA==" },
    { ...img, blobUrl: good },
    { ...img, blobUrl: `${good}/invalid` },
    { ...img, blobUrl: "https://example.invalid/blob" },
  ];
  const plain = messageAttachments(projectId, undefined, content, "image");
  assert.deepEqual(
    plain.images.map((i) => i.src),
    ["data:image/png;base64,AA==", good],
  );
  const { images, files } = messageAttachments(
    projectId,
    {
      text: "",
      files: [
        { kind: "asset", name: "a.png", assetId: id, mimeType: "image/png", size: 1 },
        { kind: "workspace", path: "foo.txt", workspace: "ws-1" },
      ],
    },
    content,
    "image",
  );
  assert.deepEqual(images, [{ name: "a.png", src: `/api/projects/${projectId}/assets/${id}` }]);
  assert.equal(files.length, 1);
});

test("command summaries retain meaningful executable names and trailing arguments", () => {
  assert.equal(
    commandTailLabel(
      "cd /project && env EEVEE_HOME=tmp node --conditions=eevee-source --test apps/web/src/chat.test.ts --report",
    ),
    "chat.test.ts --report",
  );
  assert.equal(
    commandTailLabel('python "C:\\User Files\\a\\script.py" --dark'),
    "script.py --dark",
  );
  const label = commandTailLabel(`node scripts/check.mjs ${"x".repeat(100)} --strict`);
  assert.match(label, /^check\.mjs/);
  assert.match(label, /--strict$/);
});

test("annotations route to the HEAD side, file lines, tickets and the originating agent, not the other pane", () => {
  const old = sourceRoute(projectId, {
    source: {
      kind: "file",
      workspace: "ws-1",
      path: "a b/abc.ts",
      revision: "HEAD",
      start: 5,
      end: 12,
    },
  });
  assert.ok(old);
  assert.deepEqual(parseHash(formatHash(old)), {
    projectId,
    view: "file",
    ws: "ws-1",
    path: "a b/abc.ts",
    revision: "HEAD",
    mode: "diff",
    line: "5-12",
  });
  const single = sourceRoute(projectId, {
    source: { kind: "file", workspace: "ws-1", path: "abc.ts", start: 3, end: 3 },
  });
  assert.equal(single?.line, "3");
  assert.equal(single?.mode, "source");
  assert.deepEqual(
    sourceRoute(projectId, { source: { kind: "ticket", ticketId, title: "context" } }),
    { projectId, view: "ticket", ticketId },
  );
  for (const owner of [router, worker]) {
    const quote = messageAnnotation(owner, owner.kind === "worker" ? 7 : 1, 35, "selected text");
    assert.equal(isAnnotation(quote), true);
    const target = sourceRoute(projectId, quote);
    assert.ok(target);
    assert.equal(linkedEntry(target, owner), 35);
    assert.equal(linkedEntry(target, owner.kind === "worker" ? router : worker), undefined);
    assert.equal(target.workerId, owner.kind === "worker" ? workerId : undefined);
  }
  assert.equal(linkedEntry({ projectId, view: "history", entry: "35" }, router), undefined);
  assert.equal(linkedEntry({ projectId, view: "history", panel: "chat", entry: "35" }, router), 35);
  for (const value of ["0", "-1", "2.3", "12abc", "9007199254740993"])
    assert.equal(entryNumber(value), undefined);
});

test("entry jumps put the top edge just past the 30% reading line", () => {
  for (const height of [200, 441, 534, 887]) {
    const offset = 1824.3;
    const delta = offset - entryTop(offset, height) - height * 0.3;
    assert.ok(delta <= 0 && delta >= -1.51);
  }
});
