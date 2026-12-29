import assert from "node:assert/strict";
import { CATALOG, compile, createStateStore, render, type ViewNode } from "../src/index.ts";

type Node = Exclude<ViewNode, string>;

export function elements(tree: ViewNode, tag: string): Node[] {
  if (typeof tree === "string") return [];
  return [
    ...(tree.tag === tag ? [tree] : []),
    ...tree.children.flatMap((child) => elements(child, tag)),
  ];
}

export function interact(source: string, compiler = compile) {
  const calls: string[] = [];
  const errors: string[] = [];
  const state = createStateStore();
  const act = (text: string) => void calls.push(text);
  const draw = (text = source, partial = false) =>
    render(compiler(text, { partial }), {
      state,
      host: { useTicket: () => undefined, draft: act, open: act, copy: act },
      catalog: CATALOG,
      onDiagnostic: ({ message }) => errors.push(message),
    });
  function fire(tree: ViewNode, tag: string, event: string, value?: unknown) {
    const handler = elements(tree, tag)[0]?.props[event];
    assert.equal(typeof handler, "function", `${tag} has no ${event}`);
    (handler as (value?: unknown) => void)(value);
  }
  return { draw, fire, calls, errors, state };
}
