import assert from "node:assert/strict";
import { test } from "node:test";
import { CATALOG, type DocumentedComponent } from "../packages/genui/src/components.ts";
import { GUIDE } from "../packages/genui/src/guide-text.ts";
import { buildGuideModule, readGuideModule } from "./generate-genui-guide.ts";

test("the bundled GenUI guide matches its templates and the component catalog", () => {
  const stale = "Run npm run generate:genui-guide.";
  assert.equal(readGuideModule(), buildGuideModule(), stale);
});

test("the short index points to bundled guides", () => {
  const paths = new Set(["genui", ...Object.keys(GUIDE.topics).map((name) => `genui/${name}`)]);
  const links = [...GUIDE.index.matchAll(/`eevee:guide\/([^`]+)`/g)];
  assert.ok(links.length > 1);
  for (const [, path] of links) assert.ok(path && paths.has(path), path);
});

test("nested drawing props stay in the topic", () => {
  const pages = new Map<string, string>(Object.entries(GUIDE.topics));
  for (const [tag, component] of Object.entries<DocumentedComponent>(CATALOG)) {
    if (!component.within || !component.topic) continue;
    const signature = `\`${tag} `;
    assert.ok(!GUIDE.main.includes(signature), tag);
    assert.ok(pages.get(component.topic)?.includes(signature), tag);
  }
});
