import assert from "node:assert/strict";
import test from "node:test";
import { completionTabEnter } from "./completion-model.ts";

test("Tab without a candidate leaves focus free while searching and after no-match", () => {
  for (const loading of [true, false])
    assert.equal(
      completionTabEnter(
        { tab: true, repeat: false, newline: false },
        { hasChoice: false, loading },
      ),
      "pass",
    );
});

test("loading Enter without a candidate closes the menu without sending or selecting; newline stays newline", () => {
  assert.equal(
    completionTabEnter(
      { tab: false, repeat: false, newline: false },
      { hasChoice: false, loading: true },
    ),
    "close",
  );
  assert.equal(
    completionTabEnter(
      { tab: false, repeat: false, newline: true },
      { hasChoice: false, loading: true },
    ),
    "pass",
  );
});

test("settled zero-result Enter and choice selection, repeat and Tab picking keep prior behavior", () => {
  assert.equal(
    completionTabEnter(
      { tab: false, repeat: false, newline: false },
      { hasChoice: false, loading: false },
    ),
    "pass",
  );
  for (const loading of [true, false]) {
    assert.equal(
      completionTabEnter(
        { tab: false, repeat: false, newline: false },
        { hasChoice: true, loading },
      ),
      "pick",
    );
    assert.equal(
      completionTabEnter(
        { tab: false, repeat: true, newline: false },
        { hasChoice: true, loading },
      ),
      "swallow",
    );
    assert.equal(
      completionTabEnter(
        { tab: true, repeat: false, newline: false },
        { hasChoice: true, loading },
      ),
      "pick",
    );
  }
});
