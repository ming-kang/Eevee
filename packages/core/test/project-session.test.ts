import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ProjectIndexDoc, TicketIndexDoc } from "../src/docs.ts";
import { openTestProject } from "./project-fixture.ts";

test("the project owner and all indexes share the initial durable commit", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  await fixture.restart(async (storage) => {
    const documents = await Promise.all(
      [ProjectIndexDoc, TicketIndexDoc].map(async (token) => {
        const record = await storage.findDocument(
          { scope: { kind: "session" }, kind: token.definition.kind },
          "current",
          BACKGROUND_CONTEXT,
        );
        assert.ok(record);
        return record;
      }),
    );
    assert.equal(new Set(documents.map((record) => record.createdAt)).size, 1);
  });
  const { harness } = fixture.project;
  const project = await harness.snapshot(ProjectIndexDoc, BACKGROUND_CONTEXT);
  assert.equal(project?.projectId, (await fixture.project.snapshot()).projectId);
  assert.equal(project?.lastQuestion, 0);
  assert.equal((await harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket, 0);
  assert.equal((await fixture.project.router.work.create({ content: "# before\n" })).id, "t-1");
  await fixture.restart();
  assert.equal((await fixture.project.router.work.create({ content: "# after\n" })).id, "t-2");
});

for (const fault of [
  "owner",
  "project",
  "tickets",
  "counter",
  "question gap",
  "ticket rollback",
] as const) {
  test(`a damaged ${fault} cannot reset the namespace on direct Core reopen`, async (t) => {
    let verified = 0;
    const fixture = await openTestProject({
      project: {
        onSessionVerified: () => {
          verified++;
        },
      },
    });
    t.after(() => fixture.close());
    if (fault === "ticket rollback")
      await fixture.project.router.work.create({ content: "# Existing\n" });
    await fixture.project.harness.commit(async (tx) => {
      switch (fault) {
        case "owner":
          delete (await tx.doc(ProjectIndexDoc)).projectId;
          break;
        case "project":
          await tx.retireDoc(ProjectIndexDoc);
          break;
        case "tickets":
          await tx.retireDoc(TicketIndexDoc);
          break;
        case "question gap":
          (await tx.doc(ProjectIndexDoc)).lastQuestion = 2;
          break;
        case "ticket rollback":
          (await tx.doc(TicketIndexDoc)).lastTicket = 0;
          break;
        case "counter":
          (await tx.doc(ProjectIndexDoc)).lastQuestion = -1;
          break;
      }
    }, BACKGROUND_CONTEXT);
    await assert.rejects(fixture.restart(), /session ownership|serial counter/);
    assert.equal(verified, 1);
  });
}
