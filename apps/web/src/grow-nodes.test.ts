import assert from "node:assert/strict";
import test from "node:test";
import { applyStreamingHtml, type StreamingHtmlDom } from "./grow-nodes.ts";

type Spec = [tag: string, text: string, attrs?: Record<string, string>];

type Fixture = {
  nodeType: number;
  nodeName: string;
  childNodes: Fixture[];
  parentNode: Fixture | null;
  data: string;
  writes: number;
  attrs: Record<string, string>;
  attributes: { name: string; value: string }[];
  ownerDocument: unknown;
  append(item: Fixture): void;
  replaceChildren(item: Fixture): void;
  remove(): void;
  replaceWith(item: Fixture): void;
  appendData(text: string): void;
  getAttribute(name: string): string | null;
  setAttribute(name: string, value: string): void;
  removeAttribute(name: string): void;
  hasAttribute(name: string): boolean;
};

function makeNode(
  nodeType: number,
  nodeName: string,
  ownerDocument: unknown,
  text = "",
  attrs: Record<string, string> = {},
): Fixture {
  const node: Fixture = {
    nodeType,
    nodeName,
    childNodes: [],
    parentNode: null,
    data: nodeType === 3 ? text : "",
    writes: 0,
    attrs: { ...attrs },
    ownerDocument,
    get attributes() {
      return Object.entries(node.attrs).map(([name, value]) => ({ name, value }));
    },
    appendData(value: string) {
      node.writes += 1;
      node.data += value;
    },
    getAttribute(name) {
      return node.attrs[name] ?? null;
    },
    setAttribute(name, value) {
      node.attrs[name] = value;
    },
    removeAttribute(name) {
      delete node.attrs[name];
    },
    hasAttribute(name) {
      return name in node.attrs;
    },
    append(item) {
      const items = item.nodeType === 11 ? item.childNodes.splice(0) : [item];
      for (const child of items) {
        child.remove();
        child.parentNode = node;
        node.childNodes.push(child);
      }
    },
    replaceChildren(item) {
      for (const child of node.childNodes) child.parentNode = null;
      node.childNodes = [];
      node.append(item);
    },
    remove() {
      if (!node.parentNode) return;
      const siblings = node.parentNode.childNodes;
      siblings.splice(siblings.indexOf(node), 1);
      node.parentNode = null;
    },
    replaceWith(item) {
      if (!node.parentNode) return;
      const parent = node.parentNode;
      const index = parent.childNodes.indexOf(node);
      item.remove();
      parent.childNodes[index] = item;
      item.parentNode = parent;
      node.parentNode = null;
    },
  };
  if (nodeType === 3) {
    const textNode = node;
    Object.defineProperty(textNode, "nodeValue", {
      get: () => textNode.data,
      set: (value: string) => {
        textNode.writes += 1;
        textNode.data = value;
      },
    });
  }
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text && nodeType !== 3) node.append(makeNode(3, "#text", ownerDocument, text));
  return node;
}

function cloneFixture(node: Fixture, doc: unknown): Fixture {
  const copy = makeNode(node.nodeType, node.nodeName, doc, node.data, node.attrs);
  for (const child of node.childNodes) copy.append(cloneFixture(child, doc));
  return copy;
}

function makeWorld(specs: Record<string, Spec>) {
  const doc = {
    importNode: (node: Fixture) => cloneFixture(node, doc),
    createDocumentFragment: () => makeNode(11, "#fragment", doc),
    createElement: () => {
      const content = makeNode(11, "#fragment", doc);
      return {
        content,
        set innerHTML(value: string) {
          content.replaceChildren(makeNode(11, "#fragment", doc));
          for (const key of value.split("\n")) {
            if (!key) continue;
            const spec = specs[key];
            assert.ok(spec, `unknown fixture block ${key}`);
            content.append(makeNode(1, spec[0].toUpperCase(), doc, spec[1], spec[2]));
          }
        },
      };
    },
  };
  const root = makeNode(1, "DIV", doc);
  const textOf = (n: Fixture): string =>
    n.nodeType === 3 ? n.data : n.childNodes.map(textOf).join("");
  return {
    root: root as unknown as Element,
    apply(html: string, lockedHtml: string, prev?: StreamingHtmlDom) {
      const next = applyStreamingHtml(root as unknown as Element, html, lockedHtml, prev);
      assert.equal(root.childNodes.length, next.lockedCount + next.tailBefore.childNodes.length);
      return next;
    },
    elements() {
      return root.childNodes;
    },
    find(text: string) {
      const found = root.childNodes.find((n) => textOf(n) === text);
      assert.ok(found, `missing block ${text}`);
      return found;
    },
    texts(html: string) {
      return html
        .split("\n")
        .filter(Boolean)
        .map((key) => specs[key]?.[1]);
    },
  };
}

test("tail-to-locked promotion keeps live node, text node and selection intact", () => {
  const w = makeWorld({
    H: ["h1", "Title"],
    A: ["div", "Alpha", { "aria-expanded": "false" }],
    B: ["div", "Beta"],
    C: ["div", "Gamma"],
  });
  let state = w.apply("H\nA\nB\n", "H\n");
  const divA = w.find("Alpha");
  const divB = w.find("Beta");
  const textA = divA.childNodes[0];
  assert.ok(textA);
  divA.setAttribute("aria-expanded", "true");
  const selection = { node: textA, start: 0, end: 5 };

  state = w.apply("H\nA\nB\nC\n", "H\nA\n", state);
  assert.ok(w.elements().indexOf(divA) < state.lockedCount);
  assert.equal(divA.getAttribute("aria-expanded"), "true");
  assert.equal(divA.childNodes[0], textA);
  assert.equal(textA.writes, 0, "promoted text node was never rewritten");
  assert.ok(w.elements().indexOf(divB) >= state.lockedCount);
  assert.ok(w.elements().includes(divB));

  state = w.apply("H\nA\nB\nC\n", "H\nA\nB\n", state);
  assert.ok(w.elements().indexOf(divB) < state.lockedCount);
  assert.equal(textA.writes, 0);
  assert.equal(selection.node.parentNode?.parentNode, w.root);
  assert.equal(selection.node.data.slice(selection.start, selection.end), "Alpha");
});

test("non-prefix invalidation and rollback reuse unrelated nodes and selection", () => {
  const w = makeWorld({
    M0: ["p", "x", { "data-pending-math": "1" }],
    M1: ["p", "x", { class: "katex" }],
    U: ["p", "Unrelated", { "aria-expanded": "false" }],
    T1: ["p", "Tail 1"],
    T2: ["p", "Tail 2"],
    T3: ["p", "Tail 3"],
  });
  const first = w.apply("M0\nU\nT1\nT2\n", "M0\nU\n");
  const unrelated = w.find("Unrelated");
  const textU = unrelated.childNodes[0];
  assert.ok(textU);
  unrelated.setAttribute("aria-expanded", "true");
  const selection = { node: textU, start: 0, end: 5 };

  const second = w.apply("M1\nU\nT1\nT2\nT3\n", "M1\nU\n", first);
  assert.ok(w.elements().includes(unrelated), "unrelated locked node kept on invalidation");
  assert.equal(unrelated.getAttribute("aria-expanded"), "true");
  assert.equal(w.find("x").getAttribute("class"), "katex");
  assert.deepEqual(
    w.elements().map((n) => (n.nodeType === 1 ? (n.childNodes[0]?.data ?? "") : "")),
    w.texts("M1\nU\nT1\nT2\nT3\n"),
  );

  w.apply("M1\nU\nT1\n", "M1\n", second);
  assert.equal(unrelated.parentNode, w.root as unknown as Fixture);
  assert.equal(unrelated.childNodes[0], textU);
  assert.equal(unrelated.getAttribute("aria-expanded"), "true");
  assert.equal(selection.node.data.slice(selection.start, selection.end), "Unrel");
  assert.deepEqual(
    w.elements().map((n) => n.childNodes[0]?.data ?? ""),
    ["x", "Unrelated", "Tail 1"],
  );
});
