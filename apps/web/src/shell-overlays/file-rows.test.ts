import assert from "node:assert/strict";
import test from "node:test";
import { ProjectId, TicketId, type WorkspaceKey } from "@eevee/protocol";
import { fileNameParts } from "../lib/file-name.ts";
import {
  buildCommandResults,
  type CommandContext,
  type FileResultDetail,
} from "./command-results.ts";
import {
  createHighlighter,
  fileAccessibleLabel,
  fileHighlightWords,
  highlightFilename,
  highlightParts,
  trailEntries,
} from "./file-rows.ts";
import { labels } from "./labels.ts";

const projectId = ProjectId.parse("p-12345678-1234-4567-8123-abcdef012345");

test("fileHighlightWords follows path query and ignores line suffix, then highlightParts marks matches", () => {
  assert.deepEqual(fileHighlightWords("043:4"), ["043"]);
  assert.deepEqual(fileHighlightWords(" 候车室  043 "), ["候车室", "043"]);
  assert.deepEqual(fileHighlightWords("src/录音 043"), ["src", "录音", "043"]);
  assert.deepEqual(fileHighlightWords(""), []);

  const parts = highlightParts("ABC-043-abc.txt", ["abc", "043"]);
  assert.deepEqual(parts, [
    { text: "ABC", hit: true },
    { text: "-", hit: false },
    { text: "043", hit: true },
    { text: "-", hit: false },
    { text: "abc", hit: true },
    { text: ".txt", hit: false },
  ]);
  assert.deepEqual(highlightParts("无匹配.txt", ["043"]), [{ text: "无匹配.txt", hit: false }]);
});

test("highlightFilename keeps cross-boundary, extension and full-name highlights intact across head and tail", () => {
  const name = "老车站访谈录音稿-043.txt";
  const { head: expectedHead, tail: expectedTail } = fileNameParts(name);
  assert.ok(expectedTail.length > 0);

  const cross = highlightFilename(name, createHighlighter(["录音稿-043"]));
  assert.equal(cross.head.map((part) => part.text).join(""), expectedHead);
  assert.equal(cross.tail.map((part) => part.text).join(""), expectedTail);
  assert.equal(cross.head.at(-1)?.text, "录音稿");
  assert.equal(cross.head.at(-1)?.hit, true);
  assert.equal(cross.tail[0]?.text, "-043");
  assert.equal(cross.tail[0]?.hit, true);

  const extQuery = highlightFilename(name, createHighlighter(fileHighlightWords("043.txt")));
  assert.deepEqual(extQuery.tail, [
    { text: "-", hit: false },
    { text: "043.txt", hit: true },
  ]);
  assert.deepEqual(extQuery.head, [{ text: expectedHead, hit: false }]);

  const fullQuery = highlightFilename(name, createHighlighter(fileHighlightWords(name)));
  assert.deepEqual(fullQuery.head, [{ text: expectedHead, hit: true }]);
  assert.deepEqual(fullQuery.tail, [{ text: expectedTail, hit: true }]);

  const short = highlightFilename("Makefile", createHighlighter(fileHighlightWords("makefile")));
  assert.deepEqual(short.head, [{ text: "Makefile", hit: true }]);
  assert.deepEqual(short.tail, []);
  const mdFull = highlightFilename("README.md", createHighlighter(fileHighlightWords("README.md")));
  assert.equal(mdFull.head.map((part) => part.text).join(""), fileNameParts("README.md").head);
  assert.equal(mdFull.tail.map((part) => part.text).join(""), fileNameParts("README.md").tail);
  assert.ok([...mdFull.head, ...mdFull.tail].every((part) => part.hit));

  const emoji = `${"录音🎙️".repeat(8)}-108.wav`;
  const emojiParts = highlightFilename(emoji, createHighlighter(["108.wav"]));
  assert.equal([...emojiParts.head, ...emojiParts.tail].map((part) => part.text).join(""), emoji);
  assert.equal(emojiParts.tail.map((part) => part.text).join(""), fileNameParts(emoji).tail);
});

test("createHighlighter reuses one matcher safely across repeated calls and accessible label stays complete", () => {
  const highlight = createHighlighter(["043", "候车室"]);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(highlight("候车室-043.txt"), [
      { text: "候车室", hit: true },
      { text: "-", hit: false },
      { text: "043", hit: true },
      { text: ".txt", hit: false },
    ]);
  }
  assert.deepEqual(createHighlighter([])("纯文本"), [{ text: "纯文本", hit: false }]);
  const detail: FileResultDetail = {
    name: "长核对稿-043.txt",
    line: "123456789-123456789",
    rootLabel: "前缀相同且较长的项目甲/录音",
    dir: "候车室/逐字稿",
    segments: ["候车室", "逐字稿"],
    keySegments: [true, false],
  };
  assert.equal(
    fileAccessibleLabel(detail, "长核对稿-043.txt:123456789-123456789"),
    "长核对稿-043.txt:123456789-123456789 · 前缀相同且较长的项目甲/录音 · 候车室/逐字稿",
  );
});

test("trailEntries builds unique prefix keys and separator flags even with repeated folder names", () => {
  assert.deepEqual(trailEntries(["a", "b", "a"], [false, true]), [
    { key: "a", segment: "a", separator: false, keyDir: false },
    { key: "a/b", segment: "b", separator: true, keyDir: true },
    { key: "a/b/a", segment: "a", separator: true, keyDir: false },
  ]);
});

test("file results carry relative trail, unique root label, line and distinguishing segments only for same-name peers", () => {
  const longA = "D:/手记/第一辑/田野调查/2024/城南片区/复访/录音";
  const longB = "D:/手记/第一辑/田野调查/2024/城南片区/初访/录音";
  const roots = [
    { key: "ws-a", path: longA },
    { key: "ws-b", path: longB },
    { key: "ws-c", path: "/elsewhere/城南片区/补访/录音" },
  ];
  const sub = "城南口述史/第三章/老车站";
  const mk = (workspace: WorkspaceKey, dir: string, name: string) => {
    const path = dir ? `${dir}/${name}` : name;
    return {
      workspace,
      path,
      name,
      dir: dir ? `录音/${dir}` : "录音",
      label: `录音/${path}`,
    };
  };
  const files = [
    mk("ws-a", `${sub}/候车室/逐字稿`, "老车站访谈录音稿-043.txt"),
    mk("ws-b", `${sub}/候车室/逐字稿`, "老车站访谈录音稿-043.txt"),
    mk("ws-a", `${sub}/月台/逐字稿`, "老车站访谈录音稿-043.txt"),
    mk("ws-b", `${sub}/候车室/补录/迁站时间与钟楼档案交叉核对/逐字稿`, "老车站访谈补录稿-043.txt"),
  ];
  const context: CommandContext = {
    route: { projectId, view: "board" },
    mode: "quick-open",
    scheme: "light",
    projects: [{ id: projectId, title: "口述史" }],
    roots,
    files,
  };
  const items = buildCommandResults("043", context, labels["zh-CN"]);
  assert.equal(items.filter((item) => item.file).length, 4);

  const inHallA = items.find(
    (item) => item.file?.dir === `${sub}/候车室/逐字稿` && item.file.rootLabel === "复访/录音",
  );
  assert.ok(inHallA?.file);
  assert.equal(inHallA.file.name, "老车站访谈录音稿-043.txt");
  assert.deepEqual(inHallA.file.segments, ["城南口述史", "第三章", "老车站", "候车室", "逐字稿"]);
  assert.deepEqual(inHallA.file.keySegments, [false, false, false, true, false]);
  assert.ok(!inHallA.detail?.includes("录音/城南"));

  const longTrail = items.find((item) => item.file?.dir.includes("补录"));
  assert.equal(longTrail?.file?.rootLabel, "初访/录音");
  assert.ok(longTrail?.file?.keySegments.every((flag) => !flag));

  const firstRoot = roots[0];
  assert.ok(firstRoot);
  const singleRootItems = buildCommandResults(
    "043",
    { ...context, roots: [firstRoot] },
    labels["zh-CN"],
  );
  assert.ok(singleRootItems.every((item) => item.file && item.file.rootLabel === undefined));

  const tabItems = buildCommandResults(
    "Case",
    {
      ...context,
      openFiles: [{ projectId, view: "file", ws: "ws-c", path: "src/Case.ts" }],
    },
    labels["zh-CN"],
  );
  const tabRoot = tabItems[0]?.file;
  assert.equal(tabRoot?.rootLabel, "补访/录音");
  assert.deepEqual(tabRoot?.segments, ["src"]);

  const rootOnly = buildCommandResults(
    "README",
    { ...context, files: [mk("ws-a", "", "README.md")] },
    labels["zh-CN"],
  )[0]?.file;
  assert.deepEqual(rootOnly?.segments, []);
  assert.deepEqual(rootOnly?.keySegments, []);

  const uniqueName = buildCommandResults(
    "044",
    { ...context, files: [mk("ws-a", `${sub}/月台/逐字稿`, "独立命名访谈-044.txt")] },
    labels["zh-CN"],
  )[0]?.file;
  assert.ok(uniqueName);
  assert.ok(uniqueName.keySegments.every((flag) => !flag));

  const ranged = buildCommandResults("043:4-7", context, labels["zh-CN"])[0];
  assert.equal(ranged?.file?.line, "4-7");
  assert.equal(ranged?.file?.name, "老车站访谈录音稿-043.txt");
  const route = ranged?.operation.kind === "go" ? ranged.operation.route : undefined;
  assert.ok(route?.view === "file" && route.line === "4-7");
});

test("multi-segment distinguishing root suffixes stay intact and non-file results never use file layout", () => {
  const roots = [
    { key: "ws-x", path: "/data/项目资料/城南/甲组/共享/录音" },
    { key: "ws-y", path: "/data/项目资料/城南/乙组/共享/录音" },
  ];
  const sharedDir = "一级/二级/三级/四级/五级目录名称较长/逐字稿";
  const items = buildCommandResults(
    "笔记",
    {
      route: { projectId, view: "board" },
      mode: "commands",
      scheme: "dark",
      projects: [{ id: projectId, title: "Current" }],
      roots,
      files: [
        {
          workspace: "ws-x",
          path: `${sharedDir}/笔记-1.txt`,
          name: "笔记-1.txt",
          dir: `录音/${sharedDir}`,
          label: `录音/${sharedDir}/笔记-1.txt`,
        },
      ],
      tickets: [{ id: TicketId.from(1), title: "笔记工单", updatedAt: 1 }],
    },
    labels["zh-CN"],
  );
  const file = items.find((item) => item.file)?.file;
  assert.ok(file);
  assert.equal(file.rootLabel, "甲组/共享/录音");
  assert.deepEqual(file.segments, ["一级", "二级", "三级", "四级", "五级目录名称较长", "逐字稿"]);
  assert.ok(file.keySegments.every((flag) => !flag));
  for (const item of items) {
    if (!item.id.startsWith("file:")) assert.equal(item.file, undefined);
  }
});
