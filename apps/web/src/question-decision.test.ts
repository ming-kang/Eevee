import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const css = readFileSync(new URL("./styles/question-decision.css", import.meta.url), "utf8");

test("question navigation wraps whole controls instead of shrinking their labels", () => {
  assert.match(css, /\.question-footer\s*\{[^}]*\bflex-wrap\b/);
  assert.match(css, /\.question-nav\s*\{[^}]*\bflex-wrap\b/);
  assert.match(css, /\.question-progress\s*\{[^}]*\bshrink-0\b/);
  const buttons = /\.question-nav > :is\(\.button, \.primary\)\s*\{([^}]*)\}/.exec(css)?.[1] ?? "";
  assert.match(buttons, /\bshrink-0\b/);
  assert.match(buttons, /\bwhitespace-nowrap\b/);
  assert.doesNotMatch(buttons, /\b(?:min-w-0|shrink(?!-)|whitespace-normal)\b/);
});

test("Firefox keeps a label box when the Next button is reused to submit answers", () => {
  const source = readFileSync(new URL("./question-decision.tsx", import.meta.url), "utf8");
  const navigation = source.slice(source.indexOf('className="question-nav"'));
  const last = navigation.slice(navigation.indexOf("!last ?"));
  assert.match(last, /<span>\{t\("Next question"\)\}<\/span>/);
  assert.match(
    last,
    /<button\s+type="submit"\s+className="primary"\s+disabled=\{unavailable \|\| !answersComplete\(answers\)\}/,
  );
  assert.match(last, /<span>\{t\(action.busy \? "Submitting…" : "Submit answers"\)\}<\/span>/);
});
