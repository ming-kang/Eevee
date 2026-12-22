import assert from "node:assert/strict";
import { test } from "node:test";
import { knownFileType, mimeForFilename } from "../src/index.ts";

test("project files without a usual extension are still text", () => {
  for (const name of ["Makefile", "LICENSE", ".gitignore", ".env", ".env.production", ".npmrc"])
    assert.equal(mimeForFilename(name), "text/plain", name);
  assert.equal(mimeForFilename("theme.SCSS"), "text/css");
  assert.equal(mimeForFilename("bundle.zip"), "application/zip");
});

test("an unfamiliar name is left for its contents to decide", () => {
  assert.equal(mimeForFilename("notes.xyz"), "application/octet-stream");
  for (const name of ["Makefile", ".gitignore", "notes.xyz"])
    assert.equal(knownFileType(name), undefined, name);
});
