import assert from "node:assert/strict";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { describe, it } from "node:test";
import type { DocumentedComponent } from "../src/components.ts";
import { CATALOG, check, GUIDE, genuiMarkdown, REPLACEMENTS } from "../src/index.ts";

const corpus = new URL("./corpus/", import.meta.url);
const read = (file: string) => readFileSync(new URL(file, corpus), "utf8").replaceAll("\r\n", "\n");
const problems = (source: string) =>
  check(source, { catalog: CATALOG, replacements: REPLACEMENTS }).diagnostics.map(
    ({ message }) => message,
  );

describe("sample blocks", () => {
  for (const file of readdirSync(corpus).filter((name) => name.endsWith(".genui")))
    it(`${file} renders the expected content`, () => {
      const source = read(file);
      assert.deepEqual(problems(source), []);
      const expected = file.replace(/genui$/, "md");
      const text = `${genuiMarkdown(source, { locale: "en" })}\n`;
      if (process.env.UPDATE_CORPUS) writeFileSync(new URL(expected, corpus), text);
      assert.equal(text, read(expected));
    });
});

describe("the guide", () => {
  const pages = Object.entries({ index: GUIDE.index, main: GUIDE.main, ...GUIDE.topics });

  it("has examples that render without problems", () => {
    const examples = [
      ...pages.flatMap(([page, text]) =>
        [...text.matchAll(/^```genui\n([\s\S]*?)^```$/gm)].map(([, source = ""]) => [page, source]),
      ),
      ...Object.entries(CATALOG).flatMap(([tag, spec]) =>
        "example" in spec ? [[tag, spec.example]] : [],
      ),
    ];
    assert.ok(examples.length >= 12);
    for (const [where, source = ""] of examples) assert.deepEqual(problems(source), [], where);
  });

  it("holds everything the catalog says about a prop", () => {
    for (const [tag, spec] of Object.entries<DocumentedComponent>(CATALOG)) {
      const page = spec.topic === undefined ? GUIDE.main : new Map(pages).get(spec.topic);
      for (const [name, prop] of Object.entries(spec.props))
        for (const { doc } of [prop, ...Object.values(prop.fields ?? {})])
          if (doc !== undefined) assert.ok(page?.includes(doc), `${tag} ${name}: ${doc}`);
    }
  });

  it("has a page for every topic a component points to, and links to no other", () => {
    const topics = new Set(
      Object.values(CATALOG).flatMap((spec) => ("topic" in spec ? [spec.topic] : [])),
    );
    assert.deepEqual([...topics].sort(), Object.keys(GUIDE.topics).sort());
  });
});
