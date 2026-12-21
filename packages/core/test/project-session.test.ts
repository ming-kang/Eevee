import assert from "node:assert/strict";
import { test } from "node:test";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NotesIndexDoc, ProjectIndexDoc, TicketIndexDoc } from "../src/docs.ts";
import { ProjectIdentityDoc } from "../src/project-session.ts";
import { openTestProject } from "./project-fixture.ts";

test("the project owner and all indexes share the initial durable commit", async (t) => {
  const fixture = await openTestProject();
  t.after(() => fixture.close());
  await fixture.restart(async (storage) => {
    const documents = await Promise.all(
      [ProjectIdentityDoc, ProjectIndexDoc, TicketIndexDoc, NotesIndexDoc].map(async (token) => {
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
  assert.equal(project?.lastNote, 0);
  assert.equal(project?.lastQuestion, 0);
  assert.equal((await harness.snapshot(TicketIndexDoc, BACKGROUND_CONTEXT))?.lastTicket, 0);
  assert.equal((await fixture.project.router.work.create({ title: "before" })).id, "t-1");
  await fixture.restart();
  assert.equal((await fixture.project.router.work.create({ title: "after" })).id, "t-2");
});

for (const fault of [
  "version",
  "owner",
  "project",
  "tickets",
  "notes",
  "counter",
  "note count",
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
      await fixture.project.router.work.create({ title: "Existing" });
    await fixture.project.harness.commit(async (tx) => {
      switch (fault) {
        case "version":
          (await tx.doc(ProjectIdentityDoc)).version = 0;
          break;
        case "owner":
          await tx.retireDoc(ProjectIdentityDoc);
          break;
        case "project":
          await tx.retireDoc(ProjectIndexDoc);
          break;
        case "tickets":
          await tx.retireDoc(TicketIndexDoc);
          break;
        case "notes":
          await tx.retireDoc(NotesIndexDoc);
          break;
        case "note count":
          (await tx.doc(ProjectIndexDoc)).lastNote = 2;
          break;
        case "question gap":
          (await tx.doc(ProjectIndexDoc)).lastQuestion = 2;
          break;
        case "ticket rollback":
          (await tx.doc(TicketIndexDoc)).lastTicket = 0;
          break;
        case "counter":
          (await tx.doc(ProjectIndexDoc)).lastNote = -1;
          break;
      }
    }, BACKGROUND_CONTEXT);
    await assert.rejects(fixture.restart(), /session version|session ownership|serial counter/);
    assert.equal(verified, 1);
  });
}
