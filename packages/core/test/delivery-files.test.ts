import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage as reply } from "@earendil-works/pi-ai";
import {
  fauxResponses,
  isProjectQuiet,
  openTestProject,
  reviewReport,
  routerUpdateTicket,
  startTicket,
  waitFor,
} from "./project-fixture.ts";

test("delivered files are pinned to the workspace that holds them", async (t) => {
  const f = await openTestProject({
    setup: async (dir) => {
      await mkdir(join(dir, "draft", "out"), { recursive: true });
      await mkdir(join(dir, "final", "out"), { recursive: true });
      await writeFile(join(dir, "draft", "paper.md"), "draft\n");
      await writeFile(join(dir, "final", "out", "paper.md"), "final\n");
    },
    config: (dir) => ({ workspaces: [join(dir, "draft"), join(dir, "final")] }),
    responses: fauxResponses(() => reply("Checked.")),
  });
  t.after(() => f.close());
  const draft = join(f.dir, "draft");
  const final = join(f.dir, "final");
  const p = f.project;
  const { id, workerId } = await startTicket(p, { title: "Paper", prompt: "Check." });
  await waitFor(() => isProjectQuiet(p), "report");
  await reviewReport(p, id, workerId);
  const accept = async (artifacts: { title: string; path: string }[]) =>
    routerUpdateTicket(p, id, {
      status: "done",
      expectedRevision: (await p.tickets.get(id)).revision,
      acceptance: { reportWorkers: [workerId], artifacts },
    });

  await assert.rejects(accept([{ title: "Missing", path: "missing.md" }]), /missing\.md/);
  await assert.rejects(
    accept([{ title: "Outside", path: join(f.dir, "elsewhere.md") }]),
    /elsewhere\.md/,
  );
  const done = await accept([
    { title: "Draft", path: "paper.md" },
    { title: "Output", path: join(final, "out", "paper.md") },
    { title: "Labelled", path: "final/out/paper.md" },
  ]);
  assert.deepEqual(
    done.acceptance?.artifacts?.map(({ title, workspace, path }) => ({ title, workspace, path })),
    [
      { title: "Draft", workspace: draft, path: "paper.md" },
      { title: "Output", workspace: final, path: "out/paper.md" },
      { title: "Labelled", workspace: final, path: "out/paper.md" },
    ],
  );
});
