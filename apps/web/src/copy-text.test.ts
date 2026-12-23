import assert from "node:assert/strict";
import { test } from "node:test";
import { copyText } from "./copy-text.ts";
import { currentToasts } from "./toast.ts";

test("copying says whether it worked", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const clipboard = { writeText: async (_text: string) => {} };
  Object.defineProperty(navigator, "clipboard", { value: clipboard, configurable: true });
  t.after(() => Reflect.deleteProperty(navigator, "clipboard"));
  const shown = () => currentToasts().map(({ key, tone }) => [key, tone]);

  await copyText("src/app.ts", "Path copied");
  assert.deepEqual(shown(), [["Path copied", undefined]]);

  t.mock.method(clipboard, "writeText", () => Promise.reject(new Error("denied")));
  await copyText("src/app.ts", "Path copied");
  assert.deepEqual(shown().at(-1), ["Copy failed", "error"]);
});
