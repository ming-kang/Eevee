import assert from "node:assert/strict";
import { test } from "node:test";
import {
  closeArtifactPreview,
  getArtifactPreviewSnapshot,
  openArtifactPreview,
  subscribeArtifactPreview,
} from "../src/lib/artifact-preview-host.ts";

test("artifact-preview-host broadcasts open and close transitions to subscribers", () => {
  closeArtifactPreview();
  const seen: Array<string | undefined> = [];
  const unsubscribe = subscribeArtifactPreview(() => {
    seen.push(getArtifactPreviewSnapshot()?.kind);
  });

  try {
    assert.equal(getArtifactPreviewSnapshot(), undefined);

    openArtifactPreview({ kind: "svg", code: "<svg></svg>", title: "Diagram" });
    assert.equal(getArtifactPreviewSnapshot()?.kind, "svg");
    assert.equal(getArtifactPreviewSnapshot()?.title, "Diagram");

    openArtifactPreview({ kind: "mermaid", code: "graph TD; A-->B;" });
    assert.equal(getArtifactPreviewSnapshot()?.kind, "mermaid");

    closeArtifactPreview();
    assert.equal(getArtifactPreviewSnapshot(), undefined);
    closeArtifactPreview();

    assert.deepEqual(seen, ["svg", "mermaid", undefined]);
  } finally {
    unsubscribe();
    closeArtifactPreview();
  }
});
