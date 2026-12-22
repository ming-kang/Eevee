const BLOCKS = new Set(
  "p h1 h2 h3 h4 h5 h6 ul ol li dl dt dd blockquote pre table thead tbody tr td th".split(" "),
);
const INLINE = new Set("a br code em strong b i s u sub sup".split(" "));
const DROPPED = new Set("script style template iframe object embed svg math".split(" "));
const EXTERNAL = /^(?:https?|mailto):/i;
const PICTURE = /^data:image\/(?:png|jpeg|gif|webp|bmp);base64,/i;

export const WORD_ID = "word-";

export type WordRule =
  | { readonly as: "drop" }
  | { readonly as: "unwrap" }
  | { readonly as: "text"; readonly text: string }
  | { readonly as: "element"; readonly attributes: Readonly<Record<string, string>> };

const span = (value: string | null) =>
  value !== null && /^[1-9]\d{0,2}$/.test(value) ? value : undefined;

const present = (attributes: Readonly<Record<string, string | undefined>>) =>
  Object.fromEntries(
    Object.entries(attributes).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );

export function wordRule(tag: string, read: (name: string) => string | null): WordRule {
  if (DROPPED.has(tag)) return { as: "drop" };
  const id = read("id")?.startsWith(WORD_ID) ? (read("id") ?? undefined) : undefined;
  if (tag === "img") {
    const alt = read("alt") ?? "";
    const src = read("src") ?? "";
    return PICTURE.test(src)
      ? { as: "element", attributes: { src, alt } }
      : { as: "text", text: alt };
  }
  if (tag === "a") {
    const href = read("href") ?? "";
    if (EXTERNAL.test(href))
      return {
        as: "element",
        attributes: present({ id, href, target: "_blank", rel: "noopener noreferrer" }),
      };
    const inside = href.startsWith(`#${WORD_ID}`) ? href : undefined;
    return inside || id
      ? { as: "element", attributes: present({ id, href: inside }) }
      : { as: "unwrap" };
  }
  if (tag === "td" || tag === "th")
    return {
      as: "element",
      attributes: present({ colspan: span(read("colspan")), rowspan: span(read("rowspan")) }),
    };
  return BLOCKS.has(tag) || INLINE.has(tag)
    ? { as: "element", attributes: present({ id }) }
    : { as: "unwrap" };
}

export function buildWordDocument(html: string, imageLabel: (alt: string) => string) {
  const source = new DOMParser().parseFromString(html, "text/html");
  const root = document.createElement("div");

  function copy(from: Node, to: Element) {
    for (const node of from.childNodes) {
      if (node instanceof Text) to.append(node.data);
      else if (node instanceof Element) add(node, to);
    }
  }
  function add(node: Element, to: Element) {
    const tag = node.localName;
    const rule = wordRule(tag, (name) => node.getAttribute(name));
    if (rule.as === "drop") return;
    if (rule.as === "unwrap") return copy(node, to);
    if (rule.as === "text") return to.append(rule.text);
    const element = document.createElement(tag);
    for (const [name, value] of Object.entries(rule.attributes)) element.setAttribute(name, value);
    copy(node, element);
    to.append(framed(element, tag));
    if (BLOCKS.has(tag)) to.append("\n");
  }
  function framed(element: HTMLElement, tag: string) {
    if (tag !== "img" && tag !== "table") return element;
    const frame = document.createElement(tag === "img" ? "button" : "div");
    if (frame instanceof HTMLButtonElement) {
      frame.type = "button";
      frame.className = "markdown-image";
      frame.dataset.codeAction = "image";
      frame.ariaLabel = imageLabel(element.getAttribute("alt") ?? "");
    } else frame.className = "markdown-table";
    frame.append(element);
    return frame;
  }

  copy(source.body, root);
  for (const [index, block] of [...root.children].entries())
    block.setAttribute("data-lines", `${index + 1}-${index + 1}`);
  return root;
}
